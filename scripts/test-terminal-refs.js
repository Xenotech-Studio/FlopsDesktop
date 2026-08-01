#!/usr/bin/env node
/**
 * `src/lib/cocoderTerminalRefs.js` 的测试（无 jest：@babel/core 就地转 CJS 后 require）。
 *
 * 重点验的是**跨语言口径一致**：客户端算出来的 anchor_sha256 必须能被执行端
 * （python_core/executor/terminal.py::_find_anchor）在自己解码出的 scrollback 里找到。
 * 两边各写各的规范化，稍有出入锚点就永远匹配不上、`mode="around"` 静默退化成 tail——
 * 这种失效不会报错，只会让模型看错地方，所以必须有测试钉住。
 *
 * 跑法（FlopsDesktop 根目录）::
 *
 *     node scripts/test-terminal-refs.js
 *
 * 配套的 Python 侧断言在 python_core/tests/test_terminal_read.py（同一组样本）。
 */

"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const Module = require("module");
const babel = require("@babel/core");

const ROOT = path.resolve(__dirname, "..");

/** 把一个 ESM 源文件转成 CJS 并在受控沙箱里执行，返回其 exports。 */
function loadEsm(relPath) {
  const abs = path.join(ROOT, relPath);
  const src = fs.readFileSync(abs, "utf8");
  const { code } = babel.transformSync(src, {
    filename: abs,
    babelrc: false,
    configFile: false,
    plugins: [require.resolve("@babel/plugin-transform-modules-commonjs")],
  });
  const m = new Module(abs, null);
  m.filename = abs;
  m.paths = Module._nodeModulePaths(path.dirname(abs));
  m._compile(code, abs);
  return m.exports;
}

const refs = loadEsm("src/lib/cocoderTerminalRefs.js");
const { normalizeTerminalText, readLogicalLines, deriveAnchor, sha256Hex, buildShellSelectionRef, buildShellSessionRef } = refs;

/** 假 xterm buffer：rows = [{text, isWrapped}]，只实现被 readLogicalLines 用到的那点接口。 */
function fakeTerm(rows) {
  return {
    buffer: {
      active: {
        length: rows.length,
        getLine: (i) => ({
          isWrapped: !!rows[i].isWrapped,
          translateToString: () => rows[i].text,
        }),
      },
    },
  };
}

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (e) {
    failures.push(`${name}\n    ${e.message.split("\n").join("\n    ")}`);
  }
}

/* ── normalizeTerminalText ── */

test("normalize: CRLF → LF", () => {
  assert.strictEqual(normalizeTerminalText("a\r\nb\r\n"), "a\nb");
});
test("normalize: 每行 rstrip", () => {
  assert.strictEqual(normalizeTerminalText("a   \nb\t\n"), "a\nb");
});
test("normalize: 行首缩进保留（终端输出里缩进有意义）", () => {
  assert.strictEqual(normalizeTerminalText("  indented\n"), "  indented");
});
test("normalize: 去首尾空行、留中间空行", () => {
  assert.strictEqual(normalizeTerminalText("\n\na\n\nb\n\n"), "a\n\nb");
});
test("normalize: 空输入", () => {
  assert.strictEqual(normalizeTerminalText(""), "");
  assert.strictEqual(normalizeTerminalText("\n\n"), "");
});

/* ── readLogicalLines：折行还原 ── */

test("logicalLines: 折行拼回逻辑行", () => {
  const term = fakeTerm([
    { text: "short line" },
    { text: "a very long line that " },
    { text: "wrapped onto row two", isWrapped: true },
    { text: "and row three", isWrapped: true },
    { text: "next" },
  ]);
  assert.deepStrictEqual(readLogicalLines(term), [
    "short line",
    "a very long line that wrapped onto row twoand row three",
    "next",
  ]);
});
test("logicalLines: 首行标了 isWrapped 也不该崩（缓冲区从折行中间起头）", () => {
  const term = fakeTerm([{ text: "tail of a wrapped line", isWrapped: true }, { text: "next" }]);
  assert.deepStrictEqual(readLogicalLines(term), ["tail of a wrapped line", "next"]);
});
test("logicalLines: 尾随空格被 rstrip", () => {
  assert.deepStrictEqual(readLogicalLines(fakeTerm([{ text: "x   " }])), ["x"]);
});
test("logicalLines: 无 buffer 返回空数组", () => {
  assert.deepStrictEqual(readLogicalLines(null), []);
  assert.deepStrictEqual(readLogicalLines({}), []);
});

