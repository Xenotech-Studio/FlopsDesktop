import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/components/CobrowserPane.jsx', import.meta.url), 'utf8');
const css = await readFile(new URL('../src/app.css', import.meta.url), 'utf8');

test('shared chips use the common tab menu rather than a replacement menu', () => {
  assert.match(source, /setTabMenu\(\{ shared, placement:/);
  assert.doesNotMatch(source, /const \[sharedMenu,/);
  assert.match(source, /tabMenu\.shared \? \(\(\) => \{/);
});

test('shared menu retains legacy actions and lists instance close buttons in the close-row submenu', () => {
  for (const label of ['关闭其他标签页', '关闭右侧标签页', '关闭左侧标签页', '全部关闭', '复制链接', '新建标签页']) {
    assert.match(source, new RegExp(label));
  }
  const menuStart = source.indexOf('tabMenu.shared ? (() => {');
  const menuEnd = source.indexOf('})() : <>', menuStart);
  const primaryMenu = source.slice(menuStart, menuEnd);
  assert.match(primaryMenu, /cobrowser-tab-ctx-dropdown__close-row/);
  assert.match(primaryMenu, /cobrowser-tab-ctx-dropdown__more-btn/);
  assert.doesNotMatch(primaryMenu, /实体设备：|仅关闭本机网页/);
  const subStart = source.indexOf('id="cobrowser-tab-close-submenu"');
  const subEnd = source.indexOf('document.body,', subStart);
  const subMenu = source.slice(subStart, subEnd);
  assert.match(subMenu, /instances\.map\(\(row\) =>/);
  assert.match(subMenu, /`本机（\$\{name\}）`/);
  assert.match(subMenu, /cobrowser-instance-close-row__button/);
  assert.match(subMenu, /closeSharedInstance\(tabMenu\.shared, row\.device_id\)/);
  assert.match(subMenu, /aria-label=\{`关闭 \$\{label\} 的网页实体`\}/);
  assert.doesNotMatch(subMenu, /仅关闭本机网页|实体设备：/);
  assert.match(source, /canonical_url/);
  // References retain the existing browser_tab_full protocol through a local
  // window, instead of inventing a shared-id reference understood by no agent.
  assert.match(source, /tab\?\.sharedTabId === tabMenu\.shared\.shared_tab_id/);
  assert.match(source, /insertTabRef\(localTab\)/);
});

test('per-device close rows stay single-line, bounded and independently closable', () => {
  const submenuStart = css.indexOf('.webpage-header-subtab-dropdown.cobrowser-tab-ctx-dropdown__submenu {');
  const submenuEnd = css.indexOf('}', submenuStart);
  const submenuRule = css.slice(submenuStart, submenuEnd);
  assert.match(submenuRule, /width: max-content/);
  assert.match(submenuRule, /max-width: min\(320px, calc\(100vw - 16px\)\)/);
  const rowStart = css.lastIndexOf('.cobrowser-instance-close-row{');
  const rowRules = css.slice(rowStart, css.indexOf('.cobrowser-port-forward-indicator', rowStart));
  assert.match(rowRules, /border-radius:5px/);
  assert.match(rowRules, />span\{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap\}/);
  assert.match(rowRules, /__button\{display:grid;place-items:center;flex:0 0 24px/);
});

test('per-device instance close is authorized, generation-scoped, and reaps only its target', () => {
  assert.match(source, /some\(\(row\) => row\?\.device_id === deviceId\)/);
  assert.match(source, /shared_tab_id: tabId, generation, device_id: deviceId/);
  assert.match(source, /sendCmdTo\(deviceId, "sharedtab\.reap"/);
  assert.match(source, /instances: \(prev\.shared\.instances \|\| \[\]\)\.filter\(\(row\) => row\?\.device_id !== deviceId\)/);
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

test('empty-workspace initialization waits for v2 list evidence and locks without auto-opening', () => {
  assert.match(source, /sharedTabsFetchedFor !== conversationId/);
  assert.match(source, /if \(allTabs\.length \|\| sharedTabs\.length\)/);
  assert.match(source, /initialPageHandledRef\.current = true;/);
});
