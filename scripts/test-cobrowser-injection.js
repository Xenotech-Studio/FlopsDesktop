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
const userData = app.commandLine.getSwitchValue("user-data-dir");
if (!userData.startsWith("/tmp/flops-probe-")) throw Error("isolated --user-data-dir required");
app.setPath("userData", userData);
app.setPath("sessionData", userData);

// 必须在 app ready 之前 require：模块顶层要 registerSchemesAsPrivileged(flops-dlg)。
const browserView = require(path.join(ROOT, "main", "browserView.js"));

const T0 = Date.now();
const log = (...a) => console.log(`[inject-test +${Date.now() - T0}ms]`, ...a);
const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
const ctx = { origin: "user", conversationId: "inject-test-conv" };
let failures = 0;
const requests = [];
const popupCalls = [];
// Observe Electron's real callback arguments; never manufacture popup options.
app.on("web-contents-created", (_event, contents) => {
  const original = contents.setWindowOpenHandler.bind(contents);
  contents.setWindowOpenHandler = handler => original(details => {
    const response = handler(details);
    if (response.createWindow) {
      const create = response.createWindow;
      response.createWindow = options => {
        const call = { disposition: details.disposition, url: details.url,
          post: !!details.postBody, guest: options.webContents == null ? String(options.webContents) : options.webContents.constructor.name };
        popupCalls.push(call); log("NATIVE POPUP", JSON.stringify(call));
        return create(options);
      };
    }
    return response;
  });
});
process.on("uncaughtException", error => { console.error("UNCAUGHT MAIN", error.stack); app.exit(2); });
setTimeout(() => { console.error("popup/injection probe timed out"); app.exit(3); }, 45000).unref();
function check(name, cond, detail) {
  log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  if (!cond) failures++;
}

/** 测试页：head 里的内联脚本记下「解析开始时」有没有注入（区分 document-start 与事后补注入）。 */
function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = req.url || "/";
      let data = "";
      req.on("data", chunk => { data += chunk; });
      req.on("end", () => requests.push({ url: u, method: req.method, data, contentType: req.headers["content-type"], referer: req.headers.referer }));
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
    `({ href: location.href, flops: !!window.flops, dlg: !!window.__flopsDialogInstalled, cs: !!document.querySelector('meta[name="color-scheme"]'), globals: Object.getOwnPropertyNames(window).filter(k => /flops|cobrowser/i.test(k)), atStart: window.__atStart })`,
  );
}
const injectedEarly = (i) => !!(i && i.flops && !i.dlg && !i.cs && i.atStart && i.atStart.flops && !i.atStart.dlg);
const cmd = (command, args) => browserView.execCommand(command, args, ctx);

