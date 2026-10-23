import React, { useEffect, useRef, useState } from 'react';

export default function CobrowserProxyFailures({ proxy, bridge, dismiss }) {
  // Snapshot selection on opening; live errors must not reselect unchecked rows.
  const rows = proxy.failures || [];
  const [selected, setSelected] = useState(() => rows.map(row => row.domain));
  const [action, setAction] = useState('proxy');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function add() {
    setBusy(true); setError('');
    try {
      const result = await bridge.addProxyConditions({ domains: selected, action, source: 'failures', tabId: proxy.failureTabId });
      if (!mounted.current) return; // An old result must not dismiss a newly opened menu/tab.
      // Main process closes only the matching menu revision before replying.
      if (!result?.ok) setError(result?.reason === 'limit' ? '规则已达上限，请先整理现有规则。' : '未能应用规则，请重试。');
    } catch { if (mounted.current) setError('未能应用规则，请重试。'); }
    finally { if (mounted.current) setBusy(false); }
  }
  return <div className="cbchrome-menu cbchrome-proxy-failures" role="dialog" aria-label="处理加载失败">
    <h3>处理加载失败</h3>
    <p>资源加载失败可能由网络、代理服务器或网站本身导致。这里只报告失败，不判断原因；请自行选择。</p>
    <div className="cbchrome-failure-list">
      {rows.map(row => <label key={row.domain}>
        <input type="checkbox" checked={selected.includes(row.domain)} disabled={busy} onChange={e => setSelected(ids => e.target.checked ? [...ids, row.domain] : ids.filter(id => id !== row.domain))} />
        <span title={row.pattern}>{row.pattern}</span><small>{row.count} 次</small>
      </label>)}
      {!rows.length && <p>暂无待处理的加载失败。</p>}
    </div>
    <label className="cbchrome-failure-action">对所选域名使用
      <select aria-label="对所选域名使用" value={action} disabled={busy} onChange={e => setAction(e.target.value)}>
        <option value="proxy">走代理（proxy 服务器）</option><option value="direct">直连</option>
      </select>
    </label>
    <p>应用后会更新或添加域名规则，并保持当前代理模式不变；当前本机页面会自动刷新，表单提交页除外。</p>
    {error && <p role="alert">{error}</p>}
    <div className="cbchrome-failure-actions">
      <button disabled={busy} onClick={dismiss}>取消</button>
      <button className="is-primary" disabled={busy || !selected.length} onClick={add}>{busy ? '应用中…' : '应用'}</button>
    </div>
  </div>;
}
