import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContextUsageStore, contextUsageMeter } from '../src/utils/contextUsage.mjs';
const raw = (patch = {}) => ({ version: 1, conversation_id: 'conversation:a', model_id: 'owner:siwc/model',
  selected_model_id: 'owner:siwc/model', window: { tokens: 500000, source: 'provider', is_fallback: false },
  current_tokens: 200000, estimated_added_tokens: 50000, last_input: { tokens: 150000, model_id: 'owner:siwc/model', run_id: 'r', request_id: 'req1' },
  basis: 'input_usage_plus_estimate', estimated: true, run_id: 'r', request_id: 'req1', step: 1,
  as_of: 100, streaming: false, history_boundary: { history_revision: 1, summary_id: null }, wire_fingerprint: 'wire1', ...patch });
const meter = entry => contextUsageMeter(entry, 'owner:siwc/model');

test('500K model window, direct current usage, reanchor and wire estimate never add last_input/output', () => {
  const store = createContextUsageStore();
  store.accept('conversation:a', raw());
  assert.equal(meter(store.read('conversation:a')).ringPercent, 40);
  assert.match(meter(store.read('conversation:a')).hoverDetail, /150,000 tok/);
  assert.match(meter(store.read('conversation:a')).hoverDetail, /50,000 tok/);
  store.accept('conversation:a', raw({ current_tokens: 220000, last_input: { tokens: 210000, model_id: 'owner:siwc/model' }, estimated_added_tokens: 10000, as_of: 101 }));
  assert.equal(meter(store.read('conversation:a')).currentTokens, 220000);
  store.accept('conversation:a', raw({ basis: 'wire_estimate', current_tokens: 230000, as_of: 102, output_tokens: 999999 }));
  assert.equal(meter(store.read('conversation:a')).currentTokens, 230000);
  assert.match(meter(store.read('conversation:a')).hoverDetail, /完整请求投影估算/);
});

test('monotonic per conversation, explicit unknown replaces valid, zero remains valid', () => {
  const store = createContextUsageStore();
  store.accept('conversation:a', raw());
  assert.equal(store.accept('conversation:a', raw({ as_of: 99, current_tokens: 1 })), false);
  store.accept('conversation:a', raw({ as_of: 101, current_tokens: null, basis: 'unknown' }));
  assert.equal(meter(store.read('conversation:a')).ringPercent, null);
  assert.doesNotMatch(meter(store.read('conversation:a')).hoverDetail, /0%/);
  assert.match(meter(store.read('conversation:a')).hoverDetail, /上次输入（实测）：150,000/);
  store.accept('conversation:a', raw({ as_of: 102, current_tokens: 0 }));
  assert.equal(meter(store.read('conversation:a')).ringPercent, 0);
  assert.equal(store.accept('conversation:b', raw()), false);
  assert.equal(store.read('conversation:b'), null);
  assert.equal(store.event({ conversation_id: 'conversation:b', context_usage: raw() }), false);
  assert.equal(store.event({ conversation_id: 'conversation:a', run_id: 'other-run', context_usage: raw() }), false);
  assert.equal(createContextUsageStore().read('conversation:a'), null, 'separate account store');
});

test('history changes and compression invalidate stale boundaries, including same-clock snapshots', () => {
  const store = createContextUsageStore();
  store.accept('conversation:a', raw());
  store.history('conversation:a', { history_revision: 2 });
  assert.equal(meter(store.read('conversation:a')).ringPercent, null);
  store.accept('conversation:a', raw({ as_of: 101 }));
  assert.equal(meter(store.read('conversation:a')).ringPercent, null);
  store.accept('conversation:a', raw({ as_of: 102, current_tokens: 100000, history_boundary: { history_revision: 2, summary_id: 'summary2' } }), { conversation: { history_revision: 2, active_context_summary_id: 'summary2' } });
  assert.equal(meter(store.read('conversation:a')).ringPercent, 20);
  store.accept('conversation:a', raw({ as_of: 103, history_boundary: { history_revision: 2, summary_id: 'summary2' } }), { conversation: { active_context_summary_id: 'summary3' } });
  assert.equal(meter(store.read('conversation:a')).ringPercent, null);
  assert.equal(meter({ raw: raw({ history_boundary: null }) }).ringPercent, null);
  store.accept('conversation:a', null);
  assert.equal(meter(store.read('conversation:a')).ringPercent, null);
});

