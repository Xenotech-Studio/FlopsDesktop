import test from "node:test";
import assert from "node:assert/strict";
import { composerInterjectionKeyAction } from "./composerInterjectionShortcut.mjs";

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

test("Windows uses exact Alt+Enter and consumes held-key repeats once", () => {
  assert.equal(composerInterjectionKeyAction(key({ altKey: true }), "win32"), "trigger");
  assert.equal(composerInterjectionKeyAction(key({ altKey: true, repeat: true }), "win32"), "consume");
  assert.equal(composerInterjectionKeyAction(key({ ctrlKey: true }), "win32"), null);
  assert.equal(composerInterjectionKeyAction(key({ altKey: true, ctrlKey: true }), "win32"), null);
});

test("macOS Command+Enter and existing Linux modifiers remain available", () => {
  assert.equal(composerInterjectionKeyAction(key({ metaKey: true }), "darwin"), "trigger");
  assert.equal(composerInterjectionKeyAction(key({ ctrlKey: true }), "linux"), "trigger");
  assert.equal(composerInterjectionKeyAction(key({ metaKey: true }), "linux"), "trigger");
});

test("IME, Shift, and claimed app shortcuts never interject", () => {
  assert.equal(composerInterjectionKeyAction(key({ altKey: true, isComposing: true }), "win32"), null);
  assert.equal(composerInterjectionKeyAction(key({ altKey: true, nativeEvent: { keyCode: 229 } }), "win32"), null);
  assert.equal(composerInterjectionKeyAction(key({ altKey: true, shiftKey: true }), "win32"), null);
  assert.equal(composerInterjectionKeyAction(key({ altKey: true, defaultPrevented: true }), "win32"), null);
});
