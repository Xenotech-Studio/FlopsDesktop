import React, { useEffect, useRef, useState } from 'react';
import ConfirmDialog from './ConfirmDialog.jsx';

const label = value => typeof value === 'boolean' ? (value ? '开启' : '关闭') : '不可用';
export default function NetworkSettings() {
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartError, setRestartError] = useState('');
  const restartInFlight = useRef(false);
  async function refresh() {
    try {
      if (!window.flopsCore?.networkGet) throw new Error('请重新启动桌面程序以加载网络增强支持');
      setState(await window.flopsCore.networkGet()); setError('');
    } catch (err) { setError(err.message); }
  }
  useEffect(() => { void refresh(); }, []);
  async function save(value) {
    setBusy(true);
    try {
      setState(await window.flopsCore.networkSet(value)); setError('');
      setRestartError(''); setConfirmRestart(true);
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  async function restart() {
    if (restartInFlight.current) return;
    restartInFlight.current = true; setRestarting(true); setRestartError('');
    try {
      if (!window.flopsCore?.networkRestart) throw new Error('当前桌面进程尚未加载重启支持，请手动重启桌面程序一次。');
      const result = await window.flopsCore.networkRestart();
      if (!result?.ok) throw new Error(result?.error || '重启失败，请稍后重试。');
    } catch (err) {
      setRestartError(err.message); setRestarting(false); restartInFlight.current = false;
    }
  }
  const pending = state && (state.saved !== state.gui_effective || state.saved !== state.core_effective);
  return (
    <section className="settings-card">
      <div className="settings-card-head">
        <h2 className="settings-card-title">网络增强</h2>
        <span className="settings-scope-badge settings-scope-badge--desktop">仅桌面</span>
      </div>
      <p className="settings-card-desc">
        开启后，业务连接绕过系统代理。Core 连不上 Flops 主站时会尝试 HTTPS 中继。浏览器内网页仍使用自己的代理设置。保存后重启桌面程序和 Core 生效。
      </p>
      <div className="settings-pref-row settings-pref-row--single">
        <label className="settings-toggle-row">
          <input
            type="checkbox"
            checked={state?.saved === true}
            disabled={busy || confirmRestart || !state || !!state.error}
            onChange={(event) => void save(event.target.checked)}
          />
          <span>开启网络增强</span>
        </label>
        <div className="settings-pref-row-control">
          <button
            type="button"
            className="app-update-check-btn"
            disabled={busy || restarting}
            onClick={() => void refresh()}
          >
            刷新状态
          </button>
        </div>
      </div>
      <p className="settings-card-footnote">
        已保存：{label(state?.saved)} · GUI：{label(state?.gui_effective)} · Core：{label(state?.core_effective)}
        {pending ? ' · 有设置等待重启生效' : ''}
      </p>
      {(error || state?.error) && <p role="alert" className="settings-error">{error || state.error}</p>}
      <ConfirmDialog
        isOpen={confirmRestart}
        title="网络增强"
        message={restartError || (restarting ? '正在等待 Core 安全退出，请稍候…' : '需要重启才能生效，是否立即重启？重启会中断当前聊天、传输和子任务。')}
        confirmText={restarting ? '正在重启…' : '立即重启'}
        cancelText="稍后"
        onConfirm={() => void restart()}
        onCancel={() => { if (!restartInFlight.current) setConfirmRestart(false); }}
      />
    </section>
  );
}