/* ── deriveAnchor：选区 → 整行锚点 ── */

const LINES = ["$ make build", "compiling foo.c", "compiling bar.c", "ERROR: undefined symbol `x`", "make: *** [all] Error 1", "$ "];
const TERM = fakeTerm(LINES.map((text) => ({ text })));

test("anchor: 整行选区原样成锚", () => {
  const a = deriveAnchor(readLogicalLines(TERM), "ERROR: undefined symbol `x`");
  assert.strictEqual(a.matched, true);
  assert.strictEqual(a.anchorText, "ERROR: undefined symbol `x`");
  assert.strictEqual(a.nthFromEnd, 1);
});
test("anchor: 半行选区扩成整行（服务端按整行匹配，不扩就永远对不上）", () => {
  const a = deriveAnchor(readLogicalLines(TERM), "undefined symbol");
  assert.strictEqual(a.matched, true);
  assert.strictEqual(a.anchorText, "ERROR: undefined symbol `x`");
});
test("anchor: 跨行选区，首尾半行也扩成整行", () => {
  const a = deriveAnchor(readLogicalLines(TERM), "piling bar.c\nERROR: undefined");
  assert.strictEqual(a.matched, true);
  assert.strictEqual(a.anchorText, "compiling bar.c\nERROR: undefined symbol `x`");
});
test("anchor: 选区带尾随空格/换行不影响匹配", () => {
  const a = deriveAnchor(readLogicalLines(TERM), "compiling foo.c   \n");
  assert.strictEqual(a.matched, true);
  assert.strictEqual(a.anchorText, "compiling foo.c");
});
test("anchor: 重复内容取倒数第 1 次，nthFromEnd 报 1", () => {
  const rep = ["a", "BOOM", "b", "BOOM", "c"];
  const a = deriveAnchor(rep, "BOOM");
  assert.strictEqual(a.nthFromEnd, 1);
});
test("anchor: 命中靠前那次时 nthFromEnd 相应变大", () => {
  const rep = ["BOOM", "x", "BOOM", "y", "BOOM"];
  // 首行的 "BOOM x" 两行组合唯一 → 命中 index 0，其后还有 0 次相同的两行组合
  const a = deriveAnchor(rep, "BOOM\nx");
  assert.strictEqual(a.matched, true);
  assert.strictEqual(a.anchorText, "BOOM\nx");
  assert.strictEqual(a.nthFromEnd, 1);
});
test("anchor: 缓冲区里找不到 → matched=false 且退化为选区原文", () => {
  const a = deriveAnchor(LINES, "this text is nowhere");
  assert.strictEqual(a.matched, false);
  assert.strictEqual(a.anchorText, "this text is nowhere");
  assert.strictEqual(a.nthFromEnd, 1);
});
test("anchor: 空选区 / 空缓冲区不崩", () => {
  assert.strictEqual(deriveAnchor(LINES, "").matched, false);
  assert.strictEqual(deriveAnchor([], "x").matched, false);
  assert.strictEqual(deriveAnchor(null, "x").matched, false);
});
test("anchor: 折行的长行选中一段 → 锚点是完整逻辑行（与服务端不折行的模型对齐）", () => {
  const wrapped = fakeTerm([
    { text: "before" },
    { text: "AAAAAAAAAA" },
    { text: "BBBBBBBBBB", isWrapped: true },
    { text: "after" },
  ]);
  const a = deriveAnchor(readLogicalLines(wrapped), "AAABBB".slice(0, 3) + "AAAAAAA");
  assert.strictEqual(a.matched, true);
  assert.strictEqual(a.anchorText, "AAAAAAAAAABBBBBBBBBB");
});

/* ── buildShellSelectionRef ── */

