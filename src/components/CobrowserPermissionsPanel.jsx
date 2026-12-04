import React, { useEffect, useRef, useState } from 'react';
import { dataPanelStyle } from './CobrowserDataPanel';

export default function CobrowserPermissionsPanel({ bridge, onClose = () => {}, variant = 'modal', refreshNonce = 0 }) {
  const isTab = variant === 'tab';
  const isEmbedded = variant === 'embedded';
  const isPage = isTab || isEmbedded;
  const [state, setState] = useState({ records: [], requests: [], labels: {} });
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [scope, setScope] = useState('once'), [source, setSource] = useState(''), [confirm, setConfirm] = useState(null);
  const alive = useRef(true), working = useRef(false), panel = useRef(null), pending = useRef([]);
  const req = state.requests[0]; pending.current = state.requests;
  const refresh = async () => { const value = await bridge.permissions({ operation: 'list' }); if (alive.current && value?.ok) setState(value.result); };
  useEffect(() => {
    alive.current = true;
    if (!isPage) panel.current?.focus();
    void refresh();
    const timer = setInterval(() => void refresh(), 750);
    return () => {
      alive.current = false;
      clearInterval(timer);
      if (!isPage) {
        for (const r of pending.current) void bridge.permissions({ operation: 'answer', id: r.id, decision: 'cancel' });
      }
    };
  }, [isPage]);
  useEffect(() => {
    if (refreshNonce > 0) void refresh();
  }, [refreshNonce]);
  useEffect(() => { setScope('once'); setSource(''); if (!isPage) panel.current?.focus(); }, [req?.id, isPage]);
  const act = async payload => {
    if (working.current) return;
    working.current = true; setBusy(true); setError('');
    try {
      const result = await bridge.permissions(payload);
      if (!result?.ok) throw Error(result?.error || '请求已过期、页面已变更或权限无法保存');
      if (alive.current) setConfirm(null);
      await refresh();
    } catch (e) { if (alive.current) setError(e.message); }
    finally { working.current = false; setBusy(false); }
  };

  const body = (
    <>
      {isPage ? (
        <header className="cb-mgmt-header">
          <div>
            <div className="cb-mgmt-title-row">
              <h2>网站权限</h2>
              <span className="cb-mgmt-badge">仅此设备 / 默认 Profile</span>
            </div>
            <p className="cb-data-hint">摄像头、麦克风、位置、通知、读取剪贴板、屏幕共享按来源与顶层站点授权。普通写入剪贴板不询问，仍受浏览器安全限制。未接入的权限默认拒绝。操作系统仍可拒绝访问。</p>
          </div>
        </header>
      ) : (
        <>
          <div className="cb-data-tools"><h2>网站权限 · 此设备 / 默认 Profile</h2><button className="cbchrome-action" disabled={busy} onClick={onClose}>关闭</button></div>
          <p className="cb-data-hint">摄像头、麦克风、位置、通知、读取剪贴板、屏幕共享按来源与顶层站点授权。普通写入剪贴板不询问，仍受浏览器安全限制。未接入的权限默认拒绝。操作系统仍可拒绝访问。</p>
        </>
      )}
      {error && <p role="alert" className="cbchrome-error">{error}</p>}
      {req && <div className="cb-data-confirm"><h3>网页请求使用{req.types.map(t => state.labels[t]).join('、')}</h3><p>来源：{req.origin}<br />所在站点：{req.topSite}</p>
        <p className="cb-data-hint">仅本次指当前页面文档；导航后失效。本会话到应用退出为止；长期授权只保存在本机。无论是否长期允许，屏幕共享每次仍需选择画面，不共享系统音频。</p>
        {req.sources && <select aria-label="选择共享画面" value={source} onChange={e => setSource(e.target.value)} disabled={busy}><option value="">请选择窗口或屏幕…</option>{req.sources.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select>}
        <div className="cb-data-tools"><select aria-label="授权期限" value={scope} onChange={e => setScope(e.target.value)} disabled={busy}><option value="once">仅本次（当前页面）</option><option value="session">本会话允许</option><option value="always">长期允许</option></select>
          <button className="cbchrome-action" disabled={busy} onClick={() => act({ operation: 'answer', id: req.id, decision: 'cancel' })}>暂不允许</button>
          <button className="cbchrome-action" disabled={busy} onClick={() => act({ operation: 'answer', id: req.id, decision: 'deny' })}>拒绝并记住</button>
          <button className="cbchrome-action primary" disabled={busy || !!req.sources && !source} onClick={() => act({ operation: 'answer', id: req.id, decision: scope, sourceId: source })}>允许{req.sources ? '并共享所选画面' : ''}</button></div>
      </div>}
      {confirm && <div className="cb-data-confirm" role="alertdialog"><h3>确认{confirm.reset ? '重置为下次询问' : '撤销并阻止'}</h3><p>{confirm.row.origin} · {state.labels[confirm.row.type]}</p><p>将停止此顶层站点的相关页面文档，结束摄像头、麦克风、屏幕共享等使用。未保存的页面状态可能丢失；标签元数据保留，可重新打开。</p><div className="cb-data-tools"><button className="cbchrome-action" disabled={busy} onClick={() => setConfirm(null)}>取消</button><button className="cbchrome-action primary" disabled={busy} onClick={() => act({ operation: confirm.reset ? 'reset' : 'revoke', id: confirm.row.id, confirm: true })}>确认停止并{confirm.reset ? '重置' : '撤销'}</button></div></div>}
      {state.records.map(row => <div className="cb-data-row" key={row.id}><strong>{row.origin}</strong><div className="cb-data-hint">所在站点：{row.topSite} · {state.labels[row.type]} · {row.value === 'deny' ? '拒绝' : '允许'} · {({ once: '当前页面', session: '本会话', always: '长期' })[row.scope] || '长期'}</div><div className="cb-data-tools"><button className="cbchrome-action" disabled={busy || !!confirm} onClick={() => setConfirm({ row })}>撤销并阻止…</button><button className="cbchrome-action" disabled={busy || !!confirm} onClick={() => setConfirm({ row, reset: true })}>重置为下次询问…</button></div></div>)}
      {!state.records.length && !req && <p>尚无授权记录。网页请求敏感能力时会在这里询问。</p>}
    </>
  );

  if (isEmbedded) {
    return (
      <div className="cb-mgmt-embedded" ref={panel} aria-label="网站权限">
        <style>{dataPanelStyle}</style>
        {body}
      </div>
    );
  }

  if (isTab) {
    return (
      <div className="cb-mgmt-page" ref={panel} aria-label="网站权限">
        <style>{dataPanelStyle}</style>
        <main className="cb-mgmt-container">{body}</main>
      </div>
    );
  }

  return (
    <div className="cb-data-backdrop">
      <style>{dataPanelStyle}</style>
      <section className="cb-data-panel" ref={panel} tabIndex={-1} role={req ? 'alertdialog' : 'dialog'} aria-modal="true" aria-label="网站权限" onKeyDown={e => { if (e.key === 'Escape' && !busy) onClose(); }}>
        {body}
      </section>
    </div>
  );
}
