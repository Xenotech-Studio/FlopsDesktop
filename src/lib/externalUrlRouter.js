/**
 * 渲染层「开外链」的裁决点。
 *
 * 主进程把所有 window.open / <a target="_blank"> / 顶层导航出应用的 http(s) 地址都接住（main/externalUrlGuard.js），
 * 经 flopsCore.onOpenUrlRequest 交到这里：
 *   · 有活跃的对话面板登记了 opener → 在**那个对话**的内建浏览器里开（ChatConversationPanel.openUrlInCobrowser）；
 *   · opener 说"我开不了"（本机没有在线的浏览器执行端、服务器没接受…）或根本没人登记（设置页、无对话）
 *     → 退回系统浏览器（shell.openExternal）。
 * 永远不会再出现 Electron 自己另起的原生窗口。
 *
 * 只认 http(s)：主进程那层已经把别的 scheme 拒掉了，这里再守一遍。
 */

let activeOpener = null; // { id, open(url, info) => Promise<boolean> } | null
let subscribed = false;

function safeHttpUrl(u) {
  try {
    const x = new URL(String(u || ""));
    return x.protocol === "http:" || x.protocol === "https:" ? x.href : "";
  } catch (_e) {
    return "";
  }
}

async function route(data) {
  const url = safeHttpUrl(data && data.url);
  if (!url) return;
  const info = { disposition: String((data && data.disposition) || "default") };
  const opener = activeOpener;
  if (opener && typeof opener.open === "function") {
    let ok = false;
    try {
      ok = await opener.open(url, info);
    } catch (_e) {
      ok = false;
    }
    if (ok) return;
  }
  const api = typeof window !== "undefined" ? window.flopsCore : null;
  if (api && typeof api.openExternal === "function") void api.openExternal(url);
}

function ensureSubscribed() {
  if (subscribed) return;
  const api = typeof window !== "undefined" ? window.flopsCore : null;
  if (!api || typeof api.onOpenUrlRequest !== "function") return;
  subscribed = true;
  api.onOpenUrlRequest((data) => void route(data));
}

/** 活跃的对话面板登记自己：同一时刻只有一个（ChatTab 的面板 display:none 隐藏不卸载，但只有一个 isActive）。
 *  返回注销函数；注销时只清掉自己（别把后来者清掉）。 */
export function registerActiveUrlOpener(opener) {
  activeOpener = opener;
  ensureSubscribed();
  return () => {
    if (activeOpener === opener) activeOpener = null;
  };
}

/** 渲染层内部也可以直接走这条裁决（例如将来某处想主动"在内建浏览器打开"）。 */
export function openExternalUrl(url, disposition = "default") {
  return route({ url, disposition });
}