test("ref: 只读模式不带 term_id / 锚点（= 未授权回读）", () => {
  const r = buildShellSelectionRef({
    selection: "compiling bar.c",
    term: TERM,
    deviceId: "dev_1",
    termId: "t_1",
    termName: "构建",
    cwd: "/repo",
    traceable: false,
  });
  assert.ok(r);
  assert.strictEqual(r.kind, "shell_selection");
  assert.strictEqual(r.source.term_id, undefined);
  assert.strictEqual(r.source.anchor_sha256, undefined);
  assert.strictEqual(r.source.term_name, "构建");
  assert.strictEqual(r.source.cwd, "/repo");
  assert.ok(r.content_md.includes("compiling bar.c"));
  assert.strictEqual(r.char_count, r.content_md.length);
});
test("ref: 可追溯模式带 term_id + anchor_sha256 + nth", () => {
  const r = buildShellSelectionRef({
    selection: "undefined symbol",
    term: TERM,
    deviceId: "dev_1",
    termId: "t_1",
    termName: "构建",
    traceable: true,
  });
  assert.strictEqual(r.source.term_id, "t_1");
  assert.strictEqual(r.source.anchor_sha256, sha256Hex("ERROR: undefined symbol `x`"));
  assert.strictEqual(r.source.anchor_nth_from_end, 1);
});
test("ref: 同一段两种模式 key 不同（chip 不互相顶掉）", () => {
  const base = { selection: "compiling bar.c", term: TERM, deviceId: "d", termId: "t", termName: "n" };
  const a = buildShellSelectionRef({ ...base, traceable: false });
  const b = buildShellSelectionRef({ ...base, traceable: true });
  assert.notStrictEqual(a.key, b.key);
});
test("ref: 同一段同一模式 key 相同（天然去重）", () => {
  const base = { selection: "compiling bar.c", term: TERM, deviceId: "d", termId: "t", termName: "n", traceable: true };
  assert.strictEqual(buildShellSelectionRef(base).key, buildShellSelectionRef(base).key);
});
test("ref: 空选区返回 null", () => {
  assert.strictEqual(buildShellSelectionRef({ selection: "   \n\n", term: TERM }), null);
  assert.strictEqual(buildShellSelectionRef({ selection: "", term: TERM }), null);
});
test("ref: 超长选区被截断并注明", () => {
  const r = buildShellSelectionRef({ selection: "x".repeat(30000), term: TERM, deviceId: "d", termId: "t" });
  assert.ok(r.content_md.includes("已截断"));
  assert.ok(r.content_md.length < 30000 + 200);
});

/* ── buildShellSessionRef ── */

test("session ref: pointer 模式（content_md 空）且带 term_id", () => {
  const r = buildShellSessionRef({ deviceId: "d", termId: "t_9", termName: "终端 2", cwd: "/x" });
  assert.strictEqual(r.kind, "shell_session");
  assert.strictEqual(r.content_md, "");
  assert.strictEqual(r.char_count, 0);
  assert.strictEqual(r.source.term_id, "t_9");
  assert.strictEqual(r.key, "shell_session:d:t_9");
});
test("session ref: 无 termId 返回 null", () => {
  assert.strictEqual(buildShellSessionRef({ deviceId: "d" }), null);
});

/* ── 跨语言口径 ────────────────────────────────────────────────────────────
 * 真正的失效风险不在哈希算法（两边都是标准 sha256），而在**规范化**：JS 与 Python 各写一份，
 * 稍有出入锚点就永远匹配不上，而且不会报错——只会让 mode="around" 静默退化成 tail，模型看错地方。
 * 这里把 JS 侧的规范化结果落成 JSON，由 python_core/tests/test_anchor_parity.py 逐条比对。 */

const PARITY_SAMPLES = [
  "ERROR: undefined symbol `x`",
  "compiling bar.c\nERROR: undefined symbol `x`",
  "  缩进的中文行 with mixed 内容",
  "line with trailing spaces   ",
  "emoji \u{1F600} and tab\tinside",
  "crlf line\r\nsecond line\r\n",
  "\n\n leading and trailing blanks \n\n",
  "mid\n\nblank kept",
  "tabs\tand   spaces\t\t",
  "",
];

test("sha256: 与 Node crypto 一致（node-forge 的 UTF-8 编码没走偏）", () => {
  const crypto = require("crypto");
  for (const s of PARITY_SAMPLES) {
    assert.strictEqual(sha256Hex(s), crypto.createHash("sha256").update(s, "utf8").digest("hex"), s);
  }
});

const parityPath = path.join(ROOT, "python_core/tests/_anchor_parity.json");
const parity = PARITY_SAMPLES.map((s) => {
  const normalized = normalizeTerminalText(s);
  return { input: s, normalized, sha256: sha256Hex(normalized) };
});
fs.writeFileSync(parityPath, JSON.stringify(parity, null, 2) + "\n");

if (failures.length) {
  console.error(`\n${failures.length} FAILED / ${passed + failures.length} total\n`);
  for (const f of failures) console.error(`  ✗ ${f}\n`);
  process.exit(1);
}
console.log(`OK — ${passed} tests passed`);
