import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import SettingsTab from '../../src/components/SettingsTab.jsx';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const requests = [], writes = [], cancelled = [];
const defer = (list, payload) => new Promise((resolve, reject) => list.push({ ...payload, resolve, reject }));
const coreApi = {
  getAgentIds: async () => ({ agent_ids: ['a', 'b'] }),
  getAgentFile: (payload) => defer(requests, payload),
  getAgentProfile: (payload) => defer(requests, payload),
  cancelAgentRead: async ({ request_id }) => { cancelled.push(request_id); },
  setAgentFile: (payload) => defer(writes, payload),
  setAgentProfile: (payload) => defer(writes, payload),
};
const root = createRoot(document.getElementById('root'));
const latest = (key) => requests.filter((r) => r.file === key || r.agent_id === key).at(-1);
const settle = (request, result) => act(async () => { request.resolve(result); });
const click = async (label) => {
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === label);
  assert(button && !button.disabled, `button unavailable: ${label}`);
  await act(async () => button.click());
};
const editor = () => document.querySelector('.settings-agent-editor');
const edit = async (text) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(editor(), text);
  editor().dispatchEvent(new Event('input', { bubbles: true }));
});
window.runTests = async () => {
  await act(async () => root.render(<SettingsTab coreApi={coreApi} activeSection="agents" />));
  assert(requests.length === 5, 'all four files and profile must start without waiting');
  assert(editor().disabled, 'pending SOUL must be disabled');
  await settle(latest('a/SOUL.md'), { content: 'first soul', max_chars: 100 });
  assert(editor().value === 'first soul' && !editor().disabled, 'SOUL must render before other responses');
  assert(document.querySelector('input[placeholder="默认如 FLOPS"]').disabled, 'profile remains independently loading');
  await edit('edited soul');
  await click('保存');
  assert(writes.length === 1 && writes[0].file === 'a/SOUL.md', 'save only ready dirty file');
  await edit('edited during save');
  await settle(latest('a/MEMORY.md'), { content: 'long arrived during save' });
  await settle(writes[0], { ok: true });
  assert(editor().value === 'edited during save', 'saving must preserve newer edits');
  await click('取消');
  assert(editor().value === 'edited soul', 'reset uses saved snapshot');
  await click('长期记忆');
  assert(editor().value === 'long arrived during save', 'late load baseline survives concurrent save');
  await act(async () => latest('a/MEMORY_RECENT.md').reject(new Error('simulated failure')));
  await click('近期记忆');
  assert(editor().disabled && document.body.textContent.includes('simulated failure'), 'individual failure shown');
  await click('重试');
  await settle(latest('a/MEMORY_RECENT.md'), { content: 'retried recent' });
  assert(editor().value === 'retried recent', 'resource retry succeeds independently');
  await click('每日记忆');
  const oldDay = requests.find((r) => r.file?.startsWith('a/memory/'));
  const dates = [...document.querySelectorAll('.settings-agent-tab--day')];
  await act(async () => dates[1].click());
  const secondDay = requests.at(-1);
  await act(async () => dates[2].click());
  const thirdDay = requests.at(-1);
  assert(cancelled.includes(oldDay.request_id) && cancelled.includes(secondDay.request_id), 'superseded dates cancelled');
  await settle(thirdDay, { content: 'third date' });
  await settle(secondDay, { content: 'stale second date' });
  await settle(oldDay, { content: 'stale today' });
  assert(editor().value === 'third date', 'out of order date responses ignored');
  await edit('save old day');
  await click('保存');
  assert(writes.at(-1).file === thirdDay.file, 'save targets selected date only');
  const oldSave = writes.at(-1);
  const oldProfile = latest('a');
  await click('b');
  assert(cancelled.includes(oldProfile.request_id), 'agent switch cancels pending profile');
  assert(editor().disabled && editor().value === '', 'agent switch clears old content immediately');
  await settle(latest('b'), { display_name: 'new name' });
  await settle(oldProfile, { display_name: 'stale name' });
  await settle(oldSave, { ok: true });
  await click('SOUL');
  assert(document.querySelector('input[placeholder="默认如 FLOPS"]').value === 'new name', 'profile loads before SOUL and old profile cannot leak');
  assert(!document.body.textContent.includes('已保存'), 'old save cannot mark new agent saved');
  await settle(latest('b/SOUL.md'), { content: 'b soul' });
  await edit('b edited');
  await click('保存');
  await settle(writes.at(-1), { ok: false, error: 'write failed' });
  assert(document.body.textContent.includes('write failed'), 'failed save shown');
  await click('保存');
  await settle(writes.at(-1), { ok: true });
  await click('长期记忆');
  assert(editor().disabled, 'other files remain loading after save');
  await settle(latest('b/MEMORY.md'), { content: 'b long' });
  assert(editor().value === 'b long' && !editor().disabled, 'later file still renders');
  await edit('b long edited');
  await click('SOUL');
  await edit('b soul second edit');
  await click('保存');
  const switchedSave = writes.at(-1);
  await click('a');
  await settle(switchedSave, { ok: true });
  assert(writes.at(-1).file === 'b/MEMORY.md', 'save snapshot continues targeting original agent after switch');
  await settle(writes.at(-1), { ok: true });
  const bRecent = latest('a/MEMORY_RECENT.md');
  await act(async () => root.unmount());
  assert(cancelled.includes(bRecent.request_id), 'unmount cancels outstanding reads');
  await settle(bRecent, { content: 'after unmount' });
  return { passed: true, requests: requests.length, writes: writes.length, cancellations: cancelled.length };
};
