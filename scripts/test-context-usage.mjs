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
  assert.equal(meter(store.read('conversation:a')).hoverDetail,
    '上下文：200 K tokens\n模型窗口：500 K tokens\n占用率：40%');
  store.accept('conversation:a', raw({ current_tokens: 220000, last_input: { tokens: 210000, model_id: 'owner:siwc/model' }, estimated_added_tokens: 10000, as_of: 101 }));
  assert.equal(meter(store.read('conversation:a')).currentTokens, 220000);
  store.accept('conversation:a', raw({ basis: 'wire_estimate', current_tokens: 230000, as_of: 102, output_tokens: 999999 }));
  assert.equal(meter(store.read('conversation:a')).currentTokens, 230000);
  assert.doesNotMatch(meter(store.read('conversation:a')).hoverDetail, /上次输入|后续新增|模型记录/);
});

test('popup token counts use compact units without a rounded 1000 K boundary', () => {
  const detail = currentTokens => meter({ raw: raw({ basis: 'wire_estimate', current_tokens: currentTokens }) }).hoverDetail;
  assert.match(detail(999), /上下文：999 tokens/);
  assert.match(detail(230728), /上下文：230\.7 K tokens/);
  assert.match(detail(999999), /上下文：1 M tokens/);
  assert.doesNotMatch(detail(999999), /1000 K/);
  const millionWindow = contextUsageMeter({ raw: raw() }, 'owner:siwc/model', {
    model_context_window_info: {
      'owner:siwc/model': { tokens: 1000000, source: 'provider', is_fallback: false },
    },
  });
  assert.match(millionWindow.hoverDetail, /模型窗口：1 M tokens/);
});

test('monotonic per conversation, explicit unknown replaces valid, zero remains valid', () => {
  const store = createContextUsageStore();
  store.accept('conversation:a', raw());
  assert.equal(store.accept('conversation:a', raw({ as_of: 99, current_tokens: 1 })), false);
  store.accept('conversation:a', raw({ as_of: 101, current_tokens: null, basis: 'unknown' }));
  assert.equal(meter(store.read('conversation:a')).ringPercent, null);
  assert.doesNotMatch(meter(store.read('conversation:a')).hoverDetail, /0%/);
  assert.equal(meter(store.read('conversation:a')).hoverDetail,
    '上下文：未知\n模型窗口：500 K tokens\n占用率：未知');
  store.accept('conversation:a', raw({ as_of: 102, current_tokens: 0,
    last_input: { tokens: 0, model_id: 'owner:siwc/model' }, estimated_added_tokens: 0 }));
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
  store.accept('conversation:a', raw({ as_of: 102, basis: 'wire_estimate', current_tokens: 100000,
    history_boundary: { history_revision: 2, summary_id: 'summary2' } }),
  { conversation: { history_revision: 2, active_context_summary_id: 'summary2' } });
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
  assert.equal(small.ringPercent, null);
  assert.equal(small.hoverDetail, '上下文：未知\n模型窗口：272 K tokens（估计）\n占用率：未知');
  assert.equal(contextUsageMeter(entry, 'large:siwc/model', config).ringPercent, null);
  assert.deepEqual(contextUsageMeter(entry, original.model_id, config), base);
  assert.equal(entry.raw, original);
  config.model_context_window_info[original.model_id].tokens = 1000000;
  assert.equal(contextUsageMeter(entry, original.model_id, config).ringPercent, 20);
  assert.equal(contextUsageMeter(entry, 'unknown:siwc/model', config).windowTokens, 200000);
  for (const patch of [{ basis: 'unknown', current_tokens: null }, { basis: 'final_wire_unavailable' }, { reason: 'history_changed' }]) {
    assert.equal(contextUsageMeter({ raw: raw(patch) }, 'small:siwc/model', config).ringPercent, null);
  }
  assert.equal(contextUsageMeter({ raw: original, invalidReason: 'history_changed' }, 'small:siwc/model', config).ringPercent, null);
  assert.match(meter({ raw: raw({ basis: 'wire_estimate', current_tokens: 615000 }) }).hoverDetail, /123%/);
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

test('partial display, measured, estimated and unavailable remain separate and invalidate safely', () => {
  const partial = raw({ current_tokens: null, basis: 'unknown', reason: 'final_wire_unavailable',
    display_estimate: { version: 1, kind: 'partial', source: 'text_tools_projection', tokens: 100000, omitted: { image: 1, audio: 2 } } });
  const view = meter({ raw: partial });
  assert.equal(view.currentTokens, null);
  assert.equal(view.displayTokens, 100000);
  assert.equal(view.quality, 'partial');
  assert.equal(view.hoverDetail, '上下文：100 K tokens\n模型窗口：500 K tokens\n占用率：20%');
  const normal = meter({ raw: raw({ basis: 'wire_estimate', current_tokens: 100000 }) });
  assert.equal(view.hoverDetail, normal.hoverDetail);
  assert.equal(view.ariaLabel, normal.ariaLabel);
  assert.equal(view.ringPercent, normal.ringPercent);
  for (const reason of ['history_changed', 'stream_ended', 'unknown']) {
    assert.equal(meter({ raw: partial, invalidReason: reason }).displayTokens, null);
  }
  assert.equal(contextUsageMeter({ raw: partial }, 'other').displayTokens, null);
  assert.equal(contextUsageMeter({ raw: partial }, partial.model_id, { model_context_window_info: { [partial.model_id]: { tokens: 1000000 } } }).displayTokens, null);
  assert.equal(meter({ raw: raw({ estimated: false, estimated_added_tokens: 0 }) }).quality, 'measured');
  assert.equal(meter({ raw: raw() }).quality, 'estimated');
  assert.equal(meter({ raw: { ...partial, display_estimate: null } }).quality, 'unknown');
  assert.equal(meter({ raw: { ...partial, display_estimate: { ...partial.display_estimate, tokens: -1 } } }).quality, 'unknown');
});

test('real isolated Desktop HTTP response renders partial usage', { skip: !process.env.FLOPS_PARTIAL_USAGE_ARTIFACT }, async () => {
  const fs = await import('node:fs');
  const usage = JSON.parse(fs.readFileSync(process.env.FLOPS_PARTIAL_USAGE_ARTIFACT, 'utf8'));
  const store = createContextUsageStore(); store.accept(usage.conversation_id, usage);
  const view = contextUsageMeter(store.read(usage.conversation_id), usage.selected_model_id);
  assert.equal(view.quality, 'partial');
  assert.equal(view.currentTokens, null);
  assert.ok(view.displayTokens > 0);
  assert.equal(view.hoverDetail.split('\n').length, 3);
  assert.doesNotMatch(view.hoverDetail, /约|部分|已计入|未计入|可能更高/);
  const normal = contextUsageMeter({ raw: { ...usage, basis: 'wire_estimate', reason: '', current_tokens: usage.display_estimate.tokens } }, usage.selected_model_id);
  assert.equal(view.hoverDetail, normal.hoverDetail);
});
