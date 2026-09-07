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
  flatTabKey,
  workspaceFlatTabs,
  activeFlatTabKey,
  planFlatTabStep,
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
