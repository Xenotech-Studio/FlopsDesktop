// desktopViewportStore.js
//
// flowtask-core ViewportStore 接口的 Desktop 实现：视口(pan/zoom)经 window.flopsCore
// (IPC → 主进程 settings.js) 落盘到 userData/viewport-states.json，而不走 localStorage
// （Electron 端 localStorage 不可靠，与 conversation 草稿等状态同策略走 flopsCore）。
//
// load 异步(IPC Promise)；save fire-and-forget，失败静默。
// flopsCore 不可用时（理论上不该发生）退化为 no-op，避免抛错打断画布。

const core = () =>
  typeof window !== "undefined" && window.flopsCore ? window.flopsCore : null;

export const desktopViewportStore = {
  load(projectId, kind = "canvas") {
    const c = core();
    if (!c || typeof c.getViewportState !== "function") {
      return Promise.resolve(null);
    }
    return Promise.resolve(c.getViewportState(projectId))
      .then((state) => {
        const vp = state && typeof state === "object" ? state[kind] ?? null : null;
        // TEMP DEBUG（视口保留排查，确认后移除）
        console.log("[viewportStore.load]", { projectId, kind, vp });
        return vp;
      })
      .catch(() => null);
  },
  save(projectId, viewport, kind = "canvas") {
    const c = core();
    if (!c || typeof c.setViewportState !== "function") return;
    // TEMP DEBUG（视口保留排查，确认后移除）
    console.log("[viewportStore.save]", { projectId, kind, viewport });
    try {
      c.setViewportState(projectId, kind, viewport);
    } catch (_e) {
      /* ignore */
    }
  },
};

export default desktopViewportStore;