test('temporary stream snapshots expire on finish/failure/cancel; only saved GET or new live SSE restores', () => {
  const store = createContextUsageStore();
  store.accept('conversation:a', raw({ streaming: true }));
  store.finish('conversation:a', 'other-run');
  assert.equal(meter(store.read('conversation:a')).ringPercent, 40);
  store.finish('conversation:a', 'r');
  assert.equal(meter(store.read('conversation:a')).ringPercent, null);
  store.accept('conversation:a', raw({ streaming: true, as_of: 101 }));
  assert.equal(meter(store.read('conversation:a')).ringPercent, null);
  store.event({ conversation_id: 'conversation:a', run_id: 'r', context_usage: raw({ streaming: true, as_of: 102 }) });
  assert.equal(meter(store.read('conversation:a')).ringPercent, 40);
  store.finish('conversation:a', 'r');
  store.accept('conversation:a', raw({ streaming: false, as_of: 102 }));
  assert.equal(meter(store.read('conversation:a')).ringPercent, 40);
  store.accept('conversation:a', raw({ streaming: true, as_of: 103 }), { conversation: { active_chat_v2_run_id: null } });
  assert.equal(meter(store.read('conversation:a')).ringPercent, null);
});

test('switch model 500K -> 272K -> 1M -> original, owner isolation, config refresh, invalid stays invalid', () => {
  const original = raw(); const entry = { raw: original };
  const config = { model_context_window_info: {
    'owner:siwc/model': { tokens: 500000, source: 'provider', is_fallback: false },
    'small:siwc/model': { tokens: 272000, source: 'platform_query', is_fallback: true },
    'large:siwc/model': { tokens: 1000000, source: 'provider', is_fallback: false },
  } };
  const base = contextUsageMeter(entry, original.model_id, config);
  assert.equal(base.ringPercent, 40);
  const small = contextUsageMeter(entry, 'small:siwc/model', config);
  assert.match(small.hoverDetail, /73.5%/);
  assert.match(small.hoverDetail, /切换模型后的预估，尚无该模型实测/);
  assert.match(small.hoverDetail, /模型窗口：272,000 tok（估计）/);
  assert.match(small.hoverDetail, /上次输入（实测）：150,000 tok · owner:siwc\/model/);
  assert.equal(contextUsageMeter(entry, 'large:siwc/model', config).ringPercent, 20);
  assert.deepEqual(contextUsageMeter(entry, original.model_id, config), base);
  assert.equal(entry.raw, original);
  config.model_context_window_info[original.model_id].tokens = 1000000;
  assert.equal(contextUsageMeter(entry, original.model_id, config).ringPercent, 20);
  assert.equal(contextUsageMeter(entry, 'unknown:siwc/model', config).windowTokens, 200000);
  for (const patch of [{ basis: 'unknown', current_tokens: null }, { basis: 'final_wire_unavailable' }, { reason: 'history_changed' }]) {
    assert.equal(contextUsageMeter({ raw: raw(patch) }, 'small:siwc/model', config).ringPercent, null);
  }
  assert.equal(contextUsageMeter({ raw: original, invalidReason: 'history_changed' }, 'small:siwc/model', config).ringPercent, null);
  assert.match(meter({ raw: raw({ current_tokens: 615000 }) }).hoverDetail, /123%/);
});


test('GET history boundary prevents later stale SSE from reviving pre-compression usage', () => {
  const store = createContextUsageStore();
  store.accept('conversation:a', raw(), { conversation: { history_revision: 2 } });
  assert.equal(meter(store.read('conversation:a')).ringPercent, null);
  store.event({ conversation_id: 'conversation:a', context_usage: raw({ as_of: 101 }) });
  assert.equal(meter(store.read('conversation:a')).ringPercent, null);
  store.event({ conversation_id: 'conversation:a', context_usage: raw({ as_of: 102, history_boundary: { history_revision: 2 } }) });
  assert.equal(meter(store.read('conversation:a')).ringPercent, 40);
});
