import React from 'react';
import './CobrowserNavigationStatus.css';
import { AlertTriangle, RotateCw } from 'lucide-react';

const MESSAGES = {
  dns: ['无法找到这个网站', '域名未能解析。请检查网址拼写，或稍后重试。'],
  connection: ['无法连接到这个网站', '连接被拒绝或中断。网站服务、网络或防火墙都可能导致此问题。'],
  timeout: ['连接超时', '本次连接未能及时完成。请检查网络或稍后重试。'],
  network: ['网络连接不可用', '执行设备的网络已断开或发生变化。'],
  proxy: ['代理连接失败', '无法通过当前代理建立连接。请检查代理设置；不会自动更换代理。'],
  security: ['连接不安全', '证书校验或安全连接失败。已保持安全拒绝，不提供绕过验证。'],
  blocked: ['访问被阻止', '请求被客户端或安全策略阻止。'],
  redirect: ['网页重定向次数过多', '网站反复跳转，未能完成导航。不会自动清除网站数据。'],
  address: ['无法打开这个地址', '地址无效或使用了不支持的协议。'],
  response: ['网站未返回有效响应', '连接未能得到可加载的网页响应。'],
  crash: ['页面已崩溃', '页面的渲染进程已退出。可以尝试重新加载。'],
  unknown: ['网页未能加载', '本次导航失败。可查看错误码并重试。'],
};
export function hasNavigationStatus(n) {
  // Keep identical to main/navigationOverlay without importing Node-only code.
  return !!n && ['failed', 'crashed'].includes(n.status);
}
// Outside the native viewport: a normal-flow toolbar notice never hides the
// WebContentsView/canvas, intercepts page input, or cancels a first-paint handoff.
export function CobrowserNavigationNotice({ navigation: n, onStop }) {
  // Older executors may still send slow=true; deliberately ignore it.
  if (!n || hasNavigationStatus(n) || !n.unresponsive) return null;
  return <div className="cobrowser-navigation-notice" role="status" aria-live="polite">
    <RotateCw size={13} aria-hidden="true" />
    <span>页面暂时无响应，可继续等待恢复</span>
    {n.loading && <button type="button" onClick={onStop}>停止加载</button>}
  </div>;
}
export default function CobrowserNavigationStatus({ navigation: n, device = '本机', onRetry, onStop, onBack, canGoBack }) {
  if (!hasNavigationStatus(n)) return null;
  const [title, text] = MESSAGES[n.error?.category] || MESSAGES.unknown;
  let site = '当前页面';
  try { const u = new URL(n.requestedUrl); site = u.origin === 'null' ? u.protocol : u.host; } catch {}
  return <section className="cobrowser-navigation-status" data-native-viewport-surface="navigation-status" role="status" aria-live="polite">
    <div className="cobrowser-navigation-card">
      <AlertTriangle size={30} aria-hidden="true" />
      <h2>{title}</h2><p className="cobrowser-navigation-site">{site}</p><p>{text}</p>
      {n.error?.code && <code>{n.error.code}</code>}
      <div className="cobrowser-jsdialog-actions">
        <button className="cobrowser-jsdialog-btn" onClick={onRetry} disabled={!n.canRetry}>重试</button>
        {canGoBack && <button className="cobrowser-jsdialog-btn" onClick={onBack}>返回</button>}
      </div>
      {!n.canRetry && <p>此请求可能包含表单提交，或无法确认可安全重放。请返回后重新操作；不会自动重发。</p>}
      <details><summary>查看详情</summary><p>执行设备：{device}</p>
        <p>失败类别：{n.error?.category || '尚未确认失败'}；阶段：{n.error?.stage || 'unknown'}（unknown 表示无法确认）</p>
        <p>请求方法：{n.method || '未知'}。错误码不代表已完成完整网络诊断。</p>
      </details>
    </div>
  </section>;
}
