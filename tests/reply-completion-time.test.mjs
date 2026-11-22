import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configureChatTime } from '../src/flops-chat-ui/utils/formatMessageTime.js';
import { parseInstant } from '../src/flowtask-core/utils/timezone.js';
import { getUserTimeZone, setUserTimeZone } from '../src/utils/timeZoneState.js';
import {
  formatReplyCompletedAbsoluteTime,
  formatReplyCompletedRelativeTime,
  getRelativeTimeClockSnapshot,
  resolveCompletedAtByAssistantIdx,
  subscribeRelativeTimeClock,
} from '../src/utils/replyCompletionTime.js';
import { rawMessagesToLocal } from '../src/utils/messageTransform.js';

configureChatTime({ getUserTimeZone, parseUserInstant: parseInstant });

test('formatReplyCompletedRelativeTime formats elapsed time, clamps slight future skew, and falls back to account timezone after 30d', () => {
  setUserTimeZone('Asia/Shanghai');
  const now = Date.parse('2026-11-22T09:30:00.000Z');

  assert.equal(formatReplyCompletedRelativeTime('2026-11-22T09:30:05.000Z', now), '刚刚');
  assert.equal(formatReplyCompletedRelativeTime('2026-11-22T09:29:15.123456+00:00', now), '刚刚');
  assert.equal(formatReplyCompletedRelativeTime('2026-11-22T09:01:00.000Z', now), '29 分钟前');
  assert.equal(formatReplyCompletedRelativeTime('2026-11-22T07:20:00.000Z', now), '2 小时前');
  assert.equal(formatReplyCompletedRelativeTime('2026-11-19T09:00:00.000Z', now), '3 天前');

  // Legacy offset-free timestamp parsed as Asia/Shanghai (same as user messages):
  // 2026-11-22 17:01:00+08:00 === 2026-11-22T09:01:00Z -> 29 分钟前
  assert.equal(formatReplyCompletedRelativeTime('2026-11-22 17:01:00', now), '29 分钟前');

  // >= 30 days falls back to account-timezone formatted timestamp
  const oldIso = '2026-10-01T00:30:00.000Z';
  const shanghaiOld = formatReplyCompletedRelativeTime(oldIso, now);
  const shanghaiAbs = formatReplyCompletedAbsoluteTime(oldIso);
  assert.ok(shanghaiOld.length > 0);
  assert.equal(shanghaiOld, shanghaiAbs);

  // Switching account timezone changes rendered absolute time and notifies clock subscribers
  let ticks = 0;
  const unsub = subscribeRelativeTimeClock(() => { ticks += 1; });
  const beforeSnap = getRelativeTimeClockSnapshot();
  setUserTimeZone('America/New_York');
  const nyAbs = formatReplyCompletedAbsoluteTime(oldIso);
  assert.notEqual(nyAbs, shanghaiAbs);
  assert.notEqual(getRelativeTimeClockSnapshot(), beforeSnap);
  assert.equal(ticks, 1);
  unsub();
  setUserTimeZone('Asia/Shanghai');

  // Invalid / missing timestamps never fabricate a label
  assert.equal(formatReplyCompletedRelativeTime(null, now), '');
  assert.equal(formatReplyCompletedRelativeTime('', now), '');
  assert.equal(formatReplyCompletedRelativeTime('not-a-date', now), '');
});

