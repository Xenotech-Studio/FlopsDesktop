/**
 * 文件下载管理器（主进程）。
 *
 * 设计目标（对齐飞书/微信文件卡片体验）：
 *  1) 点击下载 → 系统原生保存对话框（dialog.showSaveDialog），保存到用户选定位置，
 *     而非应用私有目录，也不再借 `<a target="_blank" download>` 开子窗口下载。
 *  2) 下载在主进程事件循环里跑（https/http 流式写盘），不绑定任何 BrowserWindow。
 *     主窗口关闭、渲染进程重载都不会中断下载。
 *  3) 进度通过 IPC 广播给所有窗口（file-download:progress），渲染层随时可重连展示。
 *  4) 完成后持久化到 userData/file-downloads.json，App 重启后卡片仍能显示“已下载”。
 *  5) 打开所在文件夹前先校验文件是否还在原位置；不在则清理状态、回退为“可下载”。
 *
 * 状态以 url 为键（同一文件在多张卡片出现时共享一份进度/完成态）。
 *
 * 复用了 ipcHandlers.js `app:downloadVersion` 的流式下载 + 重定向处理范式。
 */

const { requestOptions } = require('./businessNetwork');
const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");

const PROGRESS_CHANNEL = "file-download:progress";
const PROGRESS_THROTTLE_MS = 150;
const MAX_REDIRECTS = 5;

/**
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {import('electron').Dialog} deps.dialog
 * @param {import('electron').Shell} deps.shell
 * @param {() => import('electron').BrowserWindow | null} deps.getMainWindow
 * @param {typeof import('electron').BrowserWindow} deps.BrowserWindow
 */
