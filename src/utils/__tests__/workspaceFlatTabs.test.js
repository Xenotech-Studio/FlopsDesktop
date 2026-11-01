/**
 * 工作区扁平 tab 列表的单测。钉法对标移动端 `__tests__/collabLayout.test.ts`：
 * **把顺序和边界当契约钉死**，而不是只测「函数没崩」。顺序一旦被谁改了，这里先红。
 *
 * 跑法（本仓没有 test runner，用 Node 自带的）：
 *   node --test src/utils/__tests__/workspaceFlatTabs.test.js
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  WORKSPACE_FLAT_MODES,
  FLAT_TAB_BADGE_MAX,
  workspaceFlatTabBadges,
  workspaceModeBadges,
  workspaceModeShortcutBadges,
  flatTabKey,
  workspaceFlatTabs,
  activeFlatTabKey,
  planFlatTabStep,
  planWorkspaceModeStep,
  planFlatTabJump,
  flatTabBaseIndex,
  flatTabBadgeNumber,
} from "../workspaceFlatTabs.js";

/** 四个模式全开、各有若干项的典型状态。 */
function fullState(overrides = {}) {
  return {
    activeModes: ["coplanner", "cowriter", "cocoder", "cobrowser"],
    mode: "coplanner",
    coplanner: { ids: ["p1", "p2"], activeId: "p1" },
    cowriter: { ids: ["d1"], activeId: "d1" },
    cocoder: { ids: ["f1", "f2"], activeId: "f1" },
    cobrowser: { ids: ["w1"], activeId: "w1" },
    ...overrides,
  };
}

// Exercise the persisted Cocoder key codecs rather than invented file IDs.
import { gitTabKeyFor, parseGitTabKey } from '../../cocoder-ui-core/lib/cocoderGitTab.js';
import { lensTabKeyFor, lensPendingTabKeyFor, parseLensTabKey } from '../../cocoder-ui-core/lib/cocoderLensTab.js';

const keys = (state) => workspaceFlatTabs(state).map((t) => t.key);

// ── 顺序 ─────────────────────────────────────────────────────────────────────

test("模式顺序 = coplanner → cowriter → cocoder → cobrowser", () => {
  assert.deepEqual(WORKSPACE_FLAT_MODES, ["coplanner", "cowriter", "cocoder", "cobrowser"]);
});

test("摊平后按模式顺序拼接，模式内保持打开项原序", () => {
  assert.deepEqual(keys(fullState()), [
    "coplanner:p1",
    "coplanner:p2",
    "cowriter:d1",
    "cocoder:f1",
    "cocoder:f2",
    "cobrowser:w1",
  ]);
});

test("activeModes 只当集合用，其自身顺序不影响结果", () => {
  // 面板的 activeLeftPaneModes 实际是 cowriter 优先的顺序，不能让它左右视觉顺序。
  const shuffled = fullState({ activeModes: ["cobrowser", "cowriter", "cocoder", "coplanner"] });
  assert.deepEqual(keys(shuffled), keys(fullState()));
});

test("flatTabKey 形如 mode:id，占位格 id 为空串", () => {
  assert.equal(flatTabKey("cocoder", "f1"), "cocoder:f1");
  assert.equal(flatTabKey("cocoder", ""), "cocoder:");
});

// ── 空桶 / 占位格 ────────────────────────────────────────────────────────────

test("不在 activeModes 里的模式整个消失", () => {
  const s = fullState({ activeModes: ["coplanner", "cocoder"], mode: "coplanner" });
  assert.deepEqual(keys(s), ["coplanner:p1", "coplanner:p2", "cocoder:f1", "cocoder:f2"]);
});

test("在 activeModes 里但零打开项的模式占一个 placeholder 格", () => {
  // 真实场景：cocoder 开了 root（故在 activeModes 里）但一个文件 tab 都没打开。
  const s = fullState({ cocoder: { ids: [], activeId: null } });
  assert.deepEqual(keys(s), ["coplanner:p1", "coplanner:p2", "cowriter:d1", "cocoder:", "cobrowser:w1"]);
  assert.equal(workspaceFlatTabs(s).find((t) => t.mode === "cocoder").placeholder, true);
});

test("占位格可被走进、也可被走出（否则那个模式就成了黑洞）", () => {
  const s = fullState({ cocoder: { ids: [], activeId: null }, mode: "cowriter", cowriter: { ids: ["d1"], activeId: "d1" } });
  const intoCocoder = planFlatTabStep(s, 1);
  assert.equal(intoCocoder.tab.key, "cocoder:");
  const outOfCocoder = planFlatTabStep({ ...s, mode: "cocoder" }, 1);
  assert.equal(outOfCocoder.tab.key, "cobrowser:w1");
});

