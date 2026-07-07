/**
 * 全局下载拦截器（Desktop 安全网）。
 *
 * 历史上文件卡片用 `<a href download target="_blank">` 触发下载；在 Electron 里
 * target="_blank" 会开一个子 BrowserWindow 承载下载，关掉子窗即中断——体验很差。
 *
 * 这里在捕获阶段拦截所有 `a[download]` 的左键点击，改走主进程 downloadManager
 * （原生保存对话框 + 主进程流式下载，不绑定窗口）。凡是没被单独增强成进度卡片的
 * 下载链接，都能因此获得「原生保存位置 + 关窗不中断」的基础体验。
 *
 * 仅在 Desktop（存在 window.flopsCore.fileDownload）生效；Web 端不安装，保持原生 <a> 行为。
 * 只处理 http(s) 直链；blob:/data: 等就地生成的下载放行给默认行为。
 */
export function installDownloadInterceptor() {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const api = window.flopsCore && window.flopsCore.fileDownload;
  if (!api || typeof api.start !== "function") return;
  if (window.__flopsDownloadInterceptorInstalled) return;
  window.__flopsDownloadInterceptorInstalled = true;

  document.addEventListener(
    "click",
    (event) => {
      // 仅左键、未被修饰键/已阻止的点击
      if (event.button !== 0 || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      const target = event.target;
      if (!target || typeof target.closest !== "function") return;
      const anchor = target.closest("a[download]");
      if (!anchor) return;

      const href = anchor.getAttribute("href") || anchor.href || "";
      if (!/^https?:/i.test(href)) return; // blob:/data:/相对锚点等放行

      event.preventDefault();
      event.stopPropagation();

      const nameAttr = anchor.getAttribute("download");
      const filename = nameAttr && nameAttr !== "true" ? nameAttr : undefined;
      try {
        api.start({ url: href, filename });
      } catch (_e) {
        /* 拦截失败不影响页面其它逻辑 */
      }
    },
    true, // 捕获阶段：早于卡片自身 onClick，避免旧的 target=_blank 开窗
  );
}

export default installDownloadInterceptor;