test('resolveCompletedAtByAssistantIdx maps multi-turn history, streaming done, pagination, continuation, and regenerate safely', () => {
  // 1. Multi-turn historical load + missing turn never falls back to user timestamp
  const raw = [
    { role: 'user', content: 'q1', metadata: { timestamp: '2026-11-22T08:00:00Z' } },
    { role: 'assistant', content: 'a1', run_id: 'run-1' },
    { role: 'user', content: 'q2', metadata: { timestamp: '2026-11-22T08:10:00Z' } },
    { role: 'assistant', content: 'a2-tool', run_id: 'run-2', tool_calls: [{ id: 'tc1', function: { name: 'x', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'tc1', content: '{"ok":true}' },
    { role: 'assistant', content: 'a2-final', run_id: 'run-2' },
    { role: 'user', content: 'q3', metadata: { timestamp: '2026-11-22T08:20:00Z' } },
    { role: 'assistant', content: 'a3-interrupted', run_id: 'run-3' },
  ];
  const local = rawMessagesToLocal(raw);
  const map1 = resolveCompletedAtByAssistantIdx({
    messages: local,
    rawServerMessages: raw,
    usageRuns: [
      { run_id: 'run-1', completed_at: '2026-11-22T08:01:30Z', last_message_index: 1 },
      { run_id: 'run-2', completed_at: '2026-11-22T08:12:45Z', last_message_index: 5 },
    ],
    viewStart: 0,
  });
  assert.equal(map1[1], '2026-11-22T08:01:30Z');
  assert.equal(map1[3], '2026-11-22T08:12:45Z');
  assert.equal(map1[5], undefined, 'interrupted run without usage_run must not fabricate a completion time');

  // 2. Streaming done before hydrateInBackground: optimistic local assistant has run_id & usage_run arrived via SSE
  const optimisticMessages = [
    ...local,
    { role: 'user', content: 'q4', metadata: { timestamp: '2026-11-22T09:00:00Z' } },
    { role: 'assistant', content: 'a4', run_id: 'run-4', blocks: [{ type: 'text', content: 'a4' }] },
  ];
  const mapStream = resolveCompletedAtByAssistantIdx({
    messages: optimisticMessages,
    rawServerMessages: raw, // stale prior to background GET
    usageRuns: [
      { run_id: 'run-1', completed_at: '2026-11-22T08:01:30Z', last_message_index: 1 },
      { run_id: 'run-2', completed_at: '2026-11-22T08:12:45Z', last_message_index: 5 },
      { run_id: 'run-4', completed_at: '2026-11-22T09:00:42Z', last_message_index: 9 },
    ],
    viewStart: 0,
  });
  assert.equal(mapStream[7], '2026-11-22T09:00:42Z');

  // 3. Windowed pagination (viewStart > 0): legacy run without run_id on message resolves via last_message_index - viewStart
  const windowedRaw = [
    { role: 'user', content: 'u-old', metadata: { timestamp: '2026-11-22T07:00:00Z' } },
    { role: 'assistant', content: 'a-legacy' },
  ];
  const windowedLocal = rawMessagesToLocal(windowedRaw);
  const mapWindowed = resolveCompletedAtByAssistantIdx({
    messages: windowedLocal,
    rawServerMessages: windowedRaw,
    usageRuns: [
      { run_id: 'legacy-run', completed_at: '2026-11-22T07:03:00Z', last_message_index: 101 },
    ],
    viewStart: 100,
  });
  assert.equal(mapWindowed[1], '2026-11-22T07:03:00Z');

  // 4. Suspended -> resumed continuation turn: distinct run_ids split into 2 adjacent local assistants
  const resumeRaw = [
    { role: 'user', content: 'need confirm', metadata: { timestamp: '2026-11-22T08:30:00Z' } },
    { role: 'assistant', content: 'asking...', run_id: 'run-suspend' },
    { role: 'assistant', content: 'done after resume', run_id: 'run-resume' },
  ];
  const resumeLocal = rawMessagesToLocal(resumeRaw);
  assert.equal(resumeLocal.length, 3);
  const mapResume = resolveCompletedAtByAssistantIdx({
    messages: resumeLocal,
    rawServerMessages: resumeRaw,
    usageRuns: [
      { run_id: 'run-resume', completed_at: '2026-11-22T08:35:00Z', last_message_index: 2 },
    ],
    viewStart: 0,
  });
  assert.equal(mapResume[1], undefined);
  assert.equal(mapResume[2], '2026-11-22T08:35:00Z');

  // 5. continue_agent in-place concat updates the message even if raw message kept prior run_id
  const contRaw = [
    { role: 'user', content: 'write long' },
    { role: 'assistant', content: 'part1 + part2', run_id: 'run-part1' },
  ];
  const contLocal = rawMessagesToLocal(contRaw);
  const mapCont = resolveCompletedAtByAssistantIdx({
    messages: contLocal,
    rawServerMessages: contRaw,
    usageRuns: [
      { run_id: 'run-part1', completed_at: '2026-11-22T08:40:00Z', last_message_index: 1, continue_agent: false },
      { run_id: 'run-part2', completed_at: '2026-11-22T08:42:30Z', last_message_index: 1, continue_agent: true },
    ],
    viewStart: 0,
  });
  assert.equal(mapCont[1], '2026-11-22T08:42:30Z');

  // 6. Regenerate: superseded pre-regenerate run at same last_message_index MUST NOT leak onto new run if new run has no usage_run
  const regenRaw = [
    { role: 'user', content: 'retry me' },
    { role: 'assistant', content: 'interrupted regen', run_id: 'run-regen-new' },
  ];
  const regenLocal = rawMessagesToLocal(regenRaw);
  const mapRegen = resolveCompletedAtByAssistantIdx({
    messages: regenLocal,
    rawServerMessages: regenRaw,
    usageRuns: [
      { run_id: 'run-old-before-regen', completed_at: '2026-11-22T08:00:00Z', last_message_index: 1, continue_agent: false },
    ],
    viewStart: 0,
  });
  assert.equal(mapRegen[1], undefined);
});