// ── 回归：当前 mode 不在 activeModes 里（「从 cobrowser 切不回来」）─────────────

test("当前 mode 不在 activeModes 里时，它仍然占一格", () => {
  // 真实成因：cobrowserVisible 只看 chatLayoutMode，不看 cobrowserOpen；而 activeLeftPaneModes
  // 要求 cobrowserOpen。两者错开时当前 mode 会整个不在列表里，锚点解析不出 → 快捷键静默失灵。
  const s = fullState({ activeModes: ["coplanner", "cowriter"], mode: "cobrowser" });
  assert.deepEqual(keys(s), ["coplanner:p1", "coplanner:p2", "cowriter:d1", "cobrowser:w1"]);
  assert.equal(activeFlatTabKey(s), "cobrowser:w1");
});

test("从不在 activeModes 里的当前 mode 能走回上一个模式", () => {
  const s = fullState({ activeModes: ["coplanner", "cowriter"], mode: "cobrowser" });
  assert.equal(planFlatTabStep(s, -1).tab.key, "cowriter:d1");
});

test("当前 mode 不在 activeModes 且零打开项 → 占位格，仍走得出去", () => {
  const s = fullState({ activeModes: ["cowriter"], mode: "cobrowser", cobrowser: { ids: [], activeId: null } });
  assert.deepEqual(keys(s), ["cowriter:d1", "cobrowser:"]);
  assert.equal(planFlatTabStep(s, -1).tab.key, "cowriter:d1");
});

test("default 不是 coxx 模式，不会被塞进列表", () => {
  const s = fullState({ activeModes: [], mode: "default" });
  assert.deepEqual(keys(s), []);
});

test("全空 activeModes → 空列表，按键不归我们管", () => {
  const s = fullState({ activeModes: [], mode: "default" });
  assert.deepEqual(keys(s), []);
  assert.deepEqual(planFlatTabStep(s, 1), { handled: false, tab: null });
});

test("打开项去重且保序（重复 id 不会占两格）", () => {
  const s = fullState({ coplanner: { ids: ["p1", "p1", " p2 ", "", null], activeId: "p1" } });
  assert.deepEqual(
    workspaceFlatTabs(s).filter((t) => t.mode === "coplanner").map((t) => t.id),
    ["p1", "p2"],
  );
});

// ── 锚点解析 ─────────────────────────────────────────────────────────────────

test("锚点 = 当前模式的 activeId", () => {
  assert.equal(activeFlatTabKey(fullState({ mode: "cocoder", cocoder: { ids: ["f1", "f2"], activeId: "f2" } })), "cocoder:f2");
});

test("activeId 对不上任何一格时回落到该模式第一格", () => {
  assert.equal(activeFlatTabKey(fullState({ mode: "cocoder", cocoder: { ids: ["f1", "f2"], activeId: "gone" } })), "cocoder:f1");
});

test("当前模式不在列表里（default 态）→ 无锚点，不动", () => {
  const s = fullState({ mode: "default" });
  assert.equal(activeFlatTabKey(s), null);
  assert.deepEqual(planFlatTabStep(s, 1), { handled: false, tab: null });
});

// ── 模式内步进 ↔ 跨模式（同一个 index±1，没有分支）────────────────────────────

test("模式内还有下一格 → 留在本模式", () => {
  const s = fullState({ mode: "coplanner", coplanner: { ids: ["p1", "p2"], activeId: "p1" } });
  assert.deepEqual(planFlatTabStep(s, 1).tab, { mode: "coplanner", id: "p2", key: "coplanner:p2", placeholder: false });
});

test("已是本模式最后一格 → 跨到下一个模式的第一格", () => {
  const s = fullState({ mode: "coplanner", coplanner: { ids: ["p1", "p2"], activeId: "p2" } });
  assert.equal(planFlatTabStep(s, 1).tab.key, "cowriter:d1");
});

test("反向：本模式第一格再向左 → 跨到上一个模式的最后一格", () => {
  const s = fullState({ mode: "cowriter", cowriter: { ids: ["d1"], activeId: "d1" } });
  assert.equal(planFlatTabStep(s, -1).tab.key, "coplanner:p2");
});