app
  .whenReady()
  .then(async () => {
    log(`Electron ${process.versions.electron}, Chromium ${process.versions.chrome}`);
    const { srv, port } = await startServer();
    const base = `http://127.0.0.1:${port}`;
    const mainWin = new BrowserWindow({ show: false, width: 900, height: 700 });
    await mainWin.loadURL("about:blank");
    browserView.configure({ getMainWindow: () => mainWin, app, appRoot: ROOT });
    await cmd("view.setBounds", { x: 0, y: 0, width: 800, height: 600 });
    await cmd("view.setVisible", { visible: true });

    // Real renderer input: OpenURLFromTab supplies no guest WebContents.
    await cmd("navigate", { new_tab: true, url: `${base}/modifier-parent` });
    const modifierParent = await waitWc(`${base}/modifier-parent`);
    await waitLoaded(modifierParent);
    mainWin.showInactive();
    // Wait for the shown window compositor/hit-test tree before real mouse input.
    await waitMs(300);
    await modifierParent.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    const modifierId = (await cmd("get_state")).tabs.find(t => t.url === `${base}/modifier-parent`).id;
    let openerNavigations = 0;
    modifierParent.on("did-start-navigation", (event) => { if (event.isMainFrame) openerNavigations++; });
    for (const [name, button, modifiers, disposition] of [
      ["cmd-click", "left", 4, "background-tab"],
      ["middle-click", "middle", 0, "background-tab"],
      ["cmd-shift-click", "left", 12, "foreground-tab"],
      ["shift-click", "left", 8, "new-window"],
    ]) {
      await cmd("tab.activate", { id: modifierId });
      await waitMs(100);
      const url = `${base}/${name}`;
      const point = await modifierParent.executeJavaScript(`(() => {
        const a=document.getElementById('pop'); a.href=${JSON.stringify(url)}; a.removeAttribute('target');
        const r=a.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};
      })()`);
      for (const type of ["mousePressed", "mouseReleased"]) await modifierParent.debugger.sendCommand("Input.dispatchMouseEvent", { type, ...point, button, modifiers, clickCount: 1 });
      const child = await waitWc(url);
      if (child) await waitLoaded(child);
      check(`${name}: opener URL unchanged`, modifierParent.getURL() === `${base}/modifier-parent`, modifierParent.getURL());
      const call = popupCalls.find(c => c.url === url);
      check(`${name}: real ${disposition}`, call?.disposition === disposition, JSON.stringify(call));
      const state = await cmd("get_state");
      const tab = state.tabs.find(t => t.url === url);
      check(`${name}: respects foreground/background disposition`, state.activeId === (disposition === "background-tab" ? modifierId : tab?.id));
      check(`${name}: no opener main-frame navigation`, openerNavigations === 0);
      check(`${name}: navigated passive cobrowser tab, no OS popup`, !!child && !!tab?.passive && BrowserWindow.getAllWindows().length === 1);
      if (child) check(`${name}: document-start scripts`, injectedEarly(await inspect(child)));
    }

    // A JS-handled SPA link takes the popup-blocker fallback only on null.
    // Exercise a real click: allow must preserve WindowProxy as well as the opener.
    await cmd("tab.activate", { id: modifierId });
    await waitMs(100);
    const spaPoint = await modifierParent.executeJavaScript(`(() => {
      const a = document.createElement('button'); a.id = 'spa-open'; a.textContent = 'Open popup';
      a.href = ${JSON.stringify(`${base}/spa-popup`)}; document.body.append(a);
      a.onclick = (event) => {
        event.preventDefault();
        const popup = window.open(a.href);
        window.__spaPopupNonNull = popup !== null;
        if (!popup) location.href = a.href;
      };
      const r = a.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    for (const type of ["mousePressed", "mouseReleased"]) await modifierParent.debugger.sendCommand("Input.dispatchMouseEvent", { type, ...spaPoint, button: "left", modifiers: 4, clickCount: 1 });
    const spaChild = await waitWc(`${base}/spa-popup`);
    if (spaChild) await waitLoaded(spaChild);
    check("SPA Cmd-click: popup created, no fallback navigation", !!spaChild && modifierParent.getURL() === `${base}/modifier-parent` && openerNavigations === 0);
    check("SPA Cmd-click: WindowProxy is non-null", await modifierParent.executeJavaScript("window.__spaPopupNonNull === true"));
    const spaState = await cmd("get_state");
    check("SPA Cmd-click: opener stays selected", spaState.activeId === modifierId);
    await modifierParent.executeJavaScript("document.getElementById('spa-open').remove(); true");

    // Some SPAs remember modifier keydown rather than inspecting the click.
    // Focus can move from the shell while Command is already held. No keydown
    // reaches the page, but Chromium still receives metaKey on the mouse event.
    for (const [name, button, modifiers] of [
      ["cmd", "left", 4], ["middle", "middle", 0],
      ["cmd-shift", "left", 12], ["shift", "left", 8],
    ]) {
      await cmd("tab.activate", { id: modifierId });
      await waitMs(100);
      const url = `${base}/spa-native-${name}`;
      const point = await modifierParent.executeJavaScript(`(() => {
        const a = document.getElementById('pop'); a.href = ${JSON.stringify(url)};
        window.__spaRoutes = 0;
        a.onclick = a.onauxclick = () => {
          window.__spaRoutes++; history.pushState({}, '', '/spa-unwanted-route');
        };
        const r = a.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
      for (const type of ["mousePressed", "mouseReleased"]) await modifierParent.debugger.sendCommand("Input.dispatchMouseEvent", { type, ...point, button, modifiers, clickCount: 1 });
      const child = await waitWc(url);
      if (child) await waitLoaded(child);
      check(`SPA ${name}: native new tab without in-page routing`, !!child && modifierParent.getURL() === `${base}/modifier-parent` && await modifierParent.executeJavaScript("window.__spaRoutes === 0"));
      await modifierParent.executeJavaScript(`document.getElementById('pop').onclick = document.getElementById('pop').onauxclick = null; history.replaceState({}, '', '/modifier-parent'); true`);
    }

    await cmd("tab.activate", { id: modifierId });
    await waitMs(100);
    const ordinaryPoint = await modifierParent.executeJavaScript(`(() => {
      const a = document.getElementById('pop'); window.__ordinaryClicks = 0;
      a.onclick = event => { event.preventDefault(); window.__ordinaryClicks++; };
      const r = a.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    for (const type of ["mousePressed", "mouseReleased"]) await modifierParent.debugger.sendCommand("Input.dispatchMouseEvent", { type, ...ordinaryPoint, button: "left", modifiers: 0, clickCount: 1 });
    check("ordinary click keeps site handler and preventDefault", await modifierParent.executeJavaScript("window.__ordinaryClicks === 1") && modifierParent.getURL() === `${base}/modifier-parent`);
    await modifierParent.executeJavaScript("document.getElementById('pop').onclick = null; true");

    // Modifier-click a POST submit button through Chromium, not a synthetic handler.
    for (const enctype of ["application/x-www-form-urlencoded", "multipart/form-data"]) {
      await cmd("tab.activate", { id: modifierId });
      await waitMs(100);
      const suffix = enctype.startsWith("multipart") ? "multipart" : "urlencoded";
      const url = `${base}/modifier-post-${suffix}`;
      const point = await modifierParent.executeJavaScript(`(() => {
        document.querySelector('form')?.remove();
        const f=document.createElement('form'); f.method='POST'; f.enctype=${JSON.stringify(enctype)}; f.action=${JSON.stringify(url)};
        f.innerHTML='<input name="order" value="fixture"><button id="pay-submit">Pay fixture</button>';
        document.body.append(f); const r=f.querySelector('button').getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};
      })()`);
      for (const type of ["mousePressed", "mouseReleased"]) await modifierParent.debugger.sendCommand("Input.dispatchMouseEvent", { type, ...point, button: "left", modifiers: 4, clickCount: 1 });
      const child = await waitWc(url);
      if (child) await waitLoaded(child);
      const request = requests.find(r => r.url === `/modifier-post-${suffix}`);
      const call = popupCalls.find(c => c.url === url);
      check(`modifier POST ${suffix}: real popup retains body, content-type and referrer`, !!child && !!call && request?.method === "POST" && request.data.includes("fixture") && request.contentType.startsWith(enctype) && request.referer?.startsWith(`${base}/modifier-parent`), JSON.stringify(call));
    }

    // Fault injection changes only the mounting operation; popup args still come
    // from a real renderer window.open / modifier-click and Electron openGuestWindow.
    for (const guestPath of [true, false]) {
      await cmd("tab.activate", { id: modifierId });
      await waitMs(100);
      const before = (await cmd("get_state")).tabs.length;
      const mount = mainWin.contentView.addChildView;
      let injected = false;
      mainWin.contentView.addChildView = function (...args) {
        mainWin.contentView.addChildView = mount; injected = true;
        throw new Error("probe mount failure");
      };
      if (guestPath) {
        await modifierParent.executeJavaScript("window.__failedPopup=window.open('about:blank'); true", true);
      } else {
        const point = await modifierParent.executeJavaScript(`(() => {
          const a=document.getElementById('pop');a.href=${JSON.stringify(`${base}/fault-click`)};
          const r=a.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};
        })()`);
        for (const type of ["mousePressed", "mouseReleased"]) await modifierParent.debugger.sendCommand("Input.dispatchMouseEvent", { type, ...point, button: "left", modifiers: 4, clickCount: 1 });
      }
      await waitMs(200);
      mainWin.contentView.addChildView = mount;
      check(`mount failure (${guestPath ? "guest" : "no guest"}): tab recovered`, injected && (await cmd("get_state")).tabs.length === before + 1);
      if (guestPath) check("recovered guest preserves WindowProxy", await modifierParent.executeJavaScript("!!window.__failedPopup && !window.__failedPopup.closed"));
    }

    // Reproduce the payment pattern before other navigation tests.
    await cmd("navigate", { new_tab: true, url: `${base}/payment-parent` });
    const paymentParent = await waitWc(`${base}/payment-parent`);
    await waitLoaded(paymentParent);
    const paymentResult = await paymentParent.executeJavaScript(`(() => {
      const w = window.__paymentPopup = window.open('about:blank');
      try { w.location.href = ${JSON.stringify(`${base}/payment-child`)}; return { nonNull: !!w }; }
      catch (e) { return { nonNull: !!w, error: e.message }; }
    })()`, true);
    log("PAYMENT REPRO", JSON.stringify(paymentResult));
    check("payment WindowProxy non-null", paymentResult.nonNull);
    const paymentChild = await waitWc(`${base}/payment-child`);
    check("payment proxy location really navigates", !!paymentChild);
    check("window.open preserves opener URL", paymentParent.getURL() === `${base}/payment-parent`);
    if (paymentChild) {
      await waitLoaded(paymentChild);
      check("payment navigation keeps document-start scripts", injectedEarly(await inspect(paymentChild)));
      check("payment opener is live", await paymentChild.executeJavaScript("opener === null ? false : opener.location.pathname === '/payment-parent'"));
      const security = paymentChild.getLastWebPreferences();
      check("popup keeps sandbox and isolation", security.sandbox && security.contextIsolation && !security.nodeIntegration);
      check("popup shares parent's session", paymentChild.session === paymentParent.session);
      const state = await cmd("get_state");
      const tab = state.tabs.find(t => t.url === `${base}/payment-child`);
      check("popup registered as passive in parent's conversation", !!tab && tab.passive && tab.active);
      check("no native popup BrowserWindow", BrowserWindow.getAllWindows().length === 1);
      await paymentParent.executeJavaScript("window.__message = ''; addEventListener('message', e => window.__message=e.data); true");
      await paymentChild.executeJavaScript("opener.postMessage('payment-complete', location.origin); true");
      await waitMs(100);
      check("popup can postMessage opener", await paymentParent.executeJavaScript("window.__message === 'payment-complete'"));
      await paymentChild.executeJavaScript("opener.location.hash='payment-return'; true");
      await waitMs(100);
      check("popup can navigate opener", paymentParent.getURL().endsWith('#payment-return'));
      await paymentParent.executeJavaScript("window.__paymentPopup.close(); true");
      await waitMs(200);
      check("window.close removes entity and tab", paymentChild.isDestroyed() && !(await cmd("get_state")).tabs.some(t => t.id === tab.id));
      check("WindowProxy.closed updates", await paymentParent.executeJavaScript("window.__paymentPopup.closed"));
    }
    // Agent-attributed popups must not steal the user's foreground when follow is off.
    await cmd("control.setFollow", { follow: false });
    const beforeAgent = await cmd("get_state");
    await browserView.execCommand("read", {}, { ...ctx, origin: "agent" });
    await paymentParent.executeJavaScript(`window.open(${JSON.stringify(`${base}/agent-popup`)}); true`, true);
    const agentChild = await waitWc(`${base}/agent-popup`);
    if (agentChild) await waitLoaded(agentChild);
    const afterAgent = await cmd("get_state");
    const agentTab = afterAgent.tabs.find(t => t.url === `${base}/agent-popup`);
    check("agent popup preserves foreground and advances agent pointer", !!agentTab && afterAgent.activeId === beforeAgent.activeId && afterAgent.agentActiveId === agentTab.id);
    await waitMs(1600); // Let attribution grace expire before user-driven regression cases.

    // Browser-owned navigation preserves form POST, named targets and noopener.
    await paymentParent.executeJavaScript(`(() => {
      const f=document.createElement('form'); f.method='POST'; f.target='_blank'; f.action='/payment-post';
      const input=document.createElement('input'); input.name='order'; input.value='fixture';
      f.append(input); document.body.append(f); f.submit(); return true;
    })()`, true);
    const posted = await waitWc(`${base}/payment-post`);
    if (posted) await waitLoaded(posted);
    check("target blank POST retains body and referrer", !!posted && requests.some(r => r.url === '/payment-post' && r.method === 'POST' && r.data === 'order=fixture' && r.referer.startsWith(`${base}/payment-parent`)));
    await paymentParent.executeJavaScript(`window.__named=window.open(${JSON.stringify(`${base}/named`)}, 'payment-fixture', 'nodeIntegration=yes,contextIsolation=no,sandbox=no'); true`, true);
    const named = await waitWc(`${base}/named`);
    if (named) {
      await waitLoaded(named);
      const prefs = named.getLastWebPreferences();
      check("window features cannot weaken security", prefs.sandbox && prefs.contextIsolation && !prefs.nodeIntegration);
    }
    const namedCount = (await cmd("get_state")).tabs.length;
    check("named popup reuses WindowProxy", await paymentParent.executeJavaScript(`window.open('', 'payment-fixture') === window.__named`, true));
    check("named popup does not duplicate tab", (await cmd("get_state")).tabs.length === namedCount);
    check("explicit noopener still returns null", await paymentParent.executeJavaScript(`window.open(${JSON.stringify(`${base}/no-opener`)}, '_blank', 'noopener') === null`, true));
    const noOpener = await waitWc(`${base}/no-opener`);
    if (noOpener) await waitLoaded(noOpener);
    check("explicit noopener child has no opener", !!noOpener && await noOpener.executeJavaScript("opener === null"));
    const parentTab = (await cmd("get_state")).tabs.find(t => t.url.startsWith(`${base}/payment-parent`));
    await cmd("tab.close", { window_id: parentTab.id });
    await waitMs(150);
    check("passive tabs survive opener closure", !!named && !named.isDestroyed() && !!posted && !posted.isDestroyed());

    // Shell links continue to be rerouted; this guard does not own page popups.
    const { installExternalUrlGuard } = require("../main/externalUrlGuard");
    const routed = [];
    installExternalUrlGuard(mainWin, url => routed.push(url));
    const denied = await mainWin.webContents.executeJavaScript(`window.open(${JSON.stringify(`${base}/shell-link`)}) === null`, true);
    check("externalUrlGuard still reroutes shell links", denied && routed[0] === `${base}/shell-link`);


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
        check("S2b native confirm() reported through CDP without rewriting", !!(st && st.pendingDialog && st.pendingDialog.via === "cdp"), JSON.stringify(st && st.pendingDialog));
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
      check("S3 external loadURL: utilities isolated, public API present", i.flops && !i.dlg && !i.cs, JSON.stringify(i));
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
      check("S5 target blank preserves opener URL", wc.getURL() === `${base}/s1`);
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
      check("S7 external loadURL after blank: utilities isolated, public API present", i.flops && !i.dlg && !i.cs, JSON.stringify(i));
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
