import test from "node:test";
import assert from "node:assert/strict";
import {
  MULTILINE_INNER_TO_LINE_RATIO,
  hasMultipleSlateParagraphs,
  resolveLineHeightPx,
  measureComposerMultilineFromBox,
  computeNextStackedLayoutState,
} from "./composerMultilineLayout.mjs";

test("hasMultipleSlateParagraphs detects multi-paragraph Slate documents structurally", () => {
  assert.equal(hasMultipleSlateParagraphs(null), false);
  assert.equal(hasMultipleSlateParagraphs([]), false);
  assert.equal(
    hasMultipleSlateParagraphs([{ type: "paragraph", children: [{ text: "single line" }] }]),
    false,
  );
  assert.equal(
    hasMultipleSlateParagraphs([
      { type: "paragraph", children: [{ text: "line 1" }] },
      { type: "paragraph", children: [{ text: "line 2" }] },
    ]),
    true,
  );
});

test("resolveLineHeightPx parses explicit px, falls back to fontSize*1.45, then default 22", () => {
  assert.equal(resolveLineHeightPx({ lineHeight: "22px", fontSize: "15px" }), 22);
  assert.equal(resolveLineHeightPx({ lineHeight: "21.75px", fontSize: "15px" }), 21.75);
  assert.equal(resolveLineHeightPx({ lineHeight: "normal", fontSize: "16px" }), 16 * 1.45);
  assert.equal(resolveLineHeightPx({ lineHeight: "normal", fontSize: "" }), 22);
  assert.equal(resolveLineHeightPx(null), 22);
});

test("measureComposerMultilineFromBox returns null when hidden/unlaid-out and accurate boolean when laid out", () => {
  // Hidden / display:none / content-visibility:auto skipped boxes must not poison state with false
  assert.equal(measureComposerMultilineFromBox({ inlineSize: 0, blockSize: 24 }), null);
  assert.equal(measureComposerMultilineFromBox({ inlineSize: 500, blockSize: 0 }), null);
  assert.equal(measureComposerMultilineFromBox({ inlineSize: 0, blockSize: 0 }), null);

  // Single-line (24px <= 22 * 1.48 = 32.56px)
  assert.equal(
    measureComposerMultilineFromBox({ inlineSize: 514, blockSize: 24, scrollInnerHeight: 24, lineHeightPx: 22 }),
    false,
  );

  // Wrapped 2-line (44px > 32.56px)
  assert.equal(
    measureComposerMultilineFromBox({ inlineSize: 514, blockSize: 44, scrollInnerHeight: 44, lineHeightPx: 22 }),
    true,
  );

  // Overflowing clamped container catches multiline via scrollInnerHeight
  assert.equal(
    measureComposerMultilineFromBox({ inlineSize: 514, blockSize: 24, scrollInnerHeight: 44, lineHeightPx: 22 }),
    true,
  );

  // Exact ratio boundary
  assert.equal(
    measureComposerMultilineFromBox({
      inlineSize: 514,
      blockSize: 22 * MULTILINE_INNER_TO_LINE_RATIO,
      lineHeightPx: 22,
    }),
    false,
  );
  assert.equal(
    measureComposerMultilineFromBox({
      inlineSize: 514,
      blockSize: 22 * MULTILINE_INNER_TO_LINE_RATIO + 0.5,
      lineHeightPx: 22,
    }),
    true,
  );
});

test("computeNextStackedLayoutState preserves hysteresis during editing and resets cleanly on clear, conversation switch, or document replace", () => {
  // 1. Empty -> single-line
  assert.deepEqual(
    computeNextStackedLayoutState({
      prevSticky: false,
      prevResetKey: "conv-1",
      prevReplaceEpoch: 0,
      isEmpty: true,
      isMultiline: false,
      resetKey: "conv-1",
      replaceEpoch: 0,
    }),
    { nextSticky: false, stacked: false, shouldReverifySingleLine: false },
  );

  // 2. Non-empty multiline -> stacked
  assert.deepEqual(
    computeNextStackedLayoutState({
      prevSticky: false,
      prevResetKey: "conv-1",
      prevReplaceEpoch: 0,
      isEmpty: false,
      isMultiline: true,
      resetKey: "conv-1",
      replaceEpoch: 0,
    }),
    { nextSticky: true, stacked: true, shouldReverifySingleLine: false },
  );

  // 3. Boundary hysteresis: stacked widens input so text refits on 1 line (isMultiline becomes false)
  //    Must remain stacked until cleared or replaced!
  assert.deepEqual(
    computeNextStackedLayoutState({
      prevSticky: true,
      prevResetKey: "conv-1",
      prevReplaceEpoch: 0,
      isEmpty: false,
      isMultiline: false,
      resetKey: "conv-1",
      replaceEpoch: 0,
    }),
    { nextSticky: true, stacked: true, shouldReverifySingleLine: false },
  );

  // 4. Welcome self-adoption ("" -> "conv-new") must NOT drop sticky
  assert.deepEqual(
    computeNextStackedLayoutState({
      prevSticky: true,
      prevResetKey: "",
      prevReplaceEpoch: 0,
      isEmpty: false,
      isMultiline: false,
      resetKey: "conv-new",
      replaceEpoch: 0,
    }),
    { nextSticky: true, stacked: true, shouldReverifySingleLine: false },
  );

  // 5. Real conversation switch ("conv-1" -> "conv-2") with short doc resets sticky & requests single-line reverify
  assert.deepEqual(
    computeNextStackedLayoutState({
      prevSticky: true,
      prevResetKey: "conv-1",
      prevReplaceEpoch: 0,
      isEmpty: false,
      isMultiline: false,
      resetKey: "conv-2",
      replaceEpoch: 0,
    }),
    { nextSticky: false, stacked: false, shouldReverifySingleLine: true },
  );

  // 6. Full-document replacement (replaceEpoch increments) from stacked to single-line doc resets sticky & requests reverify
  assert.deepEqual(
    computeNextStackedLayoutState({
      prevSticky: true,
      prevResetKey: "conv-1",
      prevReplaceEpoch: 1,
      isEmpty: false,
      isMultiline: false,
      resetKey: "conv-1",
      replaceEpoch: 2,
    }),
    { nextSticky: false, stacked: false, shouldReverifySingleLine: true },
  );

  // 7. Reverify pass (replaceEpoch unchanged): if boundary text wraps at W_single, flips back to stacked and terminates
  assert.deepEqual(
    computeNextStackedLayoutState({
      prevSticky: false,
      prevResetKey: "conv-1",
      prevReplaceEpoch: 2,
      isEmpty: false,
      isMultiline: true,
      resetKey: "conv-1",
      replaceEpoch: 2,
    }),
    { nextSticky: true, stacked: true, shouldReverifySingleLine: false },
  );

  // 8. Clear -> resets sticky cleanly
  assert.deepEqual(
    computeNextStackedLayoutState({
      prevSticky: true,
      prevResetKey: "conv-1",
      prevReplaceEpoch: 2,
      isEmpty: true,
      isMultiline: false,
      resetKey: "conv-1",
      replaceEpoch: 2,
    }),
    { nextSticky: false, stacked: false, shouldReverifySingleLine: false },
  );
});
