import React, { useEffect, useState } from 'react';

const label = value => typeof value === 'boolean' ? (value ? '强制直连' : '原有行为') : '不可用';
export default function NetworkSettings() {
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function refresh() {
    try {
      if (!window.flopsCore?.networkGet) throw new Error('请重新启动桌面程序以加载网络设置支持');
      setState(await window.flopsCore.networkGet()); setError('');
    } catch (err) { setError(err.message); }
  }
  useEffect(() => { void refresh(); }, []);
  async function save(value) {
    setBusy(true);
    try { setState(await window.flopsCore.networkSet(value)); setError(''); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  const pending = state && (state.saved !== state.gui_effective || state.saved !== state.core_effective);
  return <section className="settings-card">
    <h2 className="settings-card-title">网络</h2>
    <p className="settings-card-desc">业务连接忽略系统代理与代理环境变量。浏览器内网页仍使用自己的代理设置。保存不会中断聊天或传输，重启桌面程序和 Core 后完全生效。</p>
    <label className="settings-checkbox-label">
      <input type="checkbox" checked={state?.saved === true} disabled={busy || !state || !!state.error}
        onChange={event => void save(event.target.checked)} />Flops 业务强制直连
    </label>
    <p className="settings-card-desc">已保存：{label(state?.saved)}；GUI：{label(state?.gui_effective)}；Core：{label(state?.core_effective)}{pending ? '。有设置等待重启生效。' : ''}</p>
    {(error || state?.error) && <p role="alert">{error || state.error}</p>}
    <button className="app-update-check-btn" disabled={busy} onClick={() => void refresh()}>刷新状态</button>
  </section>;
}
