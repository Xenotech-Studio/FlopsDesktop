import test from "node:test";
import assert from "node:assert/strict";
import {
  MID_GEN_SEND_MODE_ENTER_QUEUE,
  MID_GEN_SEND_MODE_ENTER_INTERJECT,
  composerInterjectionKeyAction,
  resolveMidGenerationEnterAction,
} from "./composerInterjectionShortcut.mjs";

const key = (extra = {}) => ({
  key: "Enter",
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  repeat: false,
  defaultPrevented: false,
  ...extra,
});

test("Windows supports Ctrl+Enter and Alt+Enter compat and consumes held-key repeats once", () => {
  assert.equal(composerInterjectionKeyAction(key({ ctrlKey: true }), "win32"), "trigger");
  assert.equal(composerInterjectionKeyAction(key({ altKey: true }), "win32"), "trigger");
  assert.equal(composerInterjectionKeyAction(key({ ctrlKey: true, repeat: true }), "win32"), "consume");
  assert.equal(composerInterjectionKeyAction(key({ altKey: true, repeat: true }), "win32"), "consume");
  assert.equal(composerInterjectionKeyAction(key({ altKey: true, ctrlKey: true }), "win32"), null);
});

test("macOS Command+Enter and Linux Control+Enter work in both preference modes", () => {
  assert.deepEqual(
    resolveMidGenerationEnterAction(key(), { mode: MID_GEN_SEND_MODE_ENTER_QUEUE, platform: "darwin" }),
    { action: "queue", intent: "queue" },
  );
  assert.deepEqual(
    resolveMidGenerationEnterAction(key({ metaKey: true }), { mode: MID_GEN_SEND_MODE_ENTER_QUEUE, platform: "darwin" }),
    { action: "interject", intent: "interject" },
  );
  assert.deepEqual(
    resolveMidGenerationEnterAction(key(), { mode: MID_GEN_SEND_MODE_ENTER_INTERJECT, platform: "darwin" }),
    { action: "interject", intent: "interject" },
  );
  assert.deepEqual(
    resolveMidGenerationEnterAction(key({ metaKey: true }), { mode: MID_GEN_SEND_MODE_ENTER_INTERJECT, platform: "darwin" }),
    { action: "queue", intent: "queue" },
  );
  assert.deepEqual(
    resolveMidGenerationEnterAction(key({ ctrlKey: true }), { mode: MID_GEN_SEND_MODE_ENTER_INTERJECT, platform: "win32" }),
    { action: "queue", intent: "queue" },
  );
  assert.deepEqual(
    resolveMidGenerationEnterAction(key({ ctrlKey: true }), { mode: MID_GEN_SEND_MODE_ENTER_QUEUE, platform: "linux" }),
    { action: "interject", intent: "interject" },
  );
});

test("IME, Shift, and claimed app shortcuts never trigger queue or interject", () => {
  assert.equal(composerInterjectionKeyAction(key({ ctrlKey: true, isComposing: true }), "win32"), null);
  assert.equal(composerInterjectionKeyAction(key({ altKey: true, nativeEvent: { keyCode: 229 } }), "win32"), null);
  assert.equal(composerInterjectionKeyAction(key({ ctrlKey: true, shiftKey: true }), "win32"), null);
  assert.equal(composerInterjectionKeyAction(key({ ctrlKey: true, defaultPrevented: true }), "win32"), null);
  assert.equal(
    resolveMidGenerationEnterAction(key({ isComposing: true }), { mode: MID_GEN_SEND_MODE_ENTER_INTERJECT, platform: "darwin" }),
    null,
  );
});
