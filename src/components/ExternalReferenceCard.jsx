import React, { useEffect, useRef, useState } from 'react';
import { useEscClaim } from '../lib/escClaimRegistry';

/** Local desktop only: authority stays in main; the host owns the composer lifecycle. */
export default function ExternalReferenceCard({
  browser,
  conversationId,
  windowId,
  active,
  blocked,
  onInsert,
  onBusy,
  onOverlayVisible,
  targetConversationTitle = '',
  matchesMainConversation = true,
}) {
  const [requests, setRequests] = useState([]);
  const [remember, setRemember] = useState(false);
  const [working, setWorking] = useState(false);
  const live = useRef(null);
  const executing = useRef(new Set());
  const cardRef = useRef(null);
  live.current = { conversationId, windowId, active, onInsert, requests };
  const req = requests.find(r => r.conversationId === conversationId && r.windowId === windowId && active);
  const act = (r, action, extra = {}) => browser.externalReferenceAction({ id: r.id, conversationId: r.conversationId, action, ...extra });
  useEffect(() => {
    if (!browser?.onExternalReferences) return undefined;
    let alive = true;
    let received = false;
    const off = browser.onExternalReferences(value => {
      received = true;
      if (alive) {
        // Invalidate async completion immediately, before React commits the next render.
        if (live.current) live.current.requests = value;
        setRequests(value);
      }
    });
    void browser.externalReferenceAction({ action: 'list' }).then(value => {
      if (alive && !received && Array.isArray(value)) setRequests(value);
    }).catch(() => {});
    return () => {
      alive = false;
      off();
      const state = live.current;
      live.current = null;
      for (const r of state?.requests || []) if (r.conversationId === state.conversationId) void act(r, 'cancel');
    };
  }, [browser]);
  useEffect(() => {
    for (const r of requests) if (r.conversationId === conversationId && (!active || r.windowId !== windowId)) void act(r, 'cancel');
  }, [requests, conversationId, windowId, active]);
  useEffect(() => { onBusy(!!req); return () => onBusy(false); }, [!!req, onBusy]);
  useEffect(() => { setRemember(false); setWorking(false); cardRef.current?.focus(); }, [req?.id]);
  const visible = !!req && !req.granted && !blocked;
  useEffect(() => {
    if (typeof onOverlayVisible !== 'function') return undefined;
    onOverlayVisible(visible);
    return () => onOverlayVisible(false);
  }, [visible, onOverlayVisible]);
  useEffect(() => { if (visible) cardRef.current?.focus(); }, [visible]);
  useEscClaim(visible);
  useEffect(() => {
    if (!visible) return undefined;
    const key = e => { if (e.key === 'Escape' && !working) { e.preventDefault(); void act(req, 'cancel', { reason: 'declined' }); } };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [visible, req, working]);
  const confirm = async (automatic = false) => {
    if (!req || executing.current.has(req.id)) return;
    executing.current.add(req.id);
    setWorking(true);
    const isCurrent = () => {
      const s = live.current;
      return !!s?.active && s.conversationId === req.conversationId && s.windowId === req.windowId && s.requests.some(r => r.id === req.id);
    };
    try {
      const claimed = await act(req, 'claim', { remember: !automatic && remember, automatic });
      if (!claimed.success) {
        if (claimed.reason !== 'authorization_required') await act(req, 'cancel');
        return;
      }
      const result = isCurrent() && typeof live.current?.onInsert === 'function'
        ? await live.current.onInsert(claimed.ref, isCurrent, req)
        : { success: false, reason: 'cancelled' };
      await act(req, 'complete', result);
    } catch (_) { await act(req, 'complete', { success: false, reason: 'unavailable' }); }
    finally { executing.current.delete(req.id); setWorking(false); }
  };
  useEffect(() => {
    if (req?.granted && !blocked) void confirm(true);
  }, [req, blocked]);
  if (!visible) return null;
  const targetLabel = String(targetConversationTitle || '').trim();
  const titleText = targetLabel
    ? `网页请求插入引用到对话「${targetLabel}」的输入框`
    : '网页请求插入引用到当前输入框';
  return <div className="cobrowser-jsdialog" role="alertdialog" aria-modal="true" aria-label="插入外部引用">
    <div className="cobrowser-jsdialog-card cobrowser-external-reference-card" ref={cardRef} tabIndex={-1} style={{ maxHeight: '90%', overflowY: 'auto' }}>
      <div className="cobrowser-jsdialog-title">{titleText}</div>
      {targetLabel && !matchesMainConversation ? (
        <p className="cobrowser-jsdialog-hint" data-aux-target-diverged="true">
          目标对话：「{targetLabel}」（与主窗口当前显示的对话不同，不会写入主窗其他对话）
        </p>
      ) : null}
      <p className="cobrowser-jsdialog-msg">{req.title}</p>
      <p className="cobrowser-jsdialog-hint" style={{ overflowWrap: 'anywhere' }}>来源：{req.origin}<br />目标：{req.uri}<br />类型：{req.kind}</p>
      <p className="cobrowser-jsdialog-hint">外部网站声明，未经服务端验证。{req.hasSnapshot ? '包含网页提供的快照。' : '仅资源链接。'}仅插入草稿，不发送消息或读取网页。</p>
      {req.hasSnapshot && <details><summary>查看网页提供的快照</summary><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 180, overflowY: 'auto' }}>{req.snapshotText}</pre></details>}
      {!req.granted && <label><input type="checkbox" checked={remember} disabled={working} onChange={e => setRemember(e.target.checked)} />总是允许此来源的当前操作（打开本地路径、插入引用；不含未来新增）</label>}
      <div className="cobrowser-jsdialog-actions">
        <button type="button" className="cobrowser-jsdialog-btn" disabled={working} onClick={() => void act(req, 'cancel', { reason: 'declined' })}>取消</button>
        <button type="button" className="cobrowser-jsdialog-btn cobrowser-jsdialog-btn--primary" disabled={working} onClick={() => void confirm()}>{working ? '正在插入…' : '插入引用'}</button>
      </div>
    </div>
  </div>;
}
