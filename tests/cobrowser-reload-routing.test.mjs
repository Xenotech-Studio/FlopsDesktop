import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { dispatchCobrowserReload } from "../src/utils/cobrowserReload.mjs";

test("local reload uses IPC once without touching the server relay", async () => {
  const calls = [];
  await dispatchCobrowserReload({
    browser: { command: async (...args) => calls.push(["ipc", ...args]) },
    conversationId: "conversation-a",
    localDeviceId: "mac-a",
    targetDeviceId: "mac-a",
    relay: async (...args) => calls.push(["relay", ...args]),
  });
  assert.deepEqual(calls, [["ipc", "navigate", { action: "reload", wait: false }, "conversation-a"]]);
});

test("remote hard reload stays on the existing relay and is issued once", async () => {
  const calls = [];
  await dispatchCobrowserReload({
    browser: { command: async (...args) => calls.push(["ipc", ...args]) },
    conversationId: "conversation-a",
    localDeviceId: "mac-a",
    targetDeviceId: "mac-b",
    relay: async (...args) => calls.push(["relay", ...args]),
    hard: true,
  });
  assert.deepEqual(calls, [["relay", "navigate", { action: "reload", wait: false, ignore_cache: true }]]);
});

test("local refresh never falls back to a network relay when IPC is unavailable", async () => {
  const calls = [];
  const result = await dispatchCobrowserReload({
    browser: null,
    conversationId: "conversation-a",
    localDeviceId: "mac-a",
    targetDeviceId: "mac-a",
    relay: async (...args) => calls.push(args),
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(result, { ok: false, error: "local_browser_unavailable" });
});

test("refresh button exposes immediate restrained pressed feedback", () => {
  const pane = readFileSync(new URL("../src/components/CobrowserPane.jsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/app.css", import.meta.url), "utf8");
  assert.match(pane, /setReloadPressed\(true\)/);
  assert.match(pane, /aria-pressed=\{reloadPressed \? "true" : "false"\}/);
  assert.match(css, /\.cobrowser-reload-btn\.is-pressed/);
  assert.match(css, /prefers-reduced-motion: reduce/);
});
