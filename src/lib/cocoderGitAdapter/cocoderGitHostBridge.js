/**
 * HostBridge 的 Cocoder 实现：宿主环境能力，全部 fire-and-forget。
 * 对应 VSCodeGitUtil vscodeHostBridge.js —— 那边 postMessage 给 extension，
 * 这边直接用 Cocoder 已有能力（openCocoderRef / openCocoderTerminal / clipboard / localSettings）。
 */

const PREF_LAYOUT = "cocoderGit.layoutState";

const readPref = (key, fallback) => {
  try {
    const v = window.localSettings?.get(key, fallback);
    return v === undefined || v === null ? fallback : v;
  } catch {
    return fallback;
  }
};
const writePref = (key, value) => {
  try {
    window.localSettings?.set(key, value);
  } catch {
    /* ignore */
  }
};

function debounce(fn, ms) {
  let t = null;
  return (...args) => {
    if (t) clearTimeout(t);
    t = setTimeout(() => {
      t = null;
      fn(...args);
    }, ms);
  };
}

async function copyText(value) {
  const text = String(value ?? "");
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // clipboard API 需要焦点/权限；退化到隐藏 textarea + execCommand
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    } catch {
      /* ignore */
    }
  }
}

/**
 * 创建绑定到当前 git 视图的 HostBridge。
 * @param {object} opts
 *   getRepoRoot()            → 解析后的仓库根绝对路径（provider._getResolvedRoot）
 *   deviceId | getDeviceId() 执行端 id；给函数形式则每次调用时现取——bridge 身份对「切执行端」
 *                            保持稳定，切 git tab 不重建 bridge、不重挂 <GitApp>
 *   onOpenFileAtLine({deviceId,path,lineStart,lineEnd,preview})   宿主 openCocoderRef
 *   onOpenTerminal(deviceId, cwd)                                 宿主 openCocoderTerminal
 *   onOpenRepo(absPath)      在本视图内切换到子模块仓库
 */
export function createCocoderGitHostBridge(opts) {
  const joinPath = (a, b) => `${String(a).replace(/\/+$/, "")}/${String(b).replace(/^\/+/, "")}`;
  const root = () => String(opts.getRepoRoot?.() || "");
  const deviceId = () => (typeof opts.getDeviceId === "function" ? opts.getDeviceId() : opts.deviceId);

  // 布局持久化 debounce：拖拽 onUp 高频触发，合并落一次 localSettings（同 VS Code 版 150ms）
  const saveLayout = debounce((partial) => {
    const cur = readPref(PREF_LAYOUT, null) || {};
    writePref(PREF_LAYOUT, { ...cur, ...(partial || {}) });
  }, 150);

  return {
    copyToClipboard: (value) => {
      void copyText(value);
    },
    copyFilePath: ({ path, mode } = {}) => {
      const rel = String(path || "").trim();
      if (!rel) return;
      void copyText(mode === "absolute" ? joinPath(root(), rel) : rel);
    },
    openFileInEditor: ({ path, line } = {}) => {
      const rel = String(path || "").trim();
      if (!rel || typeof opts.onOpenFileAtLine !== "function") return;
      const ln = Math.max(1, Number(line) || 1);
      opts.onOpenFileAtLine({
        deviceId: deviceId(),
        path: joinPath(root(), rel),
        lineStart: ln,
        lineEnd: ln,
        preview: true,
      });
    },
    openSubmodule: (path) => {
      const rel = String(path || "").trim();
      if (!rel || typeof opts.onOpenRepo !== "function") return;
      opts.onOpenRepo(joinPath(root(), rel));
    },
    openTerminal: () => {
      if (typeof opts.onOpenTerminal !== "function") return;
      opts.onOpenTerminal(deviceId(), root());
    },
    openExtensionSettings: () => {}, // Cocoder 宿主无对应设置页
    saveLayoutState: (partial) => saveLayout(partial),
    // 同步读已持久化的布局（saveLayoutState 的对偶）。core 不消费此方法——它只从
    // 异步 panelData 拿 layoutState；这里供 CocoderGitView 在 mount 时抢先落 DOM，
    // 绕开「等整批 git 命令跑完才恢复布局」的可见延迟。
    getLayoutState: () => readPref(PREF_LAYOUT, null) || {},
  };
}