test("跨模式会跳过整个不在 activeModes 里的模式", () => {
  const s = fullState({ activeModes: ["coplanner", "cobrowser"], mode: "coplanner", coplanner: { ids: ["p1"], activeId: "p1" } });
  assert.equal(planFlatTabStep(s, 1).tab.key, "cobrowser:w1");
});

// ── 两端夹死，不循环 ─────────────────────────────────────────────────────────

test("最右再向右 → 原地不动，且仍算 handled（不漏给编辑器）", () => {
  const s = fullState({ mode: "cobrowser", cobrowser: { ids: ["w1"], activeId: "w1" } });
  assert.deepEqual(planFlatTabStep(s, 1), { handled: true, tab: null });
});

test("最左再向左 → 原地不动，且仍算 handled", () => {
  const s = fullState({ mode: "coplanner", coplanner: { ids: ["p1", "p2"], activeId: "p1" } });
  assert.deepEqual(planFlatTabStep(s, -1), { handled: true, tab: null });
});

test("不循环：从最右一路向右按不到最左", () => {
  let state = fullState({ mode: "coplanner", coplanner: { ids: ["p1", "p2"], activeId: "p1" } });
  const visited = [activeFlatTabKey(state)];
  for (let i = 0; i < 20; i += 1) {
    const { tab } = planFlatTabStep(state, 1);
    if (!tab) break;
    visited.push(tab.key);
    state = { ...state, mode: tab.mode, [tab.mode]: { ...state[tab.mode], activeId: tab.id } };
  }
  assert.deepEqual(visited, [
    "coplanner:p1",
    "coplanner:p2",
    "cowriter:d1",
    "cocoder:f1",
    "cocoder:f2",
    "cobrowser:w1",
  ]);
});

test("单格列表：两个方向都夹死", () => {
  const s = { activeModes: ["cobrowser"], mode: "cobrowser", cobrowser: { ids: ["w1"], activeId: "w1" } };
  assert.deepEqual(planFlatTabStep(s, 1), { handled: true, tab: null });
  assert.deepEqual(planFlatTabStep(s, -1), { handled: true, tab: null });
});

// ── 角标序号 / ⌘⌃+N 直达 ─────────────────────────────────────────────────────

test("角标基数 = 该 mode 第一格在扁平列表里的下标", () => {
  const s = fullState();
  assert.equal(flatTabBaseIndex(s, "coplanner"), 0);
  assert.equal(flatTabBaseIndex(s, "cowriter"), 2);
  assert.equal(flatTabBaseIndex(s, "cocoder"), 3);
  assert.equal(flatTabBaseIndex(s, "cobrowser"), 5);
});

test("角标基数：mode 不在列表里 → -1", () => {
  assert.equal(flatTabBaseIndex(fullState({ activeModes: ["cowriter"], mode: "cowriter" }), "cocoder"), -1);
});

test("cobrowser 的基数与它自己有几个标签无关（它排在最后）", () => {
  const withTabs = fullState({ mode: "cobrowser" });
  const noTabs = fullState({ mode: "cobrowser", cobrowser: { ids: [], activeId: null } });
  assert.equal(flatTabBaseIndex(withTabs, "cobrowser"), flatTabBaseIndex(noTabs, "cobrowser"));
});

test("角标数字 = base + i + 1，封顶 9", () => {
  assert.equal(flatTabBadgeNumber(0, 0), 1);
  assert.equal(flatTabBadgeNumber(3, 1), 5);
  assert.equal(flatTabBadgeNumber(8, 0), FLAT_TAB_BADGE_MAX);
  assert.equal(flatTabBadgeNumber(9, 0), null, "第 10 格起没有快捷键，也就没有角标");
  assert.equal(flatTabBadgeNumber(-1, 0), null, "mode 不在列表里");
});

test("角标数字与 ⌘⌃+N 的落点是同一格（同源不漂移）", () => {
  const s = fullState();
  // cocoder 第 2 个文件：基数 3 → 角标 5 → 按 ⌘⌃+5 应落到它
  const badge = flatTabBadgeNumber(flatTabBaseIndex(s, "cocoder"), 1);
  assert.equal(badge, 5);
  assert.equal(planFlatTabJump(s, badge).tab.key, "cocoder:f2");
});

test("⌘⌃+N 跨模式落点", () => {
  const s = fullState({ mode: "coplanner" });
  assert.equal(planFlatTabJump(s, 3).tab.key, "cowriter:d1");
  assert.equal(planFlatTabJump(s, 6).tab.key, "cobrowser:w1");
});

