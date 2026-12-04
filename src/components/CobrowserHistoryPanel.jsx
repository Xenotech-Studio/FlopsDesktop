import React, { useEffect, useRef, useState } from 'react';
import { dataPanelStyle } from './CobrowserDataPanel';
import { formatUserDateTime, userInstantParts, userWallTimeEpoch } from '../utils/userTime.js';
import { isSafeHttpUrl } from '../lib/cobrowserInternalTabs.mjs';

export default function CobrowserHistoryPanel({ bridge, onClose = () => {}, variant = 'modal', onOpenUrl = null, refreshNonce = 0 }) {
  const isTab = variant === 'tab';
  const isEmbedded = variant === 'embedded';
  const isPage = isTab || isEmbedded;
  const [data, setData] = useState(null), [query, setQuery] = useState(''), [source, setSource] = useState('');
  const [offset, setOffset] = useState(0), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [range, setRange] = useState('24'), [from, setFrom] = useState(''), [to, setTo] = useState(''), [confirmation, setConfirmation] = useState(null);
  const epoch = useRef(0), working = useRef(false), panel = useRef(null);
  async function refresh() {
    const current = ++epoch.current;
    const response = await bridge.history({ operation: 'list', query, source, offset });
    if (current !== epoch.current) return;
    if (response?.ok) { setData(response.result); setError(''); }
    else setError(response?.error || '历史暂不可用');
  }
  useEffect(() => {
    if (!isPage) panel.current?.focus();
    return () => { epoch.current++; };
  }, [isPage]);
  useEffect(() => { const timer = setTimeout(() => { void refresh().catch(() => setError('历史暂不可用')); }, 200); return () => { clearTimeout(timer); epoch.current++; }; }, [query, source, offset]);
  useEffect(() => {
    if (refreshNonce > 0) void refresh().catch(() => setError('历史暂不可用'));
  }, [refreshNonce]);
  async function act(payload) {
    if (working.current) return;
    working.current = true; setBusy(true); setError(''); epoch.current++;
    try {
      const response = await bridge.history(payload);
      if (!response?.ok) throw Error(response?.error || '操作未完成');
      setConfirmation(null); await refresh();
    } catch (e) { setError(e.message); }
    finally { working.current = false; setBusy(false); }
  }
  function prepareRange() {
    if (range === 'all') { setConfirmation({ all: true, label: '清空此设备全部浏览历史（不受搜索/来源筛选影响）' }); return; }
    const end = range === 'custom' ? userWallTimeEpoch(to) : Date.now();
    const start = range === 'custom' ? userWallTimeEpoch(from) : end - Number(range) * 3600000;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) { setError('请选择有效的起止时间'); return; }
    setConfirmation({ from: start, to: end, label: `删除 ${formatUserDateTime(start)} 至 ${formatUserDateTime(end)} 的全部来源记录（含起点、不含终点，不受搜索筛选影响）` });
  }
  let lastDate = '';
  const body = (
    <>
      {isPage ? (
        <header className="cb-mgmt-header">
          <div>
            <div className="cb-mgmt-title-row">
              <h2>浏览历史</h2>
              <span className="cb-mgmt-badge">仅此设备</span>
            </div>
            <p className="cb-data-hint">本机加密保存 90 天，不上传或同步。仅记录顶层 HTTP(S) URL、标题、时间和来源，不采集页面正文或表单字段；URL 查询参数本身仍可能含敏感信息。纯锚点跳转不记。</p>
            <p className="cb-data-hint">来源按导航前的用户/agent 操作归因，脚本自动跳转继承最近来源，不是审计证明。现有标签/对话功能的数据不属于此历史库，清除此处不会清理它们。</p>
          </div>
        </header>
      ) : (
        <>
          <div className="cb-data-tools"><h2>浏览历史 · 此设备</h2><button className="cbchrome-action" disabled={busy} onClick={onClose}>关闭</button></div>
          <p className="cb-data-hint">本机加密保存 90 天，不上传或同步。仅记录顶层 HTTP(S) URL、标题、时间和来源，不采集页面正文或表单字段；URL 查询参数本身仍可能含敏感信息。纯锚点跳转不记。</p>
          <p className="cb-data-hint">来源按导航前的用户/agent 操作归因，脚本自动跳转继承最近来源，不是审计证明。现有标签/对话功能的数据不属于此历史库，清除此处不会清理它们。</p>
        </>
      )}
      <div className="cb-data-tools"><button className="cbchrome-action" disabled={busy || !data} onClick={() => act({operation:'pause', paused: !data.paused})}>{data?.paused ? '恢复记录' : '暂停记录'}</button><span>{data ? data.paused ? '已暂停（不补记暂停期间访问）' : '正在记录' : '正在读取…'}</span><button className="cbchrome-action" disabled={busy} onClick={() => void refresh().catch(() => setError('历史暂不可用'))}>刷新 / 重试</button></div>
      {error && <p role="alert" className="cbchrome-error">{error}</p>}
      <div className="cb-data-tools"><input className="cbchrome-input" aria-label="搜索历史" placeholder="搜索 URL / 标题" value={query} disabled={busy} onChange={e => { setQuery(e.target.value); setOffset(0); }} /><select aria-label="历史来源" value={source} disabled={busy} onChange={e => { setSource(e.target.value); setOffset(0); }}><option value="">全部来源</option><option value="user">用户</option><option value="agent">agent</option></select></div>
      <div className="cb-data-tools"><select aria-label="清除历史时间范围" value={range} disabled={busy} onChange={e => setRange(e.target.value)}><option value="1">最近一小时</option><option value="24">最近 24 小时</option><option value="168">最近 7 天</option><option value="2160">最近 90 天</option><option value="custom">自定义时间范围</option><option value="all">全部时间</option></select>{range === 'custom' && <><input type="datetime-local" aria-label="开始时间" value={from} onChange={e => setFrom(e.target.value)} /><input type="datetime-local" aria-label="结束时间" value={to} onChange={e => setTo(e.target.value)} /></>}<button className="cbchrome-action" disabled={busy || !data} onClick={prepareRange}>清除浏览历史…</button></div>
      {confirmation && <div className="cb-data-confirm" role="alertdialog"><h3>{confirmation.label}</h3><p>不可撤销。只删除本机历史，不删除 Cookie、网站数据、收藏或密码。清空后继续浏览会产生新记录；如不需要，请先暂停记录。</p><div className="cb-data-tools"><button className="cbchrome-action" disabled={busy} onClick={() => setConfirmation(null)}>取消</button><button className="cbchrome-action primary" disabled={busy} onClick={() => act({operation:'remove', confirm:true, ...confirmation})}>确认删除</button></div></div>}
      {(data?.entries || []).map(row => {
        const parts = userInstantParts(row.at);
        const dayKey = parts ? `${parts.year}-${parts.month}-${parts.day}` : '';
        const date = formatUserDateTime(row.at, { year: 'numeric', month: '2-digit', day: '2-digit' });
        const heading = dayKey !== lastDate; lastDate = dayKey;
        const canOpen = typeof onOpenUrl === 'function' && isSafeHttpUrl(row.url);
        return <React.Fragment key={row.id}>{heading && <h3>{date}</h3>}<div className="cb-data-row">
          {canOpen
            ? <button type="button" className="cb-history-link" onClick={() => onOpenUrl(row.url)}>{row.title || row.url}</button>
            : <strong>{row.title || row.url}</strong>}
          <div className="cb-history-url">{row.url}</div>
          <div className="cb-data-hint">{formatUserDateTime(row.at, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })} · {row.source === 'agent' ? 'agent' : '用户'}</div>
          <div className="cb-data-tools">
            {canOpen && <button type="button" className="cbchrome-action" disabled={busy} onClick={() => onOpenUrl(row.url)}>打开</button>}
            <button type="button" className="cbchrome-action" disabled={busy} onClick={() => setConfirmation({ id:row.id, label:'删除这条浏览历史' })}>删除…</button>
          </div>
        </div></React.Fragment>;
      })}
      {data && !data.entries.length && <p>没有匹配记录。</p>}
      <div className="cb-data-tools"><button className="cbchrome-action" disabled={busy || offset === 0} onClick={() => setOffset(Math.max(0,offset-200))}>上一页</button><span>共 {data?.total || 0} 条</span><button className="cbchrome-action" disabled={busy || offset+200 >= (data?.total || 0)} onClick={() => setOffset(offset+200)}>下一页</button></div>
    </>
  );

  if (isEmbedded) {
    return (
      <div className="cb-mgmt-embedded" ref={panel} aria-label="浏览历史">
        <style>{dataPanelStyle}</style>
        {body}
      </div>
    );
  }

  if (isTab) {
    return (
      <div className="cb-mgmt-page" ref={panel} aria-label="浏览历史">
        <style>{dataPanelStyle}</style>
        <main className="cb-mgmt-container">{body}</main>
      </div>
    );
  }

  return (
    <div className="cb-data-backdrop">
      <style>{dataPanelStyle}</style>
      <section className="cb-data-panel" ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-label="浏览历史" onKeyDown={e => { if (e.key === 'Escape' && !busy) onClose(); }}>
        {body}
      </section>
    </div>
  );
}
