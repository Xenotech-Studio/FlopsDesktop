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

const tokens = n => {
  if (!count(n)) return '未知';
  if (n < 1000) return String(n);
  let unit = n >= 1000000 ? 1000000 : 1000;
  let value = Number((n / unit).toFixed(1));
  if (unit === 1000 && value >= 1000) {
    unit = 1000000;
    value = Number((n / unit).toFixed(1));
  }
  return `${value} ${unit === 1000000 ? 'M' : 'K'}`;
};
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
  const boundaryValid = !!raw?.history_boundary && !entry?.invalidReason && basisValid && !invalidBasis.has(raw?.basis)
    && raw?.reason !== 'history_changed' && raw?.reason !== 'final_wire_unavailable' && !switched;
  let current = null;
  if (boundaryValid && raw?.basis === 'input_usage_plus_estimate'
      && count(raw?.last_input?.tokens) && count(raw?.estimated_added_tokens)) {
    current = raw.last_input.tokens + raw.estimated_added_tokens;
  } else if (boundaryValid && raw?.basis === 'wire_estimate' && count(raw?.current_tokens)) {
    // No reusable measured input (including projection changes after compaction): the server's
    // current_tokens is the full-wire estimate. last_input, when present, is diagnostic only.
    current = raw.current_tokens;
  }
  // Separate display-only data never changes the authoritative currentTokens.
  const partial = raw?.display_estimate;
  const partialValid = current === null && !switched && !entry?.invalidReason && !!raw?.history_boundary
    && (!validWindow(configured?.tokens) || configured.tokens === raw?.window?.tokens)
    && raw?.basis === 'unknown' && raw?.reason === 'final_wire_unavailable'
    && partial?.version === 1 && partial.kind === 'partial' && partial.source === 'text_tools_projection'
    && count(partial.tokens) && partial.omitted && Object.values(partial.omitted).some(n => count(n) && n > 0);
  const display = partialValid ? partial.tokens : current;
  const quality = partialValid ? 'partial' : current === null ? 'unknown'
    : raw.basis === 'input_usage_plus_estimate' && raw.estimated_added_tokens === 0 && raw.estimated === false ? 'measured' : 'estimated';
  const approximate = quality === 'estimated' || quality === 'partial';
  const valid = current !== null;
  const percent = display === null ? null : display / windowInfo.tokens * 100;
  const contextText = display === null ? '未知' : `${approximate ? '约 ' : ''}${tokens(display)} tokens${partialValid ? '（部分估算）' : quality === 'estimated' ? '（估算）' : '（实测）'}`;
  const windowText = `${tokens(windowInfo.tokens)} tokens${windowInfo.is_fallback ? '（估计）' : ''}`;
  const lines = [
    `上下文：${contextText}`,
    `模型窗口：${windowText}`,
    `占用率：${percent === null ? '未知' : `${approximate ? '约 ' : ''}${percentText(percent)}${partialValid ? '（仅已计入部分）' : ''}`}`,
  ];
  if (partialValid) {
    const labels = { image: '图片', audio: '音频', video: '视频', file: '文件', other: '其他非文本' };
    const omitted = Object.entries(partial.omitted).filter(([, n]) => count(n) && n > 0)
      .map(([kind, n]) => `${labels[kind] || labels.other} ${n} 项`).join('、');
    lines.push('已计入：文本、摘要、系统与工具结构', `未计入：${omitted}`,
      '实际总占用可能更高，不能据此判断剩余容量');
  }
  return { ringPercent: percent, displayTokens: display, quality, approximate, hoverDetail: lines.join('\n'), ariaLabel: lines.join('。'), currentTokens: current,
    windowTokens: windowInfo.tokens, switched: valid && switched };
}
