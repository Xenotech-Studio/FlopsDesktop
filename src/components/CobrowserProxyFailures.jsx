import React, { useEffect, useRef, useState } from 'react';

export function summarizeFailureCounts(rows) {
  let confirmed = 0;
  let aborted = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const total = Math.max(0, Number(row?.count) || 0);
    if (row?.counts && (row.counts.confirmed != null || row.counts.aborted != null)) {
      const rowConfirmed = Math.max(0, Number(row.counts.confirmed) || 0);
      const rowAborted = Math.max(0, Number(row.counts.aborted) || 0);
      if (rowConfirmed + rowAborted > 0) {
        confirmed += rowConfirmed;
        aborted += rowAborted;
        continue;
      }
    }
    confirmed += total;
  }
  return { confirmed, aborted, total: confirmed + aborted };
}

export function failureEntryLabel(rows) {
  const { confirmed, aborted } = summarizeFailureCounts(rows);
  if (confirmed > 0 && aborted > 0) return `${confirmed} 个加载失败，${aborted} 个已中止`;
  if (confirmed === 0 && aborted > 0) return `${aborted} 个资源已中止（待确认）`;
  return `${confirmed} 个资源加载失败`;
}

export default function CobrowserProxyFailures({ proxy, bridge, dismiss }) {
  // Snapshot selection on opening; live errors must not reselect unchecked rows.
  const rows = proxy.failures || [];
  const isEphemeral = proxy.ephemeral === true;
  const applyFailed = Boolean(proxy.applyError);
  const ephemeralFailClosed = isEphemeral && proxy.failClosed === true;
  const effectiveAuto = proxy.effectiveAuto || { kind: 'online_none', readonly: false, sources: [] };
  const canEditActive = applyFailed
    ? false
    : isEphemeral
      ? !ephemeralFailClosed
      : (effectiveAuto.kind === 'online_active' && !effectiveAuto.readonly);
  const isReadonly = !isEphemeral && effectiveAuto.kind === 'online_active' && !!effectiveAuto.readonly;
  const baseUnavailableReason = isEphemeral && !ephemeralFailClosed
    ? ''
    : isReadonly
      ? '当前激活的是只读共享方案，不能修改原方案规则。如需自定义，请到代理设置切换到自己的方案。'
      : effectiveAuto.kind === 'online_revoked'
        ? '当前激活的共享方案已撤销或删除，已停用旧缓存且未切直连。请先到代理设置恢复。'
        : effectiveAuto.kind === 'online_approval_required'
          ? '当前激活的共享方案代理地址已变更，请先到代理设置确认。'
          : effectiveAuto.kind === 'online_offline'
            ? '当前未登录或连接中断，请先到代理设置检查状态。'
            : !canEditActive
              ? '当前尚未激活可编辑的代理方案，请先到代理设置激活或新建方案。'
              : '';
  const applyFailureReason = applyFailed
    ? (proxy.applyError === 'proxy_apply_timeout_request_blocked'
        ? '代理配置下发超时（旧原生配置尚未结束），已阻断该会话流量以防错路由；请等待恢复，或新建无痕会话 / 重启应用。'
        : proxy.blockedByRequestGate
          ? '代理配置下发失败，已通过请求拦截阻断未安全生效的流量；请到代理设置重试或恢复。'
          : '代理配置下发失败，已进入阻断保护状态；请到代理设置重试或恢复。')
    : '';
  const unavailableReason = applyFailureReason && baseUnavailableReason && effectiveAuto.kind !== 'online_active'
    ? `${baseUnavailableReason} ${applyFailureReason}`
    : (applyFailureReason || baseUnavailableReason);
  const defaultAction = canEditActive
    ? (effectiveAuto.sources?.[0]?.id || 'direct')
    : 'direct';

  const [selected, setSelected] = useState(() => rows.map(row => row.domain));
  const [action, setAction] = useState(defaultAction);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const validActions = new Set(['direct', ...(effectiveAuto.sources || []).map(src => src.id)]);
  const actionAvailable = validActions.has(action);

  async function add() {
    if (!canEditActive) return;
    if (!actionAvailable) {
      setError('原所选代理来源已失效，未自动切换其他策略；请重新选择目标策略后再应用。');
      return;
    }
    setBusy(true); setError('');
    try {
      const result = await bridge.addProxyConditions({ domains: selected, action, source: 'failures', tabId: proxy.failureTabId });
      if (!mounted.current) return;
      if (!result?.ok) {
        setError(
          result?.reason === 'limit' ? '规则已达上限，请先整理现有规则。' :
          result?.reason === 'readonly' ? '当前为只读共享方案，不能修改原方案规则。' :
          result?.reason === 'revoked' || result?.reason === 'deleted' || result?.reason === 'online_revoked' ? '当前共享方案已失效，请先打开设置恢复。' :
          result?.reason === 'approval_required' || result?.reason === 'online_approval_required' ? '共享方案代理地址已变更，请先打开设置确认。' :
          result?.reason === 'no_active_preference' ? '尚未激活代理方案，请先在设置中激活方案。' :
          result?.reason === 'invalid_source' ? '所选代理来源已移除或失效，请重新选择目标策略。' :
          result?.reason === 'lease_expired' ? '当前无痕标签状态已变更，规则未应用，请重试。' :
          result?.reason === 'proxy_apply_failed_rolled_back' ? '代理配置下发失败，已回滚到原规则，请重试。' :
          result?.reason === 'proxy_apply_failed_request_blocked'
            ? '代理配置下发与回滚失败，已通过请求拦截阻断未安全生效的流量；请先打开代理设置恢复后重试。' :
          result?.reason === 'proxy_apply_timeout_request_blocked'
            ? '代理配置下发超时，已通过请求拦截阻断未安全生效的流量；请先打开代理设置检查并重试。' :
          result?.reason === 'proxy_apply_failed_fail_closed'
            ? '代理配置下发与回滚失败，已进入阻断保护状态；请先打开代理设置恢复后重试。' :
          '未能应用规则，请重试。'
        );
      }
    } catch { if (mounted.current) setError('未能应用规则，请重试。'); }
    finally { if (mounted.current) setBusy(false); }
  }

  return <div className="cbchrome-menu cbchrome-proxy-failures" role="dialog" aria-label="处理加载失败">
    <h3>处理加载失败</h3>
    <p>这里按实际观测状态列出网络错误、HTTP 错误响应与已中止请求，不自动判断原因；请勾选需要处理的域名。</p>
    {unavailableReason && <p role="alert">{unavailableReason}</p>}
    <div className="cbchrome-failure-list">
      {rows.map(row => <label key={row.domain}>
        <input type="checkbox" checked={selected.includes(row.domain)} disabled={busy || !canEditActive} onChange={e => setSelected(ids => e.target.checked ? [...ids, row.domain] : ids.filter(id => id !== row.domain))} />
        <span className="cbchrome-failure-main">
          <span className="cbchrome-failure-pattern" title={row.pattern}>{row.pattern}</span>
          {row.summary && <small className="cbchrome-failure-detail" title={row.summary}>{row.summary}</small>}
        </span>
        <small>{row.count} 次</small>
      </label>)}
      {!rows.length && <p>暂无待处理的加载失败。</p>}
    </div>
    {canEditActive && (
      <label className="cbchrome-failure-action">对所选域名使用
        <select aria-label="对所选域名使用" value={actionAvailable ? action : ''} disabled={busy} onChange={e => { setAction(e.target.value); setError(''); }}>
          {!actionAvailable && (
            <option value="" disabled>原所选代理来源已失效，请重新选择…</option>
          )}
          {(effectiveAuto.sources || []).map(src => (
            <option key={src.id} value={src.id}>代理（{src.name}）</option>
          ))}
          <option value="direct">直连</option>
        </select>
      </label>
    )}
    {canEditActive && !actionAvailable && (
      <p role="alert">原所选代理来源已移除或失效，未自动切换其他策略；请重新选择目标策略后再应用。</p>
    )}
    <p>{isEphemeral
      ? '仅对本次无痕会话临时生效，不上传服务器、不写入普通配置；关闭最后一个无痕标签后清空。'
      : '应用后会更新或添加当前方案的域名规则，并保持当前运行模式不变；当前本机页面会自动刷新，表单提交页除外。'}</p>
    {error && <p role="alert">{error}</p>}
    <div className="cbchrome-failure-actions">
      <button disabled={busy} onClick={dismiss}>取消</button>
      {!canEditActive ? (
        <button className="is-primary" disabled={busy} onClick={() => bridge?.openTab ? void bridge.openTab({ kind: 'settings', subpage: 'proxy' }) : bridge?.setMode?.('settings', 'proxy')}>打开设置…</button>
      ) : (
        <button className="is-primary" disabled={busy || !selected.length || !actionAvailable} onClick={add}>{busy ? '应用中…' : '应用'}</button>
      )}
    </div>
  </div>;
}