test("⌘⌃+N 落在当前格上 → 不重复派发", () => {
  const s = fullState({ mode: "coplanner", coplanner: { ids: ["p1", "p2"], activeId: "p1" } });
  assert.deepEqual(planFlatTabJump(s, 1), { handled: true, tab: null });
});

test("⌘⌃+N 越界 → 吞键但不动", () => {
  const s = fullState(); // 共 6 格
  assert.deepEqual(planFlatTabJump(s, 7), { handled: true, tab: null });
});

test("⌘⌃+N 超出 1..9 或列表空 → 不归我们管", () => {
  assert.deepEqual(planFlatTabJump(fullState(), 0), { handled: false, tab: null });
  assert.deepEqual(planFlatTabJump(fullState(), 10), { handled: false, tab: null });
  assert.deepEqual(planFlatTabJump({ activeModes: [], mode: "default" }, 1), { handled: false, tab: null });
});

test('同类多实例：不同仓库、同名仓库、跨设备及同路径的不同 tab 类型不丢格', () => {
  const ids = [
    'device-a:/work/repo/README.md',
    gitTabKeyFor('device-a', '/work/repo'),
    gitTabKeyFor('device-a', '/other/repo'),
    gitTabKeyFor('device-b', '/work/repo'),
    lensTabKeyFor('device-a', '/work/repo'),
    lensPendingTabKeyFor('device-a', '/other/repo'),
  ];
  const state = {
    activeModes: WORKSPACE_FLAT_MODES,
    mode: 'default',
    coplanner: { ids: ['project'], activeId: 'project' },
    cowriter: { ids: ['doc'], activeId: 'doc' },
    cocoder: { ids, activeId: ids[0] },
    cobrowser: { ids: ['device-a:window-1'], activeId: 'device-a:window-1' },
  };
  const tabs = workspaceFlatTabs(state);
  assert.equal(tabs.length, 9);
  assert.equal(new Set(tabs.map(t => t.key)).size, 9);
  ids.forEach((id, index) => {
    const badge = flatTabBadgeNumber(flatTabBaseIndex(state, 'cocoder'), index);
    assert.equal(badge, index + 3);
    assert.equal(planFlatTabJump(state, badge).tab.id, id);
    const selected = { ...state, mode: 'cocoder', cocoder: { ids, activeId: id } };
    assert.equal(activeFlatTabKey(selected), flatTabKey('cocoder', id));
    assert.equal(planFlatTabStep(selected, 1).tab.key, tabs[index + 3].key);
  });
  assert.equal(planFlatTabJump(state, 9).tab.key, 'cobrowser:device-a:window-1');
  // Persistence round-trip must keep identities/order; no position-derived IDs.
  assert.deepEqual(workspaceFlatTabs(JSON.parse(JSON.stringify(state))), tabs);
  for (const id of ids.filter(id => id.startsWith('git:'))) {
    const parsed = parseGitTabKey(id);
    assert.equal(gitTabKeyFor(parsed.deviceId, parsed.path), id);
  }
  for (const id of ids.filter(id => id.startsWith('lens'))) {
    const parsed = parseLensTabKey(id);
    assert.equal((parsed.pending ? lensPendingTabKeyFor : lensTabKeyFor)(parsed.deviceId, parsed.path), id);
  }
});

test('单 Git 不跳号；重复回填同仓库仍复用一格，后续模式紧接编号', () => {
  const id = gitTabKeyFor('device-a', '/work/repo');
  const s = { activeModes: ['cocoder', 'cobrowser'], mode: 'cocoder',
    cocoder: { ids: [id, id], activeId: id },
    cobrowser: { ids: ['window-a', 'window-b'], activeId: 'window-a' } };
  assert.deepEqual(workspaceFlatTabs(s).map(t => t.id), [id, 'window-a', 'window-b']);
  assert.equal(flatTabBadgeNumber(flatTabBaseIndex(s, 'cocoder'), 0), 1);
  assert.equal(flatTabBaseIndex(s, 'cobrowser'), 1);
  assert.equal(planFlatTabJump(s, 2).tab.id, 'window-a');
});


