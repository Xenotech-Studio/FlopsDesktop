import React, { useEffect, useRef, useState } from 'react';
import { useEscClaim } from '../lib/escClaimRegistry';

function minutes(seconds) {
  if (!seconds) return '';
  return seconds < 120 ? `${seconds} 秒` : `${Math.round(seconds / 60)} 分钟`;
}

/** Confirmation for window.flops.waitForTask (backend mode). Always per request: there is no
 *  "always allow". Authority stays in main, which re-checks tab, document, origin and the
 *  presenting conversation before asking the server for a single-wait claim code. */
export default function ExternalWaitCard({
  browser,
  conversationId,
  windowId,
  active,
  blocked,
  onBusy,
  targetConversationTitle = '',
  matchesMainConversation = true,
}) {
  const [requests, setRequests] = useState([]);
  const [working, setWorking] = useState(false);
  const live = useRef(null);
  const cardRef = useRef(null);
  live.current = { conversationId, windowId, active, requests };
  const req = requests.find(r => r.conversationId === conversationId && r.windowId === windowId && active);
  const act = (r, action, extra = {}) => browser.externalWaitAction({ id: r.id, conversationId: r.conversationId, action, ...extra });
  useEffect(() => {
    if (!browser?.onExternalWaits) return undefined;
    let alive = true;
    let received = false;
    const off = browser.onExternalWaits(value => {
      received = true;
      if (alive) { if (live.current) live.current.requests = value; setRequests(value); }
    });
    void browser.externalWaitAction({ action: 'list' }).then(value => {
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
  // Switching conversation or tab (or hiding the pane) withdraws the request: it was made
  // for the conversation that was presenting this tab, nothing else.
  useEffect(() => {
    for (const r of requests) if (r.conversationId === conversationId && (!active || r.windowId !== windowId)) void act(r, 'cancel');
  }, [requests, conversationId, windowId, active]);
  useEffect(() => { onBusy(!!req); return () => onBusy(false); }, [!!req, onBusy]);
  useEffect(() => { setWorking(false); cardRef.current?.focus(); }, [req?.id]);
  const checking = req?.notificationPolicy === 'checking';
  // A dev renderer may hot-reload before its main process supports this decision.
  const mainNeedsReload = Boolean(req?.notification && !req.notificationPolicy);
  const protectedAgent = req?.notificationPolicy?.startsWith('protected-agent:');
  const custom = protectedAgent || req?.notificationPolicy === 'plain' || req?.notificationPolicy === 'encrypted';
  const visible = !!req && !blocked;
  useEscClaim(visible);
  useEffect(() => {
    if (!visible) return undefined;
    const key = e => { if (e.key === 'Escape' && !working) { e.preventDefault(); void act(req, 'cancel', { reason: 'declined' }); } };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [visible, req, working]);
  if (!visible) return null;
  const approve = async () => {
    if (working || checking || mainNeedsReload) return;
    setWorking(true);
    try {
      if (!(await act(req, 'approve'))?.success) setWorking(false);
    } catch (_) { setWorking(false); }
  };
  const targetLabel = String(targetConversationTitle || '').trim();
  const targetConvLine = targetLabel
    ? (matchesMainConversation
        ? `对话「${targetLabel}」`
        : `对话「${targetLabel}」（与主窗口当前显示的对话不同）`)
    : '当前对话';
  return <div className="cobrowser-jsdialog" role="alertdialog" aria-modal="true" aria-label="让 Flops 等待网站任务">
    <div className="cobrowser-jsdialog-card cobrowser-external-wait-card" ref={cardRef} tabIndex={-1} style={{ maxHeight: '90%', overflowY: 'auto' }}>
      <div className="cobrowser-jsdialog-title">网页请求让 Flops 等待此任务完成后处理</div>
      <p className="cobrowser-jsdialog-msg" style={{ overflowWrap: 'anywhere' }}>{req.title}</p>
      {req.description && <p className="cobrowser-jsdialog-hint" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{req.description}</p>}
      <p className="cobrowser-jsdialog-hint" style={{ overflowWrap: 'anywhere' }} data-aux-target-diverged={targetLabel && !matchesMainConversation ? 'true' : undefined}>
        来源：{req.origin}<br />
        结果回到：{targetConvLine}
        {req.leaseSeconds ? <><br />站点需至少每 {minutes(req.leaseSeconds)} 续租一次</> : null}
        {req.maxDurationSeconds ? <><br />最长等待 {minutes(req.maxDurationSeconds)}</> : null}
      </p>
      <p className="cobrowser-jsdialog-hint">
        {req.mode === 'frontend'
          ? '同意后，此网页可回报进度和结果。关闭或离开此网页后，等待将在租约到期时结束。'
          : '同意后，网站后端会收到本次等待的短时认领凭据。关闭页面或 Desktop 后仍可回报。'}
        网站回报的内容会作为不可信信息交给 Flops。你可以随时撤销等待。
      </p>
      {req.notification ? (
        <div className="cobrowser-jsdialog-hint" style={{ overflowWrap: 'anywhere' }}>
          {checking && <p role="status">正在检查当前对话的回执能力…</p>}
          {mainNeedsReload && <p role="status">当前 Desktop 主进程尚未加载回执核验。请重新打开 Desktop 后再试。</p>}
          {req.notificationPolicy === 'plain' && <p>当前对话支持网站的自定义登记和完成回执。</p>}
          {req.notificationPolicy === 'encrypted' && <p>当前对话已加密，支持加密登记和完成文案。</p>}
          {protectedAgent && req.notification.agentText && <p>解锁后可查看 Agent 对网站资料的摘要。</p>}
          {protectedAgent && <p>当前对话绑定了加密 Agent。登记和完成文案将在回执卡内解锁显示。</p>}
          {req.notificationPolicy === 'protected-agent-unavailable' && <p>当前对话绑定了加密 Agent，暂无法安全封装网站文案。本次仅显示通用回执。</p>}
          {req.notificationPolicy === 'encrypted-unavailable' && <p>当前对话已加密，暂无法安全封装网站文案。本次仅显示通用回执。</p>}
          {req.notificationPolicy === 'unavailable' && <p>暂无法确认当前对话的保护状态。本次仅显示通用回执。</p>}
          {custom && <>
            <p>提交时将重新核验回执能力。</p>
            {Object.keys(req.notification).length > 0 && <p>登记回执预览</p>}
            {req.notification.title && <strong>{req.notification.title}</strong>}
            {req.notification.subtitle && <div>{req.notification.subtitle}</div>}
            {!protectedAgent && req.notification.agentText && <div>给 Agent：{req.notification.agentText}</div>}
            {req.notification.url && <div>站点链接：{req.notification.url}</div>}
          </>}
        </div>
      ) : <p className="cobrowser-jsdialog-hint">本网站只请求通用回执。</p>}
      <div className="cobrowser-jsdialog-actions">
        <button type="button" className="cobrowser-jsdialog-btn" disabled={working} onClick={() => void act(req, 'cancel', { reason: 'declined' })}>取消</button>
        <button type="button" className="cobrowser-jsdialog-btn cobrowser-jsdialog-btn--primary" disabled={working || checking || mainNeedsReload} onClick={() => void approve()}>{working ? '正在登记…' : custom ? '允许等待并写回执' : '允许等待'}</button>
      </div>
    </div>
  </div>;
}
