import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ConfirmDialog from './ConfirmDialog.jsx';
import { useEscClaim } from '../lib/escClaimRegistry.js';
import './OAuthProviderModal.css';

const names = { siwc: 'ChatGPT App Connect', codex: 'Codex 订阅' };
const errors = {
  oauth_callback_port_in_use: '本机 1455 端口被占用。不会停止其它程序；可关闭占用程序后重试，或使用手动回调。',
  oauth_operation_in_progress: '已有授权正在进行，请先完成或取消。',
  oauth_start_failed_or_contract_changed: '未能取得可安全接收的授权地址，请稍后重试；若持续失败，请检查服务器回调契约。',
  oauth_completion_unconfirmed_restart_required: '未能确认授权成功。为避免重复使用授权码，请重新前往授权。',
  oauth_attempt_expired: '本次授权已过期，请重新前往授权。',
};

export default function OAuthProviderModal({ provider, coreApi, onClose, onChanged }) {
  const [phase, setPhase] = useState('loading'), [info, setInfo] = useState(null);
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [authUrl, setAuthUrl] = useState(''), [manual, setManual] = useState(false);
  const [callback, setCallback] = useState(''), [confirm, setConfirm] = useState(false);
  const panel = useRef(null);
  const actor = useRef(null), latest = useRef({ onChanged, onClose });
  latest.current = { onChanged, onClose };
  useEscClaim(true);
  const request = (action, payload) => {
    if (!coreApi?.oauth) return Promise.reject(new Error('core_not_loaded'));
    return coreApi.oauth(action, { provider, ...payload });
  };
  const changed = async a => {
    try { await latest.current.onChanged?.(); }
    catch { if (a.alive) setNotice('连接状态已更新，但模型目录暂未刷新；可稍后刷新，无需重新登录。'); }
  };
  useEffect(() => {
    const a = { alive: true, busy: false, id: null, timer: null };
    actor.current = a;
    const focused = document.activeElement;
    panel.current?.focus();
    request('manage', { operation: 'status' }).then(res => {
      if (a.alive) { setInfo(res); setPhase(res.connected && !res.needs_reauth ? 'connected' : 'initial'); }
    }).catch(() => {
      if (a.alive) { setPhase('load-error'); setError('无法读取连接状态。新增 Core/IPC 尚未加载时，需要先重启产品 Core 和桌面进程；请勿重复授权。'); }
    });
    return () => {
      a.alive = false;
      clearTimeout(a.timer);
      if (a.id) void request('cancel', { attempt_id: a.id }).catch(() => {});
      focused?.isConnected && focused.focus?.();
    };
  }, [provider, coreApi]);
  const update = async (a, res) => {
    if (!a.alive) return;
    setPhase(res.state);
    if (res.error) setError(errors[res.error] || '授权操作未完成，请重新尝试。');
    if (res.manual_available) setManual(true);
    if (res.state === 'ready') {
      a.id = null; setAuthUrl(''); setCallback('');
      await changed(a);
      if (!res.directory_ready && a.alive) setNotice('已连接，模型目录暂不可用；可稍后刷新目录，无需重新登录。');
      if (a.alive && res.directory_ready) latest.current.onClose();
    } else if (['waiting', 'verifying', 'starting'].includes(res.state)) {
      a.timer = setTimeout(async () => {
        try { await update(a, await request('status', { attempt_id: a.id })); }
        catch { if (a.alive) { setPhase('error'); setError('无法读取授权进度，请关闭后检查连接状态。'); } }
      }, 1200);
    }
  };
  const start = async (manualMode = false) => {
    const a = actor.current;
    if (!a?.alive || a.busy) return;
    a.busy = true; clearTimeout(a.timer); setPhase('starting'); setError(''); setNotice(''); setCallback(''); setAuthUrl('');
    try {
      if (a.id) await request('cancel', { attempt_id: a.id });
      const res = await request('start', { open_browser: true, manual: manualMode });
      a.id = res.attempt_id;
      if (!a.alive) { if (a.id) await request('cancel', { attempt_id: a.id }); return; }
      setManual(manualMode || res.manual_available === true);
      setAuthUrl(res.authorization_url || '');
      if (res.authorization_url && !res.browser_opened) setNotice('默认浏览器未能打开，请点击“打开授权页”。');
      await update(a, res);
    } catch { if (a.alive) { setPhase('error'); setError('无法启动授权：请检查 Core 是否已更新，或是否已有其它授权正在进行。'); } }
    finally { a.busy = false; }
  };
  const submit = async e => {
    e.preventDefault(); const a = actor.current;
    if (!a?.alive || a.busy || !a.id) return;
    a.busy = true; const value = callback; setCallback('');
    try { clearTimeout(a.timer); await update(a, await request('complete', { attempt_id: a.id, callback_url: value })); }
    catch { if (a.alive) setError('回调不属于本次授权、已过期或已使用。请检查完整回调地址，勿重复提交授权码。'); }
    finally { a.busy = false; }
  };
  const manage = async operation => {
    const a = actor.current; if (!a?.alive || a.busy) return;
    a.busy = true; setError(''); setPhase('managing');
    try {
      const res = await request('manage', { operation });
      if (!a.alive) return;
      setInfo(res); setPhase(operation === 'disconnect' || !res.connected || res.needs_reauth ? 'initial' : 'connected');
      if (operation === 'refresh-models' && res.directory_ready === false) setNotice('连接已保留，但模型目录暂不可用；请稍后刷新目录，无需重新登录。');
      await changed(a);
    } catch { if (a.alive) { setPhase('connected'); setError(operation === 'disconnect' ? '未能确认断开，请关闭后重新读取状态。' : '模型目录刷新失败，连接和原目录已保留，无需重新登录。'); } }
    finally { a.busy = false; }
  };
  const connected = ['connected', 'ready', 'managing'].includes(phase);
  const waiting = ['starting', 'waiting', 'verifying'].includes(phase);
  const close = () => latest.current.onClose();
  useEffect(() => {
    if (confirm) return undefined;
    const onDocKeyDown = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      latest.current.onClose();
    };
    document.addEventListener('keydown', onDocKeyDown);
    return () => document.removeEventListener('keydown', onDocKeyDown);
  }, [confirm]);
  return createPortal(<div className="oauth-provider-backdrop" onKeyDown={e => {
    if (confirm) return;
    if (e.key === 'Escape') {
      if (e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      close();
    }
    if (e.key === 'Tab') {
      const nodes = [...panel.current.querySelectorAll('button:not(:disabled), input:not(:disabled)')];
      const first = nodes[0], last = nodes.at(-1);
      if (e.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
    }
  }}>
    <section ref={panel} tabIndex={-1} className="oauth-provider-modal" role="dialog" aria-modal="true" aria-label={names[provider]}>
      <button className="oauth-provider-close" aria-label="取消授权并关闭" onClick={close}>×</button>
      <h3>{connected ? '已连接' : names[provider]}{connected ? <span aria-label="已连接">✓</span> : null}</h3>
      <p className="oauth-provider-note">{provider === 'siwc' ? '官方 App Connect / SIWC；授权由服务器保存。' : '使用 ChatGPT 账号授权。第三方接入 Codex 后端的兼容性、额度政策与条款可能变化。'}</p>
      {connected ? <>
        <p>{info?.display_name || (info?.email ? info.email.replace(/^[^@]+@/, '***@') : names[provider])}{info?.plan ? ` · ${info.plan}` : ''}</p>
        <div className="oauth-provider-actions">
          <button disabled={phase === 'managing'} onClick={() => manage('refresh-models')}>刷新模型列表</button>
          <button disabled={phase === 'managing'} onClick={() => { setPhase('initial'); setError(''); }}>重新授权</button>
          <button disabled={phase === 'managing'} onClick={() => setConfirm(true)}>断开连接</button>
        </div>
      </> : <>
        {!waiting && phase !== 'load-error' ? <button className="primary-btn" onClick={() => start()}>前往授权</button> : null}
        {waiting ? <p role="status">{phase === 'verifying' ? '正在核验授权…' : phase === 'starting' ? '正在准备本机回调…' : '等待浏览器授权，本机将自动接收回调。'}</p> : null}
        {authUrl ? <button className="oauth-provider-link" onClick={() => coreApi.openExternal(authUrl).catch(() => setError('浏览器打开失败，请检查系统默认浏览器。'))}>打开授权页</button> : null}
        {phase === 'waiting' && !manual ? <button className="oauth-provider-link" onClick={() => setManual(true)}>使用远程浏览器？手动粘贴回调</button> : null}
        {manual && !waiting ? <button className="oauth-provider-link" onClick={() => start(true)}>改用手动回调授权</button> : null}
        {manual && phase === 'waiting' ? <form onSubmit={submit}>
          <label>完整回调地址<input type="password" autoComplete="off" value={callback} onChange={e => setCallback(e.target.value)} /></label>
          <button disabled={!callback.trim()}>核验回调</button>
        </form> : null}
      </>}
      {error ? <p role="alert">{error}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
    </section>
    <ConfirmDialog isOpen={confirm} title={`断开 ${names[provider]}？`} message="仅断开当前 Flops 账号保存的此连接，不会取消订阅或退出其它应用。"
      onCancel={() => setConfirm(false)} onConfirm={() => { setConfirm(false); void manage('disconnect'); }} />
  </div>, document.body);
}