test('number badge caps at 9 but adjacent arrows keep working past it, across all modes', () => {
  const s = fullState({ cocoder: { ids: Array.from({ length: 110 }, (_, i) => `f${i}`), activeId: 'f0' } });
  const tabs = workspaceFlatTabs(s);
  for (const [index, tab] of tabs.entries()) {
    const selected = { ...s, mode: tab.mode, [tab.mode]: { ...s[tab.mode], activeId: tab.id } };
    const badges = workspaceFlatTabBadges(selected);
    assert.equal(badges[index].number, index < FLAT_TAB_BADGE_MAX ? index + 1 : null, "超过 9 没有数字角标");
    assert.equal(badges[index].direction, null);
    for (const [direction, delta] of [['left', -1], ['right', 1]]) {
      // 箭头不受数字角标上限约束：哪怕序号超过 9，相邻格照样给箭头。
      const arrows = badges.filter(b => b.direction === direction);
      const target = planFlatTabStep(selected, delta).tab;
      assert.deepEqual(arrows.map(b => b.key), target ? [target.key] : []);
    }
    if (index > 0 && index < FLAT_TAB_BADGE_MAX) assert.equal(planFlatTabJump(s, index + 1).tab.key, tab.key);
  }
  assert.equal(flatTabBadgeNumber(99, 0), null, "超过 9 没有角标");
  for (const n of [0, -1, Infinity, NaN, 10]) {
    assert.equal(planFlatTabJump(s, n).handled, false, "超过 9 时数字键不归我们管，原样放行");
  }
});

test('single tab and missing anchor never have arrows', () => {
  const s = { mode: 'cowriter', cowriter: { ids: ['one'], activeId: 'one' } };
  assert.deepEqual(workspaceFlatTabBadges(s).map(b => b.direction), [null]);
  assert(workspaceFlatTabBadges(fullState({ mode: 'default' })).every(b => b.direction === null));
});

for (const [index, mode] of WORKSPACE_FLAT_MODES.entries()) {
  test(`mode step restores third tab in both directions: ${mode}`, () => {
    const state = fullState({ mode });
    for (const m of WORKSPACE_FLAT_MODES) state[m] = { ids: ['one', 'two', 'three'], activeId: 'three' };
    for (const delta of [-1, 1]) {
      const nextMode = WORKSPACE_FLAT_MODES[index + delta];
      const result = planWorkspaceModeStep(state, delta);
      assert.equal(result.handled, true);
      if (!nextMode) assert.equal(result.tab, null);
      else {
        assert.equal(result.tab.mode, nextMode);
        assert.equal(result.tab.id, 'three');
        assert.equal(planWorkspaceModeStep({ ...state, mode: nextMode }, -delta).tab.id, 'three');
      }
    }
  });
}
test('mode step uses first tab when memory is absent or closed', () => {
  for (const activeId of [null, '', 'closed']) {
    const state = fullState({ cowriter: { ids: ['first', 'second'], activeId } });
    assert.equal(planWorkspaceModeStep(state, 1).tab.id, 'first');
  }
});
test('mode step skips unopened modes and enters opened empty placeholders', () => {
  const state = fullState({ activeModes: ['coplanner', 'cocoder'], cocoder: { ids: [], activeId: null } });
  assert.deepEqual(planWorkspaceModeStep(state, 1).tab, { mode: 'cocoder', id: '', key: 'cocoder:', placeholder: true });
  assert.equal(planWorkspaceModeStep({ ...state, mode: 'cocoder' }, -1).tab.mode, 'coplanner');
  assert.equal(planWorkspaceModeStep({ ...state, mode: 'cocoder' }, 1).tab, null);
  assert.equal(planWorkspaceModeStep({ ...state, mode: 'default' }, 1).handled, false);
});
test('mode and flat tab navigation remain orthogonal', () => {
  const state = fullState();
  assert.equal(planFlatTabStep(state, 1).tab.id, 'p2');
  assert.equal(planWorkspaceModeStep(state, 1).tab.mode, 'cowriter');
  for (let n = 1; n <= workspaceFlatTabs(state).length; n++)
    assert.equal(planFlatTabJump(state, n).tab?.key || activeFlatTabKey(state), workspaceFlatTabs(state)[n - 1].key);
});

test('mode badges match reachable up/down destinations in all four modes', () => {
  for (const [index, mode] of WORKSPACE_FLAT_MODES.entries()) {
    const state = fullState({ mode });
    const expected = [];
    if (index > 0) expected.push({ mode: WORKSPACE_FLAT_MODES[index - 1], direction: 'up' });
    if (index < 3) expected.push({ mode: WORKSPACE_FLAT_MODES[index + 1], direction: 'down' });
    assert.deepEqual(workspaceModeBadges(state), expected);
    assert.equal(workspaceModeBadges(state).length, index === 0 || index === 3 ? 1 : 2,
      '只有相邻两个模式有角标，首尾只有一个');
    assert(!workspaceModeBadges(state).some(hint => hint.mode === mode), '当前模式绝不标');
    for (const hint of workspaceModeBadges(state)) {
      assert.equal(planWorkspaceModeStep(state, hint.direction === 'up' ? -1 : 1).tab.mode, hint.mode);
      assert.equal(hint.number, undefined);
    }
  }
});

