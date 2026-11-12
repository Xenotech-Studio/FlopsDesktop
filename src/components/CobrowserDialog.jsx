import React, { useEffect, useId, useRef, useState } from 'react';
import { useEscClaim } from '../lib/escClaimRegistry';

// Mounted with requestId as key. A late response to this card cannot settle the
// next dialog, including when multiple local/remote viewers answer at once.
export default function CobrowserDialog({ dialog, onAnswer, active = true, blocked = false }) {
  const [text, setText] = useState(dialog.defaultText ?? dialog.defaultPrompt ?? '');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const sending = useRef(false), card = useRef(null), input = useRef(null), answerRef = useRef(null);
  const label = useId(), description = useId();
  const alert = dialog.type === 'alert', prompt = dialog.type === 'prompt';
  useEscClaim(active);
  const answer = async accept => {
    if (sending.current) return;
    sending.current = true; setBusy(true); setError('');
    try {
      const result = await onAnswer(accept, prompt ? text : undefined, dialog.requestId);
      if (!result?.ok) throw Error('应答未送达，请重试或刷新状态');
    } catch (e) { sending.current = false; setBusy(false); setError(e.message); }
  };
  answerRef.current = answer;
  useEffect(() => {
    if (active) (input.current || card.current)?.focus({ preventScroll: true });
  }, [active]);
  useEffect(() => {
    if (!active || blocked) return undefined;
    const key = event => {
      if (event.key === 'Escape' && !event.repeat) {
        event.preventDefault(); event.stopPropagation(); void answerRef.current(alert);
      }
      if (event.key === 'Tab') {
        const items = [...card.current.querySelectorAll('input, button:not(:disabled)')];
        const first = items[0], last = items.at(-1);
        if (event.shiftKey && (document.activeElement === first || document.activeElement === card.current)) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [active, blocked, alert]);
  let origin = '网页对话框';
  try { const url = new URL(dialog.url); if (url.host) origin = `来自 ${url.origin} 的网页对话框`; else if (url.protocol === 'file:') origin = '本地文件的网页对话框'; } catch {}
  return <div className="cobrowser-jsdialog" data-dialog-request-id={dialog.requestId} role="alertdialog" aria-modal="true" aria-labelledby={label} aria-describedby={description}>
    <form className="cobrowser-jsdialog-card" ref={card} tabIndex={-1} onSubmit={event => { event.preventDefault(); void answer(true); }}>
      <div className="cobrowser-jsdialog-title" id={label}>{alert ? '页面提示' : prompt ? '页面请求输入' : '页面请求确认'}</div>
      <p className="cobrowser-jsdialog-msg" id={description}>{dialog.message || '（无内容）'}</p>
      {prompt && <input className="cobrowser-jsdialog-input" aria-label="输入内容" ref={input} value={text} disabled={busy} onChange={event => setText(event.target.value)} />}
      <div className="cobrowser-jsdialog-actions">
        {!alert && <button type="button" className="cobrowser-jsdialog-btn" disabled={busy} onClick={() => void answer(false)}>取消</button>}
        <button type="submit" className="cobrowser-jsdialog-btn cobrowser-jsdialog-btn--primary" disabled={busy}>确定</button>
      </div>
      {error && <p role="status">{error}</p>}
      <p className="cobrowser-jsdialog-hint">{origin}</p>
    </form>
  </div>;
}
