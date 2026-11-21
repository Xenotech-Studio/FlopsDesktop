import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/components/CobrowserPane.jsx', import.meta.url), 'utf8');

test('shared chips use the common tab menu rather than a replacement menu', () => {
  assert.match(source, /setTabMenu\(\{ shared, placement:/);
  assert.doesNotMatch(source, /const \[sharedMenu,/);
  assert.match(source, /tabMenu\.shared \? <>/);
});

test('shared menu retains applicable legacy actions and layers entity controls', () => {
  for (const label of ['关闭其他标签页', '关闭右侧标签页', '关闭左侧标签页', '全部关闭', '复制链接', '新建标签页']) {
    assert.match(source, new RegExp(label));
  }
  assert.match(source, /实体设备：/);
  assert.match(source, /仅关闭本机网页实体/);
  assert.match(source, /canonical_url/);
  // References retain the existing browser_tab_full protocol through a local
  // window, instead of inventing a shared-id reference understood by no agent.
  assert.match(source, /tab\?\.sharedTabId === tabMenu\.shared\.shared_tab_id/);
  assert.match(source, /insertTabRef\(localTab\)/);
});

test('shared batch actions stay on the tombstone delete path, never legacy closeTabs', () => {
  assert.match(source, /requestSharedTabClose\(targets\)/);
  assert.match(source, /shared_tabs\/delete_batch/);
  assert.match(source, /sharedDeleteBatches\(rows\)/);
  assert.match(source, /sharedCloseTargets\(sharedTabs, tabMenu\.shared\.shared_tab_id, scope\)/);
});

test('shared batch delete exposes finite progress and can stop later batches', () => {
  assert.match(source, /正在关闭共享标签：\{sharedDeleteJob\.completed\}/);
  assert.match(source, /job\.cancelled = true/);
  assert.match(source, /if \(job\.cancelled\) break/);
});

test('empty-workspace initialization waits for v2 list evidence and locks before open', () => {
  assert.match(source, /sharedTabsFetchedFor !== conversationId/);
  assert.match(source, /if \(allTabs\.length \|\| sharedTabs\.length\)/);
  assert.match(source, /initialPageHandledRef\.current = true;\n    void openNewTab\(\);/);
});