test('mode badges skip unopened modes, include empty modes and retain current anchor', () => {
  assert.deepEqual(workspaceModeBadges({ mode: 'cowriter', activeModes: ['coplanner', 'cobrowser'] }), [
    { mode: 'coplanner', direction: 'up' }, { mode: 'cobrowser', direction: 'down' },
  ]);
  assert.deepEqual(workspaceModeBadges({ mode: 'coplanner', activeModes: ['cocoder'] }), [
    { mode: 'cocoder', direction: 'down' },
  ]);
});

test('mode badges disappear without reachable destinations', () => {
  for (const state of [undefined, {}, { mode: 'default', activeModes: WORKSPACE_FLAT_MODES },
    { mode: 'cowriter', activeModes: ['cowriter'] }, { mode: 'coplanner', activeModes: [] }]) {
    assert.deepEqual(workspaceModeBadges(state), []);
  }
});

test('所有打开模式组合：只返回当前的相邻可达模式，跳过未打开模式且不重复', () => {
  for (let mask = 0; mask < 16; mask++) {
    const activeModes = WORKSPACE_FLAT_MODES.filter((_, index) => mask & (1 << index));
    for (const mode of WORKSPACE_FLAT_MODES) {
      const reachable = WORKSPACE_FLAT_MODES.filter(m => m === mode || activeModes.includes(m));
      const index = reachable.indexOf(mode);
      const expected = [];
      if (index > 0) expected.push({ mode: reachable[index - 1], direction: 'up' });
      if (index < reachable.length - 1) expected.push({ mode: reachable[index + 1], direction: 'down' });
      const actual = workspaceModeBadges(fullState({ mode, activeModes }));
      assert.deepEqual(actual, expected);
      assert(actual.length <= 2);
      assert(!actual.some(hint => hint.mode === mode));
      assert.equal(new Set(actual.map(hint => hint.mode)).size, actual.length);
    }
  }
});


test('跨模式双箭头与实际左右落点一致：所有打开组合、首尾、中间、单格及空模式', () => {
  for (let mask = 0; mask < 16; mask++) {
    const activeModes = WORKSPACE_FLAT_MODES.filter((_, i) => mask & (1 << i));
    for (const count of [0, 1, 3]) for (const mode of WORKSPACE_FLAT_MODES) {
      const state = { activeModes, mode };
      for (const m of WORKSPACE_FLAT_MODES) state[m] = { ids: Array.from({ length: count }, (_, i) => `${m}-${i}`), activeId: null };
      for (const id of state[mode].ids.length ? state[mode].ids : ['']) {
        state[mode].activeId = id;
        const hints = workspaceModeShortcutBadges(state);
        assert.deepEqual(hints.map(({ tabDirection, ...hint }) => hint), workspaceModeBadges(state));
        for (const [delta, direction] of [[-1, 'left'], [1, 'right']]) {
          const target = planFlatTabStep(state, delta).tab;
          assert.deepEqual(hints.filter(h => h.tabDirection === direction).map(h => h.mode),
            target && target.mode !== mode ? [target.mode] : []);
          if (target && target.mode !== mode && count) assert.equal(target.id, `${target.mode}-${delta < 0 ? count - 1 : 0}`);
        }
        const flat = workspaceFlatTabBadges(state);
        for (const hint of hints.filter(h => h.tabDirection)) {
          const destination = flat.find(t => t.direction === hint.tabDirection);
          assert.equal(destination.mode, hint.mode);
          assert.equal(destination.number, flat.indexOf(destination) < 9 ? flat.indexOf(destination) + 1 : null);
        }
      }
    }
  }
});

test('双箭头指向同一模式但保持上下记忆与左右边界落点的区别', () => {
  const state = fullState({ mode: 'cowriter' });
  assert.equal(planWorkspaceModeStep(state, -1).tab.id, 'p1');
  assert.equal(planFlatTabStep(state, -1).tab.id, 'p2');
  assert.deepEqual(workspaceModeShortcutBadges(state), [
    { mode: 'coplanner', direction: 'up', tabDirection: 'left' },
    { mode: 'cocoder', direction: 'down', tabDirection: 'right' },
  ]);
});
