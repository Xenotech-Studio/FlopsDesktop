import test from "node:test";
import assert from "node:assert/strict";
import {
  MID_GEN_SEND_MODE_ENTER_QUEUE,
  MID_GEN_SEND_MODE_ENTER_INTERJECT,
  MID_GEN_SEND_MODE_BOTH_INTERJECT,
  DEFAULT_MID_GEN_SEND_MODE,
  normalizeMidGenerationSendMode,
  resolveMidGenerationPrimaryAction,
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

test("unset default is enter_interject; explicit preferences are preserved", () => {
  assert.equal(DEFAULT_MID_GEN_SEND_MODE, MID_GEN_SEND_MODE_ENTER_INTERJECT);
  assert.equal(normalizeMidGenerationSendMode(undefined), MID_GEN_SEND_MODE_ENTER_INTERJECT);
  assert.equal(normalizeMidGenerationSendMode(null), MID_GEN_SEND_MODE_ENTER_INTERJECT);
  assert.equal(normalizeMidGenerationSendMode(MID_GEN_SEND_MODE_ENTER_QUEUE), MID_GEN_SEND_MODE_ENTER_QUEUE);
  assert.equal(normalizeMidGenerationSendMode(MID_GEN_SEND_MODE_ENTER_INTERJECT), MID_GEN_SEND_MODE_ENTER_INTERJECT);
  assert.equal(normalizeMidGenerationSendMode(MID_GEN_SEND_MODE_BOTH_INTERJECT), MID_GEN_SEND_MODE_BOTH_INTERJECT);
  assert.equal(resolveMidGenerationPrimaryAction(MID_GEN_SEND_MODE_BOTH_INTERJECT), "interject");
  assert.equal(resolveMidGenerationPrimaryAction(MID_GEN_SEND_MODE_ENTER_INTERJECT), "interject");
  assert.equal(resolveMidGenerationPrimaryAction(MID_GEN_SEND_MODE_ENTER_QUEUE), "queue");
});

test("default (unset) and explicit enter_interject: Enter interjects, Mac Cmd+Enter / Win Ctrl+Enter queues", () => {
  for (const mode of [undefined, MID_GEN_SEND_MODE_ENTER_INTERJECT]) {
    assert.deepEqual(
      resolveMidGenerationEnterAction(key(), { mode, platform: "darwin" }),
      { action: "interject", intent: "interject" },
    );
    assert.deepEqual(
      resolveMidGenerationEnterAction(key({ metaKey: true }), { mode, platform: "darwin" }),
      { action: "queue", intent: "queue" },
    );
    assert.deepEqual(
      resolveMidGenerationEnterAction(key(), { mode, platform: "win32" }),
      { action: "interject", intent: "interject" },
    );
    assert.deepEqual(
      resolveMidGenerationEnterAction(key({ ctrlKey: true }), { mode, platform: "win32" }),
      { action: "queue", intent: "queue" },
    );
    assert.deepEqual(
      resolveMidGenerationEnterAction(key({ altKey: true }), { mode, platform: "win32" }),
      { action: "queue", intent: "queue" },
    );
  }
  assert.equal(composerInterjectionKeyAction(key(), "darwin"), "trigger");
  assert.equal(composerInterjectionKeyAction(key({ repeat: true }), "darwin"), "consume");
  assert.equal(composerInterjectionKeyAction(key({ metaKey: true }), "darwin"), null);
  assert.equal(composerInterjectionKeyAction(key({ ctrlKey: true }), "win32"), null);
});

test("explicit enter_queue preserves Enter queue and Mac Cmd+Enter / Win Ctrl+Enter interject", () => {
  assert.deepEqual(
    resolveMidGenerationEnterAction(key(), { mode: MID_GEN_SEND_MODE_ENTER_QUEUE, platform: "darwin" }),
    { action: "queue", intent: "queue" },
  );
  assert.deepEqual(
    resolveMidGenerationEnterAction(key({ metaKey: true }), { mode: MID_GEN_SEND_MODE_ENTER_QUEUE, platform: "darwin" }),
    { action: "interject", intent: "interject" },
  );
  assert.deepEqual(
    resolveMidGenerationEnterAction(key({ ctrlKey: true }), { mode: MID_GEN_SEND_MODE_ENTER_QUEUE, platform: "win32" }),
    { action: "interject", intent: "interject" },
  );
  assert.deepEqual(
    resolveMidGenerationEnterAction(key({ altKey: true }), { mode: MID_GEN_SEND_MODE_ENTER_QUEUE, platform: "win32" }),
    { action: "interject", intent: "interject" },
  );
  assert.equal(composerInterjectionKeyAction(key({ ctrlKey: true }), "win32", MID_GEN_SEND_MODE_ENTER_QUEUE), "trigger");
  assert.equal(composerInterjectionKeyAction(key({ ctrlKey: true, repeat: true }), "win32", MID_GEN_SEND_MODE_ENTER_QUEUE), "consume");
  assert.equal(composerInterjectionKeyAction(key({ altKey: true, ctrlKey: true }), "win32", MID_GEN_SEND_MODE_ENTER_QUEUE), null);
});

test("both_interject makes Enter and Mac Cmd+Enter / Win+Linux Ctrl+Enter all interject without queuing", () => {
  const mode = MID_GEN_SEND_MODE_BOTH_INTERJECT;
  assert.deepEqual(
    resolveMidGenerationEnterAction(key(), { mode, platform: "darwin" }),
    { action: "interject", intent: "interject" },
  );
  assert.deepEqual(
    resolveMidGenerationEnterAction(key({ metaKey: true }), { mode, platform: "darwin" }),
    { action: "interject", intent: "interject" },
  );
  assert.deepEqual(
    resolveMidGenerationEnterAction(key(), { mode, platform: "win32" }),
    { action: "interject", intent: "interject" },
  );
  assert.deepEqual(
    resolveMidGenerationEnterAction(key({ ctrlKey: true }), { mode, platform: "win32" }),
    { action: "interject", intent: "interject" },
  );
  assert.deepEqual(
    resolveMidGenerationEnterAction(key({ ctrlKey: true }), { mode, platform: "linux" }),
    { action: "interject", intent: "interject" },
  );
  assert.equal(composerInterjectionKeyAction(key(), "darwin", mode), "trigger");
  assert.equal(composerInterjectionKeyAction(key({ metaKey: true }), "darwin", mode), "trigger");
  assert.equal(composerInterjectionKeyAction(key({ ctrlKey: true }), "win32", mode), "trigger");
  assert.equal(composerInterjectionKeyAction(key({ metaKey: true, repeat: true }), "darwin", mode), "consume");
  assert.equal(resolveMidGenerationEnterAction(key({ shiftKey: true }), { mode, platform: "darwin" }), null);
  assert.equal(resolveMidGenerationEnterAction(key({ isComposing: true }), { mode, platform: "darwin" }), null);
});

test("IME, Shift, and claimed app shortcuts never trigger queue or interject", () => {
  assert.equal(composerInterjectionKeyAction(key({ isComposing: true }), "darwin"), null);
  assert.equal(composerInterjectionKeyAction(key({ nativeEvent: { keyCode: 229 } }), "win32"), null);
  assert.equal(composerInterjectionKeyAction(key({ shiftKey: true }), "win32"), null);
  assert.equal(composerInterjectionKeyAction(key({ defaultPrevented: true }), "win32"), null);
  assert.equal(
    resolveMidGenerationEnterAction(key({ ctrlKey: true, isComposing: true }), { mode: MID_GEN_SEND_MODE_ENTER_QUEUE, platform: "win32" }),
    null,
  );
});
