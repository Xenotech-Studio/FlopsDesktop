/**
 * 内建浏览器「新文档脚本注入」时序测试（对话框覆盖 / window.flops / color-scheme 兜底）。
 *
 * 在**独立的 Electron 实例**里加载真实的 `main/browserView.js`，经 execCommand 走一遍各条建窗/
 * 导航路径，检查三份脚本是否真的落到了页面上（且是 document-start 注入，早于页面脚本）。
 * 与正在跑的 dev 实例完全隔离：独立 userData、本地随机端口的 http 服务、不碰 4000。
 *
 * 覆盖的路径（每条都对应过一次线上事故或一处可稳定复现的竞态，见 bootstrapWindow 注释）：
 *   S1 navigate new_tab             —— 正常新建
 *   S2 tab.new 后**立即** navigate  —— 恢复已死窗口后紧接着导航（ensureSession → createWindow → navigate）
 *   S2b confirm() → dialog.handle   —— 对话框覆盖端到端（flops-dlg:// 协议）
 *   S3 bootstrap 期间外来 loadURL   —— 未知路径直接动 wc：不被冲掉 + did-navigate 兜底补注入
 *   S4 tab.new(url)                 —— 恢复影子标签的等价路径
 *   S5 target=_blank 弹窗           —— passive 子窗口
 *   S6 bootstrap 期间 reload         —— 不截断目标页的加载
 *   S7 about:blank 之后、注册之前的外来 loadURL —— 窄竞态
 *   S8 已就绪窗口再 navigate         —— 地址栏路径
 *
 * 跑法（FlopsDesktop 根目录）::
 *
 *     ./node_modules/.bin/electron scripts/test-cobrowser-injection.js
 */

"use strict";

const path = require("path");
const os = require("os");
const fs = require("fs");
const http = require("http");
const { app, BrowserWindow, webContents } = require("electron");

const ROOT = path.resolve(__dirname, "..");
const userData = fs.mkdtempSync(path.join(os.tmpdir(), "flops-cobrowser-inject-"));
app.setPath("userData", userData);
app.setPath("sessionData", userData);

// 必须在 app ready 之前 require：模块顶层要 registerSchemesAsPrivileged(flops-dlg)。
const browserView = require(path.join(ROOT, "main", "browserView.js"));

const T0 = Date.now();
const log = (...a) => console.log(`[inject-test +${Date.now() - T0}ms]`, ...a);
const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
const ctx = { origin: "user", conversationId: "inject-test-conv" };
let failures = 0;
function check(name, cond, detail) {
  log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  if (!cond) failures++;
}

/** 测试页：head 里的内联脚本记下「解析开始时」有没有注入（区分 document-start 与事后补注入）。 */
function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = req.url || "/";
      const body = `<!doctype html><html><head><title>probe ${u}</title>
<script>window.__atStart = { flops: !!window.flops, dlg: !!window.__flopsDialogInstalled };</script>
</head><body><h1>probe ${u}</h1>
<a id="pop" href="${u.replace(/\?.*$/, "")}-popup" target="_blank">popup</a>
</body></html>`;
      const delay = /slow/.test(u) ? 400 : 0;
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(body);
      }, delay);
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port }));
  });
}

function wcByUrlPrefix(prefix) {
  return webContents.getAllWebContents().find((w) => {
    try {
      return w.getURL().startsWith(prefix);
    } catch (_e) {
      return false;
    }
  });
}
async function waitWc(prefix, ms = 3000) {
  const t = Date.now();
  let wc = wcByUrlPrefix(prefix);
  while (!wc && Date.now() - t < ms) {
    await waitMs(50);
    wc = wcByUrlPrefix(prefix);
  }
  return wc || null;
}
/** 刚 createWindow 出来、还停在 about:blank 的那个 wc。 */
function freshWc(mainWin) {
  return webContents
    .getAllWebContents()
    .find((w) => w !== mainWin.webContents && (w.getURL() === "" || w.getURL() === "about:blank"));
}
async function waitLoaded(wc, ms = 8000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    try {
      if (!wc.isDestroyed() && !wc.isLoading() && wc.getURL() && !wc.getURL().startsWith("about:")) return true;
    } catch (_e) {}
    await waitMs(50);
  }
  return false;
}
function inspect(wc) {
  return wc.executeJavaScript(
    `({ href: location.href, flops: !!window.flops, dlg: !!window.__flopsDialogInstalled, cs: !!window.__flopsColorSchemeInstalled, atStart: window.__atStart })`,
  );
}
const injectedEarly = (i) => !!(i && i.flops && i.dlg && i.cs && i.atStart && i.atStart.flops && i.atStart.dlg);
const cmd = (command, args) => browserView.execCommand(command, args, ctx);

