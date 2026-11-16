const fragmentKeys = new WeakMap();
let fragmentSequence = 0;
const fragmentScope = `${Date.now()}:${Math.random()}`;

export function historyCallIdentity(message) {
  const meta = message.metadata?.llm;
  const step = meta?.step;
  const hasStep = message.run_id != null && Number.isInteger(step) && step > 0;
  const confirmed = hasStep && typeof meta?.request_id === 'string' && !!meta.request_id && typeof meta?.run_id === 'string';
  if (!confirmed && message._msg_id == null && !fragmentKeys.has(message)) {
    fragmentKeys.set(message, `snapshot:${fragmentScope}:${++fragmentSequence}`);
  }
  return {
    id: confirmed ? JSON.stringify([meta.run_id, meta.request_id]) : hasStep ? JSON.stringify([String(message.run_id), step]) : message._msg_id != null ? `fragment:${message._msg_id}` : fragmentKeys.get(message),
    step: hasStep ? step : null,
    attempt: meta?.attempt ?? null,
    confirmed,
  };
}

export function callBlocks(message) {
  return message?.callSourceBlocks || (message?.blocks || []).flatMap(b => b.callSourceBlocks || [b]);
}

export function selectedCallDetails(message) {
  const blocks = callBlocks(message);
  const id = message._llmCallId;
  const index = message._llmIndex;
  const selected = id != null
    ? blocks.filter(b => b.llm_call?.id === id)
    : index != null ? blocks.filter(b => b.llm_index === index) : blocks;
  const indices = [...new Set(selected.map(b => b.llm_index).filter(i => Number.isInteger(i) && i >= 0))];
  const seconds = selected.filter(b => b.type === 'thinking').map(b => b.seconds ?? (b.endedAt && b.startedAt ? (b.endedAt - b.startedAt) / 1000 : null));
  const liveCalls = new Map();
  for (const block of selected) if (block.llm_call?.id && block.llm_meta) liveCalls.set(block.llm_call.id, block.llm_meta);
  return {
    blocks: selected,
    text: selected.filter(b => b.type === 'text').map(b => b.content || '').join('\n\n'),
    reasoning: selected.filter(b => b.type === 'thinking').map(b => b.content || '').join('\n\n'),
    seconds: seconds.length && seconds.every(v => typeof v === 'number' && Number.isFinite(v)) ? seconds.reduce((a, b) => a + b, 0) : null,
    calls: indices.length ? indices.map(i => message.llmCalls?.[i]).filter(Boolean) : [...liveCalls.values()],
    identity: selected.find(b => b.llm_call)?.llm_call,
    missing: (id != null || index != null) && !selected.length,
  };
}
