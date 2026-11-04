import React, { useEffect, useMemo, useRef, useState } from 'react';

export const dataPanelStyle = `
.cb-data-backdrop { position:fixed; inset:0; background:#0006; display:grid; place-items:center; color:var(--cbchrome-text); font:13px/1.5 -apple-system,BlinkMacSystemFont,sans-serif; }
.cb-data-panel { width:min(760px,92vw); max-height:90vh; overflow:auto; box-sizing:border-box; padding:20px; border:1px solid var(--cbchrome-border); border-radius:14px; background:var(--cbchrome-bg); box-shadow:0 12px 40px #0004; }
.cb-data-panel h2 { font-size:16px; margin:0 0 12px; }
.cb-data-row { padding:12px 0; border-top:1px solid var(--cbchrome-border); overflow-wrap:anywhere; }
.cb-data-tools { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin:8px 0; }
.cb-data-hint { color:var(--cbchrome-muted); font-size:12px; }
.cb-data-confirm { border:1px solid var(--cbchrome-border-strong); padding:14px; border-radius:10px; margin:12px 0; }
.cb-data-panel select { color:var(--cbchrome-text); background:var(--cbchrome-bg-muted); border:1px solid var(--cbchrome-border); padding:6px; border-radius:6px; }
`;
export const bytes = n => n == null ? '未知' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MiB` : `${(n / 1073741824).toFixed(2)} GiB`;
const labels = { cookies: '清除 Cookie', data: '清除网站数据', cache: '清除网站缓存（含离线缓存）', httpCache: '清除所有网站 HTTP 缓存', legacy: '移除旧分区' };
export default function CobrowserDataPanel({ bridge, currentOrigin, onClose }) {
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
    alive.current = true; panel.current?.focus(); void perform(refresh);
    return () => { alive.current = false; if (token.current) void bridge.data({ operation: 'cancel', token: token.current }); };
  }, []);
  const close = () => { if (!working.current) onClose(); };
  useEffect(() => { const key = e => { if (e.key === 'Escape') { e.preventDefault(); close(); } }; document.addEventListener('keydown', key); return () => document.removeEventListener('keydown', key); }, []);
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
  return <div className="cb-data-backdrop"><style>{dataPanelStyle}</style><section className="cb-data-panel" role="dialog" aria-modal="true" aria-label="浏览数据管理" tabIndex={-1} ref={panel}>
    <div className="cb-data-tools"><h2>浏览数据管理 · 此设备</h2><button className="cbchrome-action" disabled={busy} onClick={close}>关闭</button></div>
    <p className="cb-data-hint">网站数据操作作用于 Cobrowser 分区，不删除收藏、密码或对话。网站数据范围：全部时间；浏览历史可另按时间清除。</p>
    <button className="cbchrome-action" disabled={busy || !!plan} onClick={() => bridge.setMode('history')}>清除浏览历史（按时间 / 全部）…</button>
    <button className="cbchrome-action" disabled={busy || !!plan} onClick={() => bridge.setMode('permissions')}>网站权限…</button>
    {error && <p role="alert" className="cbchrome-error">{error}</p>}
    {plan ? <div className="cb-data-confirm" role="alertdialog" aria-label="确认清理范围"><h2>{labels[plan.action]}</h2><p>{plan.message}</p><p>确认期间本机 agent 浏览操作已暂停（2 分钟后确认过期）。</p>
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
    {disk && !plan && <div className="cb-data-row"><h2>磁盘文件逻辑大小：{bytes(disk.total)}</h2><p className="cb-data-hint">运行中近似快照；Blob 可能仍被页面引用，不按文件夹直接删除。</p>{disk.categories.map(c => <div key={c.type}>{c.type}: {bytes(c.bytes)}</div>)}<h3>旧的按对话分区</h3>{disk.legacy.map(l => <div className="cb-data-row" key={l.id}>{l.id} · {bytes(l.bytes)} <button className="cbchrome-action" disabled={busy} onClick={() => prepare('legacy', null, l.id)}>移到废纸篓…</button></div>)}</div>}
  </section></div>;
}
