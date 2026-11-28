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

import { isConversationNavModifier, isWorkspaceNavModifier, parseMacModeStepKey, parseNavDigit } from "../navModifiers.js";

const MAC = { isMac: true };
const WIN = { isMac: false };

/** 造一个只带指定修饰键的假事件。 */
const ev = (...held) => ({
  metaKey: held.includes("meta"),
  ctrlKey: held.includes("ctrl"),
  altKey: held.includes("alt"),
  shiftKey: held.includes("shift"),
});

for (const [label, opts, primary] of [["mac", MAC, "meta"], ["Windows/Linux", WIN, "alt"]]) {
  test(`${label}：单主修饰键为对话层，加 Shift 为工作区层`, () => {
    assert.equal(isConversationNavModifier(ev(primary), opts), true);
    assert.equal(isWorkspaceNavModifier(ev(primary), opts), false);
    assert.equal(isConversationNavModifier(ev(primary, "shift"), opts), false);
    assert.equal(isWorkspaceNavModifier(ev(primary, "shift"), opts), true);
  });
  test(`${label}：旧 Control 组合、AltGr、多余修饰键均不导航`, () => {
    for (const held of [[primary, "ctrl"], [primary, "ctrl", "shift"], ["meta", "alt", "shift"], ["shift"], []]) {
      assert.equal(isConversationNavModifier(ev(...held), opts), false);
      assert.equal(isWorkspaceNavModifier(ev(...held), opts), false);
    }
  });
}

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

test("全组合矩阵：每个平台各自恰好有 1 种组合命中对话层、1 种命中工作区层", () => {
  // 两层各自只接受一组精确修饰键；Shift 决定层级。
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
    assert.equal(conv, 1, `对话层命中数不对（isMac=${opts.isMac}）`);
    assert.equal(ws, 1, `工作区层命中数不对（isMac=${opts.isMac}）`);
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
  assert.equal(parseMacModeStepKey(null, MAC), 0);
});

test("Mac 工作区模式切键按物理 Comma/Period 识别，独立于输入法字符；非 Mac 恒为 0", () => {
  for (const key of [",", "<", "≤", "，", "《", "Dead"]) {
    assert.equal(parseMacModeStepKey({ code: "Comma", key }, MAC), -1);
    assert.equal(parseMacModeStepKey({ code: "Comma", key }, WIN), 0);
  }
  for (const key of [".", ">", "≥", "。", "》", "Dead"]) {
    assert.equal(parseMacModeStepKey({ code: "Period", key }, MAC), 1);
    assert.equal(parseMacModeStepKey({ code: "Period", key }, WIN), 0);
  }
  assert.equal(parseMacModeStepKey({ code: "ArrowUp", key: "ArrowUp" }, MAC), 0);
  assert.equal(parseMacModeStepKey({ code: "ArrowDown", key: "ArrowDown" }, MAC), 0);
});
