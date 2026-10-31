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

import { isConversationNavModifier, isWorkspaceNavModifier, parseNavDigit, createWorkspaceNumberInput } from "../navModifiers.js";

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

// ── 数字键解析（主键盘数字排 + 数字小键盘）────────────────────────────────────

/** 造一个按键事件；code 与 key 分开给，正是为了测两者不一致的那些情况。 */
const keyEv = (code, key) => ({ code, key });

test("主键盘数字排：Digit1..Digit9", () => {
  for (let n = 1; n <= 9; n += 1) {
    assert.equal(parseNavDigit(keyEv(`Digit${n}`, String(n))), n);
  }
});

test("数字小键盘：Numpad1..Numpad9", () => {
  for (let n = 1; n <= 9; n += 1) {
    assert.equal(parseNavDigit(keyEv(`Numpad${n}`, String(n))), n);
  }
});

test("NumLock 关掉时小键盘照样认（这正是不能只看 e.key 的原因）", () => {
  // NumLock off 时浏览器给的 key 是这些导航名，只看 key 就整个小键盘失效。
  assert.equal(parseNavDigit(keyEv("Numpad1", "End")), 1);
  assert.equal(parseNavDigit(keyEv("Numpad2", "ArrowDown")), 2);
  assert.equal(parseNavDigit(keyEv("Numpad3", "PageDown")), 3);
  assert.equal(parseNavDigit(keyEv("Numpad5", "Clear")), 5);
  assert.equal(parseNavDigit(keyEv("Numpad9", "PageUp")), 9);
});

test("带修饰键导致 e.key 变成符号时，仍按 code 认", () => {
  // mac 上 ⇧1 是 "!"；某些布局下 Alt+数字 也会变成别的字符。
  assert.equal(parseNavDigit(keyEv("Digit1", "!")), 1);
  assert.equal(parseNavDigit(keyEv("Digit4", "$")), 4);
});

test("0 与 Numpad0 不是导航数字（角标只到 9，没有第 0 格）", () => {
  assert.equal(parseNavDigit(keyEv("Digit0", "0")), null);
  assert.equal(parseNavDigit(keyEv("Numpad0", "0")), null);
});

test("非数字键一律 null", () => {
  assert.equal(parseNavDigit(keyEv("KeyA", "a")), null);
  assert.equal(parseNavDigit(keyEv("ArrowLeft", "ArrowLeft")), null);
  assert.equal(parseNavDigit(keyEv("NumpadAdd", "+")), null);
  assert.equal(parseNavDigit(keyEv("F1", "F1")), null);
});

test("没有 code 时回退看 e.key，但必须整个就是一位 1-9", () => {
  assert.equal(parseNavDigit(keyEv("", "7")), 7, "非常规键盘报不出 code 时的兜底");
  assert.equal(parseNavDigit(keyEv(undefined, "7")), 7);
  // 裸 parseInt 会把这些当成 1，必须挡住
  assert.equal(parseNavDigit(keyEv("", "1abc")), null);
  assert.equal(parseNavDigit(keyEv("", "12")), null);
  assert.equal(parseNavDigit(keyEv("", " 1")), null);
  assert.equal(parseNavDigit(keyEv("", "0")), null);
});

test("空事件不崩", () => {
  assert.equal(parseNavDigit(null), null);
  assert.equal(parseNavDigit(undefined), null);
  assert.equal(parseNavDigit({}), null);
});


test('workspace zero-prefix input preserves immediate digits, supports numpad and cancellation', () => {
  let time = 0;
  const jumps = [];
  const input = createWorkspaceNumberInput(n => jumps.push(n), () => time);
  const digit = n => input.handle({ code: `Digit${n}` });
  for (let n = 1; n <= 9; n++) digit(n);
  assert.deepEqual(jumps, [1,2,3,4,5,6,7,8,9]);
  digit(0); digit(1); input.handle({ code: 'Numpad0', key: 'Insert' });
  assert.equal(jumps.at(-1), 9);
  assert(input.handle({ key: 'Enter' }));
  assert.equal(jumps.at(-1), 10);
  digit(0); digit(1); digit(0); digit(5); input.handle({ key: 'Enter' });
  assert.equal(jumps.at(-1), 105);
  for (const cancel of [() => input.reset(), () => input.handle({ key: 'Escape' }),
    () => input.handle({ key: 'ArrowRight' }), () => { time += 2001; }]) {
    const count = jumps.length;
    digit(0); digit(1); cancel();
    assert.equal(input.handle({ key: 'Enter' }), false);
    assert.equal(jumps.length, count);
  }
  digit(0); input.handle({ code: 'Digit1', repeat: true }); digit(2); input.handle({ key: 'Enter' });
  assert.equal(jumps.at(-1), 2);
  digit(0); input.handle({ key: 'Enter' });
  assert.equal(parseNavDigit({ code: 'Numpad0', key: 'Insert' }, { includeZero: true }), 0);
  assert.equal(parseNavDigit({ code: 'Digit0' }), null);
});
