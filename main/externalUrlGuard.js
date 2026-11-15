"use strict";

/**
 * 应用窗口里的「开外链」统一接口。
 *
 * 渲染层任何 `window.open(url)` / `<a target="_blank">`（聊天消息里的普通链接就是这么渲染的），Electron
 * **默认行为**是另起一个 BrowserWindow —— 没有地址栏、没有标签、脱离对话，还挂着我们的 preload。这里给每个
 * 应用窗口装上 setWindowOpenHandler + will-navigate 两道网：
 *   · http(s) → 交给 `onHttpUrl(url, disposition)`（主窗口：回传渲染层，由当前对话在它的内建浏览器里开；
 *     没有对话在看时渲染层自己退回系统浏览器；小窗：直接系统浏览器）
 *   · 其它 scheme（javascript: / data: / file: …）→ 一律拒绝，不执行、不导航
 *   · 顶层导航到应用自身之外的地址 → 同上处理并 preventDefault（别让整个 app 被导走）
 *
 * 内建浏览器的 WebContentsView 不归这里管：它们有自己的 setWindowOpenHandler（被动窗口语义，见 browserView.js）。
 */
const { shell } = require("electron");

function isHttpUrl(u) {
  try {
    const x = new URL(String(u || ""));
    return x.protocol === "http:" || x.protocol === "https:";
  } catch (_e) {
    return false;
  }
}

/** 是不是应用自己的页面（dev 的 localhost:4000 / 打包后的 dist/index.html）——这些导航放行。 */
function isAppOwnUrl(u) {
  try {
    const x = new URL(String(u || ""));
    if (x.protocol === "file:") return /\/dist\/index\.html$/.test(x.pathname);
    if ((x.protocol === "http:" || x.protocol === "https:") && (x.hostname === "localhost" || x.hostname === "127.0.0.1")) {
      return x.port === "4000";
    }
    return false;
  } catch (_e) {
    return false;
  }
}

/**
 * @param {Electron.BrowserWindow} win
 * @param {(url: string, disposition: string) => void} onHttpUrl
 */
function installExternalUrlGuard(win, onHttpUrl) {
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  wc.setWindowOpenHandler(({ url, disposition }) => {
    if (isHttpUrl(url)) {
      try {
        onHttpUrl(String(url), String(disposition || "default"));
      } catch (_e) {}
    }
    return { action: "deny" };
  });
  wc.on("will-navigate", (event, url) => {
    if (isAppOwnUrl(url)) return;
    event.preventDefault();
    if (isHttpUrl(url)) {
      try {
        onHttpUrl(String(url), "current");
      } catch (_e) {}
    }
  });
}

/** 主窗口：交回渲染层裁决（app:open-url）。渲染层收不到时（还没挂起来）退回系统浏览器。 */
function routeToRenderer(win) {
  return (url, disposition) => {
    try {
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send("app:open-url", { url, disposition });
        return;
      }
    } catch (_e) {}
    void shell.openExternal(url);
  };
}

/** 小窗（悬浮球快聊等）：没有内建浏览器可用，直接系统浏览器。 */
function routeToSystemBrowser() {
  return (url) => {
    void shell.openExternal(url);
  };
}

module.exports = { installExternalUrlGuard, routeToRenderer, routeToSystemBrowser, isHttpUrl, isAppOwnUrl };
