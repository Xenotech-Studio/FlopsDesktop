import { modelContextWindow } from './modelContextWindow.mjs';

const count = n => Number.isSafeInteger(n) && n >= 0;
const validWindow = n => count(n) && n > 0;
const timestamp = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const invalidBasis = new Set(['unknown', 'final_wire_unavailable']);
const revisionOf = raw => raw?.history_boundary?.history_revision;

/** One store per authenticated panel instance; full conversation IDs are never shortened. */
export function createContextUsageStore() {
  const entries = new Map();
  const read = cid => entries.get(cid) || null;
  function invalidate(cid, reason, revision) {
    if (!cid) return false;
    const old = read(cid);
    entries.set(cid, { ...old, invalidReason: reason, requiredRevision: revision ?? old?.requiredRevision });
    return true;
  }
  function accept(cid, raw, { transport = 'get', conversation, runId } = {}) {
    if (!cid) return false;
    if (raw == null) return invalidate(cid, 'unknown');
    if (raw.version !== 1 || raw.conversation_id !== cid || !timestamp(raw.as_of)) return false;
    if (runId && raw.run_id && runId !== raw.run_id) return false;
    const old = read(cid);
    if (old?.raw && raw.as_of < old.raw.as_of) return false;
    let invalidReason = null;
    if (old?.invalidReason === 'history_changed' && old.raw && raw.as_of === old.raw.as_of
        && JSON.stringify(raw.history_boundary) === JSON.stringify(old.raw.history_boundary)) invalidReason = 'history_changed';
    // Remember an authoritative GET boundary too, so a later stale SSE cannot revive it.
    const observedRevision = conversation?.history_revision;
    const requiredRevision = observedRevision == null ? old?.requiredRevision
      : typeof observedRevision === 'number' && typeof old?.requiredRevision === 'number'
        ? Math.max(observedRevision, old.requiredRevision) : observedRevision;
    if (requiredRevision != null && (revisionOf(raw) == null || (typeof requiredRevision === 'number' && typeof revisionOf(raw) === 'number'
        ? revisionOf(raw) < requiredRevision : revisionOf(raw) !== requiredRevision))) invalidReason = 'history_changed';
    if (conversation?.history_revision != null && revisionOf(raw) != null
        && conversation.history_revision !== revisionOf(raw)) invalidReason = 'history_changed';
    if (conversation && Object.hasOwn(conversation, 'active_context_summary_id') && raw.history_boundary
        && Object.hasOwn(raw.history_boundary, 'summary_id')
        && (conversation.active_context_summary_id || null) !== (raw.history_boundary.summary_id || null)) invalidReason = 'history_changed';
    if (transport === 'get' && raw.streaming && conversation && Object.hasOwn(conversation, 'active_chat_v2_run_id')
        && (!conversation.active_chat_v2_run_id || conversation.active_chat_v2_run_id !== raw.run_id)) invalidReason = 'stream_ended';
    if (raw.streaming && old?.closedRun === raw.run_id
        && (transport === 'get' || raw.as_of <= (old.closedAt ?? 0))) invalidReason = 'stream_ended';
    entries.set(cid, { raw, invalidReason, requiredRevision,
      closedRun: old?.closedRun, closedAt: old?.closedAt });
    return true;
  }
  function event(ev) {
    if (!ev?.conversation_id || ev.context_usage?.conversation_id !== ev.conversation_id) return false;
    return accept(ev.conversation_id, ev.context_usage, { transport: 'sse', runId: ev.run_id });
  }
  function history(cid, ev) {
    const revision = ev?.history_revision;
    if (revision != null && read(cid)?.raw && revision === revisionOf(read(cid).raw)) return false;
    return invalidate(cid, 'history_changed', revision);
  }
  function finish(cid, runId) {
    const old = read(cid);
    if (!old?.raw?.streaming || (runId && old.raw.run_id !== runId)) return false;
    entries.set(cid, { ...old, invalidReason: 'stream_ended', closedRun: old.raw.run_id, closedAt: old.raw.as_of });
    return true;
  }
  return { read, accept, event, history, finish };
}

const tokens = n => count(n) ? n.toLocaleString('en-US') : '未知';
const percentText = p => `${Number(p.toFixed(1))}%`;

/** Derive a display only: raw usage/provenance and run history remain untouched when picking models. */
export function contextUsageMeter(entry, selectedModel, config) {
  const raw = entry?.raw;
  const switched = Boolean(raw?.model_id && selectedModel && selectedModel !== raw.model_id);
  const target = selectedModel || raw?.model_id;
  const configured = config?.model_context_window_info?.[target];
  let windowInfo;
  if (validWindow(configured?.tokens)) windowInfo = configured;
  else if (!switched && validWindow(raw?.window?.tokens)) windowInfo = raw.window;
  else {
    const fallback = modelContextWindow(config, target);
    windowInfo = { tokens: fallback.tokens, is_fallback: fallback.fallback };
  }
  const basisValid = raw?.basis === 'input_usage_plus_estimate' || raw?.basis === 'wire_estimate';
  const valid = !!raw?.history_boundary && !entry?.invalidReason && basisValid && !invalidBasis.has(raw?.basis)
    && raw?.reason !== 'history_changed' && raw?.reason !== 'final_wire_unavailable' && count(raw?.current_tokens);
  const current = valid ? raw.current_tokens : null;
  const percent = current === null ? null : current / windowInfo.tokens * 100;
  const lines = [percent === null ? `当前未知 / ${tokens(windowInfo.tokens)} tok`
    : `当前约 ${tokens(current)}/${tokens(windowInfo.tokens)} tok · ${percentText(percent)}`];
  if (count(raw?.last_input?.tokens)) {
    lines.push(`上次输入（实测）：${tokens(raw.last_input.tokens)} tok · ${raw.last_input.model_id || '模型未记录'}`);
  } else lines.push('上次输入（实测）：未知');
  lines.push(`后续新增（估算）：${valid ? tokens(raw.estimated_added_tokens) : '未知'} tok`);
  lines.push(`模型窗口：${tokens(windowInfo.tokens)} tok${windowInfo.is_fallback ? '（估计）' : ''}`);
  if (valid && switched) lines.push('切换模型后的预估，尚无该模型实测');
  if (valid && raw.basis === 'wire_estimate') lines.push('完整请求投影估算（未叠加上次输入）');
  if (!valid) lines.push(entry?.invalidReason === 'history_changed' || raw?.reason === 'history_changed'
    ? '历史已变化，等待新的上下文用量' : entry?.invalidReason === 'stream_ended'
      ? '流已结束，等待已保存的上下文用量' : '上下文用量未知');
  return { ringPercent: percent, hoverDetail: lines.join('\n'), ariaLabel: lines.join('。'), currentTokens: current,
    windowTokens: windowInfo.tokens, switched: valid && switched };
}
