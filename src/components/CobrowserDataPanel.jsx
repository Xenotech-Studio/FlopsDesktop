import React, { useEffect, useMemo, useRef, useState } from 'react';

export const dataPanelStyle = `
.cb-data-backdrop, .cb-mgmt-page, .cb-mgmt-embedded {
  --cbmgmt-bg: var(--color-bg, #fafafa);
  --cbmgmt-surface: var(--color-bg, #ffffff);
  --cbmgmt-surface-muted: var(--color-bg-muted, #f3f4f6);
  --cbmgmt-text: var(--color-text, #262626);
  --cbmgmt-text-strong: var(--color-text-strong, #171717);
  --cbmgmt-muted: var(--color-text-muted, #737373);
  --cbmgmt-border: var(--color-border, rgba(0, 0, 0, .1));
  --cbmgmt-border-strong: var(--color-border-strong, #d4d4d4);
  --cbmgmt-primary-bg: var(--cbchrome-primary-bg, #171717);
  --cbmgmt-primary-text: var(--cbchrome-primary-text, #ffffff);
  --cbmgmt-hover: var(--cbchrome-hover-strong, rgba(0, 0, 0, .08));
  --cbmgmt-danger: #b42318;
  color: var(--cbmgmt-text);
  font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
html[data-theme="dark"] .cb-data-backdrop,
html[data-theme="dark"] .cb-mgmt-page,
html[data-theme="dark"] .cb-mgmt-embedded {
  --cbmgmt-bg: #191919;
  --cbmgmt-surface: #222224;
  --cbmgmt-surface-muted: #2c2c2f;
  --cbmgmt-text: #ededed;
  --cbmgmt-text-strong: #fafafa;
  --cbmgmt-muted: #a3a3a3;
  --cbmgmt-border: rgba(255, 255, 255, .12);
  --cbmgmt-border-strong: #4a4a4f;
  --cbmgmt-primary-bg: #ededed;
  --cbmgmt-primary-text: #171717;
  --cbmgmt-hover: rgba(255, 255, 255, .1);
  --cbmgmt-danger: #f28b82;
}
@media (prefers-color-scheme: dark) {
  .cb-data-backdrop {
    --cbmgmt-bg: #1e1e1e;
    --cbmgmt-surface: #1e1e1e;
    --cbmgmt-surface-muted: #2a2a2a;
    --cbmgmt-text: #ededed;
    --cbmgmt-text-strong: #fafafa;
    --cbmgmt-muted: #a3a3a3;
    --cbmgmt-border: rgba(255, 255, 255, .12);
    --cbmgmt-border-strong: #4a4a4a;
    --cbmgmt-primary-bg: #3a3a3a;
    --cbmgmt-primary-text: #ededed;
    --cbmgmt-hover: rgba(255, 255, 255, .1);
    --cbmgmt-danger: #f28b82;
  }
}
.cb-data-backdrop { position: fixed; inset: 0; background: #0006; display: grid; place-items: center; }
.cb-data-panel { width: min(760px, 92vw); max-height: 90vh; overflow: auto; box-sizing: border-box; padding: 20px; border: 1px solid var(--cbmgmt-border); border-radius: 14px; background: var(--cbmgmt-surface); box-shadow: 0 12px 40px #0004; }
.cb-mgmt-page { position: absolute; inset: 0; overflow-y: auto; background: var(--cbmgmt-bg); padding: 28px 32px 48px; box-sizing: border-box; }
.cb-mgmt-embedded { max-width: 820px; }
.cb-mgmt-container { max-width: 820px; margin: 0 auto; }
.cb-mgmt-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 16px; padding-bottom: 14px; border-bottom: 1px solid var(--cbmgmt-border); }
.cb-mgmt-title-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.cb-mgmt-page h2, .cb-mgmt-embedded h2, .cb-data-panel h2 { font-size: 18px; font-weight: 600; margin: 0; color: var(--cbmgmt-text-strong); }
.cb-mgmt-embedded h2 { font-size: 16px; }
.cb-data-panel h2 { font-size: 16px; margin: 0 0 12px; }
.cb-mgmt-page h3, .cb-mgmt-embedded h3, .cb-data-panel h3 { font-size: 13px; font-weight: 600; margin: 18px 0 8px; color: var(--cbmgmt-text-strong); }
.cb-mgmt-badge { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 500; color: var(--cbmgmt-muted); background: var(--cbmgmt-surface-muted); border: 1px solid var(--cbmgmt-border); }
.cb-data-row { padding: 12px 14px; margin: 8px 0; border: 1px solid var(--cbmgmt-border); border-radius: 10px; background: var(--cbmgmt-surface); overflow-wrap: anywhere; }
.cb-data-panel .cb-data-row { padding: 12px 0; margin: 0; border: 0; border-top: 1px solid var(--cbmgmt-border); border-radius: 0; background: transparent; }
.cb-data-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 10px 0; }
.cb-data-hint { color: var(--cbmgmt-muted); font-size: 12px; line-height: 1.6; margin: 4px 0; }
.cb-data-confirm { border: 1px solid var(--cbmgmt-border-strong); background: var(--cbmgmt-surface); padding: 14px 16px; border-radius: 12px; margin: 12px 0; }
.cb-mgmt-page .cbchrome-action, .cb-mgmt-embedded .cbchrome-action, .cb-data-panel .cbchrome-action { height: 32px; border: 1px solid var(--cbmgmt-border-strong); border-radius: 8px; padding: 0 12px; cursor: pointer; color: var(--cbmgmt-text); background: var(--cbmgmt-surface-muted); font: inherit; font-size: 12px; }
.cb-mgmt-page .cbchrome-action:hover:not(:disabled), .cb-mgmt-embedded .cbchrome-action:hover:not(:disabled), .cb-data-panel .cbchrome-action:hover:not(:disabled) { background: var(--cbmgmt-hover); }
.cb-mgmt-page .cbchrome-action.primary, .cb-mgmt-embedded .cbchrome-action.primary, .cb-data-panel .cbchrome-action.primary { font-weight: 600; background: var(--cbmgmt-primary-bg); border-color: var(--cbmgmt-primary-bg); color: var(--cbmgmt-primary-text); }
.cb-mgmt-page .cbchrome-action:disabled, .cb-mgmt-embedded .cbchrome-action:disabled, .cb-data-panel .cbchrome-action:disabled { opacity: .45; cursor: default; }
.cb-mgmt-page .cbchrome-input, .cb-mgmt-embedded .cbchrome-input, .cb-data-panel .cbchrome-input { box-sizing: border-box; flex: 1 1 220px; min-width: 0; height: 32px; border: 1px solid var(--cbmgmt-border-strong); border-radius: 8px; padding: 0 10px; color: var(--cbmgmt-text); background: var(--cbmgmt-surface); font: inherit; font-size: 12px; outline: none; }
.cb-mgmt-page .cbchrome-input:focus, .cb-mgmt-embedded .cbchrome-input:focus, .cb-data-panel .cbchrome-input:focus { border-color: var(--cbmgmt-text-strong); }
.cb-mgmt-page select, .cb-mgmt-embedded select, .cb-data-panel select, .cb-mgmt-page input[type="datetime-local"], .cb-mgmt-embedded input[type="datetime-local"], .cb-data-panel input[type="datetime-local"] { height: 32px; color: var(--cbmgmt-text); background: var(--cbmgmt-surface); border: 1px solid var(--cbmgmt-border-strong); padding: 0 8px; border-radius: 8px; font: inherit; font-size: 12px; }
.cb-mgmt-page .cbchrome-error, .cb-mgmt-embedded .cbchrome-error, .cb-data-panel .cbchrome-error { margin: 8px 0; color: var(--cbmgmt-danger); font-size: 12px; }
.cb-history-link { display: inline-block; padding: 0; border: 0; background: transparent; color: var(--cbmgmt-text-strong); font: inherit; font-weight: 600; text-align: left; cursor: pointer; overflow-wrap: anywhere; }
.cb-history-link:hover { text-decoration: underline; }
.cb-history-url { color: var(--cbmgmt-muted); font-size: 12px; overflow-wrap: anywhere; margin-top: 2px; }
`;
export const bytes = n => n == null ? '未知' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MiB` : `${(n / 1073741824).toFixed(2)} GiB`;
const labels = { cookies: '清除 Cookie', data: '清除网站数据', cache: '清除网站缓存（含离线缓存）', httpCache: '清除所有网站 HTTP 缓存', legacy: '移除旧分区' };

export default function CobrowserDataPanel({ bridge, currentOrigin = '', onClose = () => {}, variant = 'modal', onOpenTab = null, refreshNonce = 0 }) {
  const isTab = variant === 'tab';
  const isEmbedded = variant === 'embedded';
  const isPage = isTab || isEmbedded;
  const [rows, setRows] = useState([]), [warnings, setWarnings] = useState([]), [disk, setDisk] = useState(null);
  const [query, setQuery] = useState(currentOrigin || ''), [sort, setSort] = useState('domain');
  const [plan, setPlan] = useState(null), [result, setResult] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const token = useRef(null), alive = useRef(true), working = useRef(false), panel = useRef(null);
  const call = async request => { const response = await bridge.data(request); if (!response?.ok) throw Error(response?.error || '操作失败'); return response.result; };
  const perform = async fn => {
    if (working.current) return;
    working.current = true; setBusy(true); setError('');
    try { await fn(); } catch (e) { if (alive.current) setError(e.message); }
    finally { working.current = false; if (alive.current) setBusy(false); }
  };
  const refresh = async () => { const value = await call({ operation: 'list' }); if (alive.current) { setRows(value.rows); setWarnings(value.warnings); } };
  useEffect(() => {
    alive.current = true;
    if (!isPage) panel.current?.focus();
    void perform(refresh);
    return () => { alive.current = false; if (token.current) void bridge.data({ operation: 'cancel', token: token.current }); };
  }, []);
  useEffect(() => {
    if (!plan) setQuery(currentOrigin || '');
  }, [currentOrigin]);
  useEffect(() => {
    if (refreshNonce > 0 && !plan) void perform(refresh);
  }, [refreshNonce]);
  const close = () => { if (!working.current) onClose(); };
  useEffect(() => {
    if (isPage) return undefined;
    const key = e => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [isPage]);
  const filtered = useMemo(() => rows.filter(r => r.origin.toLowerCase().includes(query.toLowerCase())).sort((a, b) => sort === 'size' ? (b.usage ?? -1) - (a.usage ?? -1) : a.domain.localeCompare(b.domain) || a.origin.localeCompare(b.origin)), [rows, query, sort]);
  const prepare = (action, origin, legacyId) => perform(async () => {
    const next = await call({ operation: 'prepare', action, origin, legacyId });
    if (!alive.current) { void bridge.data({ operation: 'cancel', token: next.token }); return; }
    token.current = next.token; setPlan(next); setResult(null);
  });
  const cancel = () => perform(async () => { await call({ operation: 'cancel', token: token.current }); token.current = null; setPlan(null); });
  const commit = () => perform(async () => {
    try { const value = await call({ operation: 'commit', token: token.current }); if (alive.current) { setResult(value); setDisk(null); } }
    finally { token.current = null; if (alive.current) setPlan(null); }
    await refresh();
  });
  const openHistory = () => { if (onOpenTab) onOpenTab({ kind: 'settings', subpage: 'history' }); else bridge.setMode?.('history'); };
  const openPermissions = () => { if (onOpenTab) onOpenTab({ kind: 'settings', subpage: 'permissions' }); else bridge.setMode?.('permissions'); };
  const showAllOrigins = () => {
    setQuery('');
    if (onOpenTab && currentOrigin) onOpenTab({ kind: 'settings', subpage: 'data', origin: '' });
  };

  const body = (
    <>
      {isPage ? (
        <header className="cb-mgmt-header">
          <div>
            <div className="cb-mgmt-title-row">
              <h2>{currentOrigin ? '当前网站数据' : '浏览数据管理'}</h2>
              <span className="cb-mgmt-badge">仅此设备</span>
            </div>
            <p className="cb-data-hint">网站数据操作作用于本机 Cobrowser 分区，不删除收藏、密码或对话，也不会同步到其它设备。网站数据范围：全部时间；浏览历史可另按时间清除。</p>
          </div>
        </header>
      ) : (
        <>
          <div className="cb-data-tools"><h2>浏览数据管理 · 此设备</h2><button className="cbchrome-action" disabled={busy} onClick={close}>关闭</button></div>
          <p className="cb-data-hint">网站数据操作作用于 Cobrowser 分区，不删除收藏、密码或对话。网站数据范围：全部时间；浏览历史可另按时间清除。</p>
        </>
      )}
      <div className="cb-data-tools">
        {currentOrigin ? <button className="cbchrome-action" disabled={busy || !!plan} onClick={showAllOrigins}>显示所有网站</button> : null}
        <button className="cbchrome-action" disabled={busy || !!plan} onClick={openHistory}>清除浏览历史（按时间 / 全部）…</button>
        <button className="cbchrome-action" disabled={busy || !!plan} onClick={openPermissions}>网站权限…</button>
      </div>
      {error && <p role="alert" className="cbchrome-error">{error}</p>}
      {plan ? <div className="cb-data-confirm" role="alertdialog" aria-label="确认清理范围"><h3>{labels[plan.action]}</h3><p>{plan.message}</p><p>确认期间本机 agent 浏览操作已暂停（2 分钟后确认过期）。</p>
        {plan.tabs.map(t => <div key={t.id}>受影响标签 #{t.id} · {t.origin}</div>)}
        <div className="cb-data-tools"><button className="cbchrome-action" disabled={busy} onClick={cancel}>取消</button><button className="cbchrome-action primary" disabled={busy} onClick={commit}>确认{labels[plan.action]}</button></div>
      </div> : <>
        <div className="cb-data-tools"><input className="cbchrome-input" aria-label="搜索站点" placeholder="搜索域名 / origin" value={query} onChange={e => setQuery(e.target.value)} /><select aria-label="排序" value={sort} onChange={e => setSort(e.target.value)}><option value="domain">按域名</option><option value="size">按已知用量</option></select><button className="cbchrome-action" disabled={busy} onClick={() => perform(refresh)}>刷新</button></div>
        <div className="cb-data-tools"><button className="cbchrome-action" disabled={busy} onClick={() => prepare('httpCache')}>{labels.httpCache}</button><button className="cbchrome-action" disabled={busy} onClick={() => perform(async () => { const value = await call({ operation: 'disk' }); if (alive.current) setDisk(value); })}>磁盘占用 / 旧分区</button></div>
        {warnings.map(w => <p className="cb-data-hint" key={w}>{w}</p>)}
        {busy && <p role="status">正在处理…</p>}
        {filtered.map(row => <div className="cb-data-row" key={row.origin}><strong>{row.origin}</strong><div className="cb-data-hint">域 {row.domain} · Cookie {row.cookieCount} · 配额存储 {bytes(row.usage)}</div><div className="cb-data-hint">{row.breakdown.map(x => `${x.type}: ${bytes(x.bytes)}`).join(' · ') || '分类用量暂不可用'}</div><div className="cb-data-tools">{['cookies', 'data', 'cache'].map(action => <button key={action} className="cbchrome-action" disabled={busy} onClick={() => prepare(action, row.origin)}>{labels[action]}</button>)}</div></div>)}
        {!busy && !filtered.length && <p>没有匹配的已发现站点；这不表示磁盘没有其它站点数据。</p>}
      </>}
      {result && <div className="cb-data-confirm" role="status"><p>{result.message}</p>{result.verification?.map((v, i) => <div key={i}>{v.type} 剩余：{v.remaining == null ? '未验证' : v.remaining}</div>)}{result.tabs?.map(t => <div key={t.id}>建议重载：标签 #{t.id} · {t.origin}</div>)}</div>}
      {disk && !plan && <div className="cb-data-row"><h3>磁盘文件逻辑大小：{bytes(disk.total)}</h3><p className="cb-data-hint">运行中近似快照；Blob 可能仍被页面引用，不按文件夹直接删除。</p>{disk.categories.map(c => <div key={c.type}>{c.type}: {bytes(c.bytes)}</div>)}<h3>旧的按对话分区</h3>{disk.legacy.map(l => <div className="cb-data-row" key={l.id}>{l.id} · {bytes(l.bytes)} <button className="cbchrome-action" disabled={busy} onClick={() => prepare('legacy', null, l.id)}>移到废纸篓…</button></div>)}</div>}
    </>
  );

  if (isEmbedded) {
    return (
      <div className="cb-mgmt-embedded" ref={panel} aria-label="浏览数据管理">
        <style>{dataPanelStyle}</style>
        {body}
      </div>
    );
  }

  if (isTab) {
    return (
      <div className="cb-mgmt-page" ref={panel} aria-label="浏览数据管理">
        <style>{dataPanelStyle}</style>
        <main className="cb-mgmt-container">{body}</main>
      </div>
    );
  }

  return (
    <div className="cb-data-backdrop">
      <style>{dataPanelStyle}</style>
      <section className="cb-data-panel" role="dialog" aria-modal="true" aria-label="浏览数据管理" tabIndex={-1} ref={panel}>
        {body}
      </section>
    </div>
  );
}
