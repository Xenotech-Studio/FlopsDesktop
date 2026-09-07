/**
 * 两层导航修饰键的单测。
 *
 * 最要紧的不是逐条命中，是最后那张**全组合矩阵**：任何一次按键最多命中一层。
 * 两层的判据一旦被谁改出重叠，那张表先红 —— 重叠的症状（按一下同时切了对话又切了 tab、
 * 或者角标亮着却没反应）在真机上很难一眼归因。
 *
 * 跑法（本仓没有 test runner，用 Node 自带的）：
 *   node --test src/utils/__tests__/navModifiers.test.js
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { isConversationNavModifier, isWorkspaceNavModifier } from "../navModifiers.js";

const MAC = { isMac: true };
const WIN = { isMac: false };

/** 造一个只带指定修饰键的假事件。 */
const ev = (...held) => ({
  metaKey: held.includes("meta"),
  ctrlKey: held.includes("ctrl"),
  altKey: held.includes("alt"),
  shiftKey: held.includes("shift"),
});

// ── 对话层：mac = ⌘，Windows = Alt ───────────────────────────────────────────

test("对话层 mac：裸 ⌘ 命中", () => {
  assert.equal(isConversationNavModifier(ev("meta"), MAC), true);
  assert.equal(isConversationNavModifier(ev("meta", "shift"), MAC), true, "Shift 不影响判定");
});

test("对话层 mac：⌃ 不是对话层（那是 Windows 的老写法，换键后不再认）", () => {
  assert.equal(isConversationNavModifier(ev("ctrl"), MAC), false);
});

test("对话层 mac：加 ⌃ 就变成工作区层，对话层必须落空", () => {
  assert.equal(isConversationNavModifier(ev("meta", "ctrl"), MAC), false);
});

test("对话层 Windows：裸 Alt 命中", () => {
  assert.equal(isConversationNavModifier(ev("alt"), WIN), true);
  assert.equal(isConversationNavModifier(ev("alt", "shift"), WIN), true, "Shift 不影响判定");
});

test("对话层 Windows：Ctrl 不再是对话层（这次换键的核心）", () => {
  assert.equal(isConversationNavModifier(ev("ctrl"), WIN), false);
});

test("对话层 Windows：加 Ctrl 就变成工作区层，对话层必须落空", () => {
  // 这一条同时挡住 AltGr：AltGr 会同时报 ctrl+alt，带 ctrl 就不算对话层，
  // 于是打字时的 AltGr+数字 不会误跳对话。
  assert.equal(isConversationNavModifier(ev("alt", "ctrl"), WIN), false);
});

test("对话层：两平台的组合互不串台", () => {
  assert.equal(isConversationNavModifier(ev("meta"), WIN), false, "mac 的 ⌘ 在 Windows 上不该命中");
  assert.equal(isConversationNavModifier(ev("alt"), MAC), false, "Windows 的 Alt 在 mac 上不该命中");
});

// ── 工作区层：mac = ⌘⌃，Windows = Ctrl+Alt ──────────────────────────────────

test("工作区层 mac：⌘+⌃ 命中", () => {
  assert.equal(isWorkspaceNavModifier(ev("meta", "ctrl"), MAC), true);
  assert.equal(isWorkspaceNavModifier(ev("meta", "ctrl", "shift"), MAC), true, "Shift 不影响判定");
});

test("工作区层 mac：只按其中一个、或多带 alt，都不算", () => {
  assert.equal(isWorkspaceNavModifier(ev("meta"), MAC), false);
  assert.equal(isWorkspaceNavModifier(ev("ctrl"), MAC), false);
  assert.equal(isWorkspaceNavModifier(ev("meta", "ctrl", "alt"), MAC), false);
});

test("工作区层 Windows：Ctrl+Alt 命中", () => {
  assert.equal(isWorkspaceNavModifier(ev("ctrl", "alt"), WIN), true);
});

test("工作区层 Windows：只按其中一个、或多带 meta，都不算", () => {
  assert.equal(isWorkspaceNavModifier(ev("ctrl"), WIN), false);
  assert.equal(isWorkspaceNavModifier(ev("alt"), WIN), false);
  assert.equal(isWorkspaceNavModifier(ev("ctrl", "alt", "meta"), WIN), false);
});

test("工作区层：两平台的组合互不串台", () => {
  assert.equal(isWorkspaceNavModifier(ev("meta", "ctrl"), WIN), false);
  assert.equal(isWorkspaceNavModifier(ev("ctrl", "alt"), MAC), false);
});

test("旧的 ⌘⇧ 组合两层都不认（上一次换键留下的回归护栏）", () => {
  assert.equal(isWorkspaceNavModifier(ev("meta", "shift"), MAC), false);
  assert.equal(isConversationNavModifier(ev("meta", "ctrl", "shift"), MAC), false);
});

test("空事件不崩", () => {
  for (const f of [isConversationNavModifier, isWorkspaceNavModifier]) {
    assert.equal(f(null), false);
    assert.equal(f(undefined), false);
  }
});

// ── 互斥矩阵（本文件的重点）──────────────────────────────────────────────────

test("全组合矩阵：任何一次按键最多命中一层", () => {
  const overlaps = [];
  for (const opts of [MAC, WIN]) {
    // meta / ctrl / alt / shift 的全部 16 种组合
    for (let bits = 0; bits < 16; bits += 1) {
      const e = {
        metaKey: !!(bits & 1),
        ctrlKey: !!(bits & 2),
        altKey: !!(bits & 4),
        shiftKey: !!(bits & 8),
      };
      if (isConversationNavModifier(e, opts) && isWorkspaceNavModifier(e, opts)) {
        overlaps.push({ isMac: opts.isMac, ...e });
      }
    }
  }
  assert.deepEqual(overlaps, [], "两层判据出现重叠，同一次按键会同时触发对话切换与工作区导航");
});

test("全组合矩阵：每个平台各自恰好有 2 种组合命中对话层、2 种命中工作区层", () => {
  // 2 = 该层的组合 × {带/不带 Shift}。数目对不上说明判据被放宽或收紧了。
  for (const opts of [MAC, WIN]) {
    let conv = 0;
    let ws = 0;
    for (let bits = 0; bits < 16; bits += 1) {
      const e = {
        metaKey: !!(bits & 1),
        ctrlKey: !!(bits & 2),
        altKey: !!(bits & 4),
        shiftKey: !!(bits & 8),
      };
      if (isConversationNavModifier(e, opts)) conv += 1;
      if (isWorkspaceNavModifier(e, opts)) ws += 1;
    }
    assert.equal(conv, 2, `对话层命中数不对（isMac=${opts.isMac}）`);
    assert.equal(ws, 2, `工作区层命中数不对（isMac=${opts.isMac}）`);
  }
});