app
  .whenReady()
  .then(async () => {
    const { srv, port } = await startServer();
    const base = `http://127.0.0.1:${port}`;
    const mainWin = new BrowserWindow({ show: false, width: 900, height: 700 });
    await mainWin.loadURL("about:blank");
    browserView.configure({ getMainWindow: () => mainWin, app, appRoot: ROOT });
    await cmd("view.setBounds", { x: 0, y: 0, width: 800, height: 600 });
    await cmd("view.setVisible", { visible: true });

    // S1 正常新建
    {
      const r = await cmd("navigate", { new_tab: true, url: `${base}/s1` });
      const wc = await waitWc(`${base}/s1`);
      await waitLoaded(wc);
      const i = await inspect(wc);
      check("S1 new_tab: navigate returns the real url", r && r.url === `${base}/s1`, JSON.stringify(r));
      check("S1 new_tab: injected at document-start", injectedEarly(i), JSON.stringify(i));
    }

    // S2 恢复 + 立即导航（机制与 ensureSession → createWindow → navigate 完全相同）
    {
      const t = await cmd("tab.new", { url: `${base}/s2-old` });
      const r = await cmd("navigate", { url: `${base}/s2-new`, window_id: t.id });
      const wc = await waitWc(`${base}/s2-new`);
      check("S2 restore+navigate: ends on the NEW url (not clobbered)", !!wc && r.url === `${base}/s2-new`, JSON.stringify(r));
      if (wc) {
        await waitLoaded(wc);
        const i = await inspect(wc);
        check("S2 restore+navigate: injected at document-start", injectedEarly(i), JSON.stringify(i));
        // S2b 对话框覆盖端到端
        await wc.executeJavaScript(`window.__cr = 'pending'; setTimeout(() => { window.__cr = confirm('probe?'); }, 0); 1`);
        let st = null;
        for (let k = 0; k < 40; k++) {
          await waitMs(50);
          st = await cmd("get_state");
          if (st.pendingDialog) break;
        }
        check("S2b confirm() routed to our dialog", !!(st && st.pendingDialog && st.pendingDialog.via === "override"), JSON.stringify(st && st.pendingDialog));
        if (st && st.pendingDialog) {
          await cmd("dialog.handle", { accept: true });
          await waitMs(200);
          const cr = await wc.executeJavaScript("window.__cr");
          check("S2b confirm() returned true after dialog.handle(accept)", cr === true, String(cr));
        }
      }
    }

    // S3 bootstrap 期间外来 loadURL（about:blank 还没加载完）
    {
      await cmd("tab.new", { url: `${base}/s3-old` });
      const wc = freshWc(mainWin);
      check("S3 found fresh wc", !!wc);
      if (wc) {
        wc.loadURL(`${base}/s3-external`);
        await waitMs(1500);
        await waitLoaded(wc);
        const i = await inspect(wc);
        check("S3 external loadURL: not clobbered by bootstrap target", i.href === `${base}/s3-external`, i.href);
        check("S3 external loadURL: scripts present (late fallback)", i.flops && i.dlg && i.cs, JSON.stringify(i));
      }
    }

    // S4 恢复影子标签的等价路径
    {
      await cmd("tab.new", { url: `${base}/s4-slow` });
      const wc = await waitWc(`${base}/s4`);
      await waitLoaded(wc);
      const i = await inspect(wc);
      check("S4 tab.new(url): injected at document-start", injectedEarly(i), JSON.stringify(i));
    }

    // S5 target=_blank 弹窗
    {
      const wc = wcByUrlPrefix(`${base}/s1`);
      await wc.executeJavaScript(`document.getElementById('pop').click(); 1`);
      const child = await waitWc(`${base}/s1-popup`);
      check("S5 popup window created", !!child);
      if (child) {
        await waitLoaded(child);
        const i = await inspect(child);
        check("S5 popup: injected at document-start", injectedEarly(i), JSON.stringify(i));
      }
    }

    // S6 bootstrap 期间 reload
    {
      const t = await cmd("tab.new", { url: `${base}/s6` });
      const r = await cmd("navigate", { action: "reload", window_id: t.id });
      const wc = await waitWc(`${base}/s6`);
      check("S6 reload during bootstrap: navigate returns target url", r && r.url === `${base}/s6`, JSON.stringify(r));
      if (wc) {
        await waitLoaded(wc);
        const i = await inspect(wc);
        check("S6 reload during bootstrap: injected at document-start", injectedEarly(i), JSON.stringify(i));
      } else check("S6 wc found", false);
    }

    // S7 窄竞态：about:blank 刚加载完、CDP 注册还没落地时来一次外来 loadURL
    {
      await cmd("tab.new", { url: `${base}/s7-old` });
      const wc = freshWc(mainWin);
      check("S7 found fresh wc", !!wc);
      if (wc) {
        await new Promise((r) => wc.once("did-finish-load", r));
        wc.loadURL(`${base}/s7-external`);
        await waitMs(1500);
        await waitLoaded(wc);
        const i = await inspect(wc);
        check("S7 external loadURL after blank: not clobbered", i.href === `${base}/s7-external`, i.href);
        check("S7 external loadURL after blank: scripts present", i.flops && i.dlg && i.cs, JSON.stringify(i));
      }
    }

    // S8 已就绪窗口再 navigate（地址栏路径）
    {
      const t = await cmd("tab.new", { url: `${base}/s8-a` });
      await waitMs(800);
      const r = await cmd("navigate", { url: `${base}/s8-b`, window_id: t.id });
      const wc = await waitWc(`${base}/s8-b`);
      await waitLoaded(wc);
      const i = await inspect(wc);
      check("S8 navigate on settled window: injected at document-start", r.url === `${base}/s8-b` && injectedEarly(i), JSON.stringify(i));
    }

    log(failures ? `DONE with ${failures} failure(s)` : "DONE all passed");
    srv.close();
    browserView.destroyAll();
    app.exit(failures ? 1 : 0);
  })
  .catch((e) => {
    console.error("[inject-test] crashed", e);
    app.exit(2);
  });
