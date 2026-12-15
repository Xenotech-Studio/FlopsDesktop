import React, { useEffect, useRef, useState } from 'react';
import { backdropDismiss } from '../utils/backdropDismiss.js';
import { useEscClaim } from '../lib/escClaimRegistry.js';

export default function XResearchSettings({ config, coreApi, onChanged, onClose }) {
  const [draft, setDraft] = useState('');
  const [current, setCurrent] = useState(config || {});
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [result, setResult] = useState(null);
  const lock = useRef(false), alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEscClaim(true);
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229 || busy) return;
      e.preventDefault();
      onClose?.();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);
  async function run(operation) {
    if (lock.current || !alive.current) return;
    lock.current = true; setBusy(true); setError('');
    try { await operation(); } catch (e) { setError(e?.message || '操作失败，请重试'); }
    finally { lock.current = false; setBusy(false); }
  }
  async function accept(response) {
    if (response?.ok === false) throw new Error(response.message || '配置保存失败');
    if (!alive.current) return;
    const next = response?.specialist_configs?.x_research;
    if (next) setCurrent(next);
    await onChanged(response);
  }
  function save(enable) {
    return run(async () => {
      let stored = false;
      try {
        if (draft.trim()) {
          const response = await coreApi.setProviderKey({ provider: 'xai', api_key: draft.trim(), purpose: 'x_research' });
          if (response?.ok === false) throw new Error(response.message || '密钥保存失败');
          if (!alive.current) return;
          stored = true; setDraft(''); setCurrent(prev => ({ ...prev, configured: true }));
          await accept(response);
        }
        if (!alive.current) return;
        await accept(await coreApi.setSpecialistConfig({ purpose: 'x_research', enabled: enable }));
        if (alive.current) onClose();
      } catch (e) {
        throw new Error(`${stored ? 'Key 已保存，但研究配置未保存、未确认启用；请重试。' : ''}${e?.message || '保存失败'}`);
      }
    });
  }
  return <div className="allowlist-modal-backdrop" {...backdropDismiss(() => !busy && onClose())}>
    <div className="allowlist-modal" role="dialog" aria-modal="true" aria-label="Grok X研究配置" onClick={e=>e.stopPropagation()}>
      <h3 className="allowlist-modal-title">Grok / xAI · X研究</h3>
      <p>仅用于X信息检索专项subagent，不作为主对话模型</p>
      <p className="settings-section-desc">费用计入你的 xAI API 团队。检查仅验证鉴权，不发付费推理；不保证余额、推理或实际检索能力。</p>
      <p className="settings-section-desc">研究至正常完成，可随时停止；实际受供应商接口及账户额度约束，停止本地等待不保证上游停费。</p>
      <label>API Key（{current.configured ? '已保存，留空不修改' : '尚未配置'}）
        <input type="password" className="allowlist-modal-input" autoComplete="off" value={draft} disabled={busy} onChange={e=>{setDraft(e.target.value);setResult(null);}} />
      </label>
      {result && <p role="status">{result.message || '鉴权检查已返回，未验证推理能力。'}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="allowlist-modal-actions" style={{flexWrap:'wrap'}}>
        <button className="app-update-check-btn" disabled={busy || (!draft.trim()&&!current.configured)} onClick={()=>run(async()=>setResult(await coreApi.testProviderKey({provider:'xai', ...(draft.trim()?{api_key:draft.trim()}:{}), mode:'auth_only'})))}>检查密钥</button>
        <button className="app-update-check-btn" disabled={busy || (!draft.trim()&&!current.configured)} onClick={()=>save(!!current.enabled)}>{current.enabled?'保存（保持启用）':'仅保存'}</button>
        {!current.enabled && <button className="app-update-check-btn" disabled={busy || (!draft.trim()&&!current.configured)} onClick={()=>save(true)}>保存并启用X检索</button>}
        {current.enabled && <button className="app-update-check-btn" disabled={busy} onClick={()=>run(async()=>accept(await coreApi.setSpecialistConfig({purpose:'x_research',enabled:false})))}>停用X检索</button>}
        {current.configured && <button className="app-update-check-btn" disabled={busy} onClick={()=>run(async()=>{await accept(await coreApi.setProviderKey({provider:'xai',api_key:'',purpose:'x_research'}));setDraft('');})}>删除密钥并停用</button>}
        <button className="app-update-check-btn" disabled={busy} onClick={onClose}>关闭</button>
      </div>
    </div>
  </div>;
}