function createDownloadManager({ app, dialog, shell, getMainWindow, BrowserWindow }) {
  /**
   * 活跃 + 最近完成的下载态。key = url。
   * entry = { url, filename, savePath, state, bytesDone, bytesTotal, error, request, partPath }
   *   state: 'downloading' | 'completed' | 'error' | 'canceled'
   */
  const downloads = new Map();
  /** 上次用户选择的保存目录，作为下次 showSaveDialog 的默认目录。 */
  let lastSaveDir = null;

  const stateFilePath = () => path.join(app.getPath("userData"), "file-downloads.json");

  /** 已完成下载的持久化索引：{ [url]: { savePath, filename, bytesTotal } }。 */
  let persisted = {};
  try {
    const raw = fs.readFileSync(stateFilePath(), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") persisted = parsed;
  } catch (_e) {
    persisted = {};
  }

  let persistTimer = null;
  const schedulePersist = () => {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      try {
        fs.writeFileSync(stateFilePath(), JSON.stringify(persisted), "utf8");
      } catch (_e) {
        /* 持久化失败不阻塞下载 */
      }
    }, 300);
  };

  const broadcast = (payload) => {
    let wins = [];
    try {
      wins = BrowserWindow.getAllWindows();
    } catch (_e) {
      const mw = getMainWindow();
      wins = mw ? [mw] : [];
    }
    for (const w of wins) {
      try {
        if (w && !w.isDestroyed() && w.webContents && !w.webContents.isDestroyed()) {
          w.webContents.send(PROGRESS_CHANNEL, payload);
        }
      } catch (_e) {
        /* 单个窗口发送失败忽略 */
      }
    }
  };

  /** 对外快照（不含 request/partPath 等内部字段）。 */
  const snapshot = (entry) => ({
    url: entry.url,
    filename: entry.filename,
    savePath: entry.savePath,
    state: entry.state,
    bytesDone: entry.bytesDone || 0,
    bytesTotal: entry.bytesTotal || 0,
    error: entry.error || null,
  });

  const emit = (entry) => broadcast(snapshot(entry));

  const filenameFromUrl = (url) => {
    try {
      const u = new URL(url);
      const base = decodeURIComponent(u.pathname.split("/").pop() || "");
      return base || "download";
    } catch (_e) {
      const clean = String(url || "").split("?")[0].split("#")[0];
      return clean.split("/").pop() || "download";
    }
  };

  /**
   * 查询某 url 的当前态。活跃下载返回实时进度；否则查持久化完成态并校验文件是否仍存在，
   * 文件已被移动/删除则清理并返回 idle（触发卡片回退为下载按钮）。
   */
  const getState = ({ url } = {}) => {
    if (!url) return { state: "idle" };
    const entry = downloads.get(url);
    if (entry && entry.state === "downloading") return snapshot(entry);
    // 完成 / 错误的活跃 entry 也校验一遍文件存在性
    const savePath = (entry && entry.savePath) || (persisted[url] && persisted[url].savePath);
    if (savePath) {
      if (fs.existsSync(savePath)) {
        return {
          url,
          filename: (entry && entry.filename) || (persisted[url] && persisted[url].filename) || filenameFromUrl(url),
          savePath,
          state: "completed",
          bytesDone: (persisted[url] && persisted[url].bytesTotal) || (entry && entry.bytesDone) || 0,
          bytesTotal: (persisted[url] && persisted[url].bytesTotal) || (entry && entry.bytesTotal) || 0,
          error: null,
        };
      }
      // 文件不在了：清理持久化与内存态
      if (persisted[url]) {
        delete persisted[url];
        schedulePersist();
      }
      if (entry && entry.state !== "downloading") downloads.delete(url);
    }
    if (entry && entry.state === "error") return snapshot(entry);
    return { state: "idle", url };
  };

  const cleanupPart = (entry) => {
    try {
      if (entry.partPath && fs.existsSync(entry.partPath)) fs.unlinkSync(entry.partPath);
    } catch (_e) {
      /* ignore */
    }
  };

  const runDownload = (entry) => {
    const partPath = `${entry.savePath}.part`;
    entry.partPath = partPath;

    let lastEmit = 0;
    const maybeEmit = (force) => {
      const now = Date.now();
      if (force || now - lastEmit >= PROGRESS_THROTTLE_MS) {
        lastEmit = now;
        emit(entry);
      }
    };

    const fail = (message) => {
      entry.state = "error";
      entry.error = message || "下载失败";
      cleanupPart(entry);
      emit(entry);
    };

    const doRequest = (url, redirectCount) => {
      if (redirectCount > MAX_REDIRECTS) {
        fail("重定向次数过多");
        return;
      }
      let mod;
      try {
        mod = url.startsWith("https") ? https : http;
      } catch (_e) {
        fail("URL 无效");
        return;
      }
      let options;
      try { options = requestOptions(); } catch (error) { fail(error.message); return; }
      const req = mod.get(url, options, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const next = new URL(res.headers.location, url).toString();
          doRequest(next, redirectCount + 1);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          fail(`HTTP ${res.statusCode}`);
          return;
        }
        entry.bytesTotal = parseInt(res.headers["content-length"] || "0", 10) || 0;

        let fileStream;
        try {
          fileStream = fs.createWriteStream(partPath);
        } catch (e) {
          fail(e.message || "无法写入文件");
          return;
        }

        fileStream.on("error", (err) => {
          try { res.destroy(); } catch (_e) {}
          fail(err.message || "写盘失败");
        });

        res.on("data", (chunk) => {
          entry.bytesDone += chunk.length;
          maybeEmit(false);
        });
        res.on("error", (err) => {
          try { fileStream.destroy(); } catch (_e) {}
          fail(err.message || "网络中断");
        });
        res.pipe(fileStream);
        fileStream.on("finish", () => {
          fileStream.close(() => {
            if (entry.state === "canceled") {
              cleanupPart(entry);
              return;
            }
            try {
              fs.renameSync(partPath, entry.savePath);
            } catch (e) {
              // 跨卷 rename 失败：回退为 copy
              try {
                fs.copyFileSync(partPath, entry.savePath);
                fs.unlinkSync(partPath);
              } catch (e2) {
                fail(e2.message || "保存失败");
                return;
              }
            }
            entry.state = "completed";
            entry.bytesDone = entry.bytesTotal || entry.bytesDone;
            entry.request = null;
            persisted[entry.url] = {
              savePath: entry.savePath,
              filename: entry.filename,
              bytesTotal: entry.bytesTotal || entry.bytesDone || 0,
            };
            schedulePersist();
            emit(entry);
          });
        });
      });
      entry.request = req;
      req.on("error", (err) => {
        if (entry.state === "canceled") return;
        fail(err.message || "网络错误");
      });
    };

    emit(entry);
    doRequest(entry.url, 0);
  };

  /**
   * 开始下载：弹原生保存对话框选位置 → 主进程流式下载。
   * 返回 { canceled } 或 { started, savePath }；进度后续走 broadcast。
   */
  const start = async ({ url, filename } = {}) => {
    if (!url || typeof url !== "string") return { ok: false, error: "缺少下载地址" };

    const existing = downloads.get(url);
    if (existing && existing.state === "downloading") {
      return { ok: true, started: true, savePath: existing.savePath, alreadyRunning: true };
    }

    const name = filename || filenameFromUrl(url);
    const defaultDir = lastSaveDir || app.getPath("downloads");
    const parent = getMainWindow();
    let result;
    try {
      result = await dialog.showSaveDialog(parent && !parent.isDestroyed() ? parent : undefined, {
        defaultPath: path.join(defaultDir, name),
      });
    } catch (e) {
      return { ok: false, error: e.message || "无法打开保存对话框" };
    }
    if (result.canceled || !result.filePath) return { ok: true, canceled: true };

    const savePath = result.filePath;
    lastSaveDir = path.dirname(savePath);

    const entry = {
      url,
      filename: path.basename(savePath) || name,
      savePath,
      state: "downloading",
      bytesDone: 0,
      bytesTotal: 0,
      error: null,
      request: null,
      partPath: null,
    };
    downloads.set(url, entry);
    runDownload(entry);
    return { ok: true, started: true, savePath };
  };

  const cancel = ({ url } = {}) => {
    const entry = url && downloads.get(url);
    if (!entry || entry.state !== "downloading") return { ok: false };
    entry.state = "canceled";
    try { if (entry.request) entry.request.destroy(); } catch (_e) {}
    cleanupPart(entry);
    downloads.delete(url);
    broadcast({ url, state: "idle" });
    return { ok: true };
  };

  /**
   * 打开所在文件夹并选中文件。文件已不在原位置 → 清理状态、广播 idle、返回 missing。
   */
  const showInFolder = ({ url, savePath } = {}) => {
    let target = savePath;
    if (!target && url) {
      const entry = downloads.get(url);
      target = (entry && entry.savePath) || (persisted[url] && persisted[url].savePath);
    }
    if (!target) return { ok: false, missing: true };
    if (!fs.existsSync(target)) {
      if (url) {
        if (persisted[url]) { delete persisted[url]; schedulePersist(); }
        const entry = downloads.get(url);
        if (entry && entry.state !== "downloading") downloads.delete(url);
        broadcast({ url, state: "idle" });
      }
      return { ok: false, missing: true };
    }
    try {
      shell.showItemInFolder(target);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  };

  return { start, cancel, getState, showInFolder, PROGRESS_CHANNEL };
}

module.exports = { createDownloadManager };
