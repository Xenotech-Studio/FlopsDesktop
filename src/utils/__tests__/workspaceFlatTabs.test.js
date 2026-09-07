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
  flatTabKey,
  workspaceFlatTabs,
  activeFlatTabKey,
  planFlatTabStep,
  planFlatTabJump,
  flatTabBaseIndex,
  flatTabBadgeNumber,
  isWorkspaceNavModifier,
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

// ── 工作区修饰键：mac = ⌘+⌃，其它平台 = Ctrl+Alt ──────────────────────────────

const MAC = { isMac: true };
const WIN = { isMac: false };
/** 造一个只带指定修饰键的假事件。 */
const ev = (...held) => ({
  metaKey: held.includes("meta"),
  ctrlKey: held.includes("ctrl"),
  altKey: held.includes("alt"),
  shiftKey: held.includes("shift"),
});

test("mac：⌘+⌃ 命中", () => {
  assert.equal(isWorkspaceNavModifier(ev("meta", "ctrl"), MAC), true);
});

test("mac：只按其中一个都不算", () => {
  assert.equal(isWorkspaceNavModifier(ev("meta"), MAC), false);
  assert.equal(isWorkspaceNavModifier(ev("ctrl"), MAC), false);
});

test("mac：加了 alt 不算（避免误吃更长的组合键）", () => {
  assert.equal(isWorkspaceNavModifier(ev("meta", "ctrl", "alt"), MAC), false);
});

test("mac：Shift 不影响判定（工作区层已经不看 Shift 了）", () => {
  assert.equal(isWorkspaceNavModifier(ev("meta", "ctrl", "shift"), MAC), true);
});

test("非 mac：Ctrl+Alt 命中", () => {
  assert.equal(isWorkspaceNavModifier(ev("ctrl", "alt"), WIN), true);
});

test("非 mac：只按其中一个都不算", () => {
  assert.equal(isWorkspaceNavModifier(ev("ctrl"), WIN), false);
  assert.equal(isWorkspaceNavModifier(ev("alt"), WIN), false);
});

test("非 mac：加了 meta 不算", () => {
  assert.equal(isWorkspaceNavModifier(ev("ctrl", "alt", "meta"), WIN), false);
});

test("两个平台的组合互不串台", () => {
  assert.equal(isWorkspaceNavModifier(ev("meta", "ctrl"), WIN), false, "mac 的组合在 Windows 上不该命中");
  assert.equal(isWorkspaceNavModifier(ev("ctrl", "alt"), MAC), false, "Windows 的组合在 mac 上不该命中");
});

test("旧的 ⌘⇧ 组合不再命中（这次换键的核心）", () => {
  assert.equal(isWorkspaceNavModifier(ev("meta", "shift"), MAC), false);
  assert.equal(isWorkspaceNavModifier(ev("ctrl", "shift"), WIN), false);
});

test("裸 ⌘（对话层）不会被工作区层抢走", () => {
  assert.equal(isWorkspaceNavModifier(ev("meta"), MAC), false);
  assert.equal(isWorkspaceNavModifier(ev("ctrl"), WIN), false);
});

test("空事件不崩", () => {
  assert.equal(isWorkspaceNavModifier(null), false);
  assert.equal(isWorkspaceNavModifier(undefined), false);
});
