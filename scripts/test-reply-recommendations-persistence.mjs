import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { test } from "node:test";
import { decodeReplyRecommendations } from "../src/lib/decodeReplyRecommendations.js";
import { selectActiveRecommendations, resolveRecommendationMatch } from "../src/lib/replyRecommendationsState.js";
import { resolveReplySuggestionOptions, conversationResumeSuggestion } from "../src/lib/conversationResumeSuggestion.js";
import { resetResumeInbox, resumeInboxEvidence, updateResumeInbox } from "../src/lib/conversationResumeInbox.js";

if (!globalThis.crypto) {
  globalThis.crypto = webcrypto;
}

async function sealKConv(payload, keyBytes) {
  const iv = new Uint8Array(12);
  iv.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  const key = await globalThis.crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["encrypt"]);
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded));
  const combined = new Uint8Array(iv.length + ct.length);
  combined.set(iv, 0);
  combined.set(ct, iv.length);
  return Buffer.from(combined).toString("base64");
}

test("decodeReplyRecommendations accepts persistent ordinary and encrypted payloads beyond 10m and recovers legacy archived ciphertext", async () => {
  const key = new Uint8Array(32).fill(7);
  const wrongKey = new Uint8Array(32).fill(9);
  const pastTs = Math.floor(Date.now() / 1000) - 7200; // 2 hours ago (past old 10m TTL)

  // 1. New persistent ordinary payload survives even if compat expires_at is in the past or null.
  const ord = await decodeReplyRecommendations({
    conversation_id: "c1",
    run_id: "r1",
    assistant_msg_id: "m1",
    message_version: 1,
    persistent: true,
    expires_at: null,
    options: ["继续核对"],
  });
  assert.ok(ord);
  assert.equal(ord.persistent, true);
  assert.equal(ord.expires_at, null);
  assert.deepEqual(ord.options, ["继续核对"]);

  // 2. New persistent encrypted payload with compat expires_at matching inner payload.
  const compatExp = Math.floor(Date.now() / 1000) + 14 * 24 * 3600;
  const newInner = {
    conversation_id: "c1",
    run_id: "r2",
    assistant_msg_id: "m2",
    message_version: 1,
    persistent: true,
    expires_at: compatExp,
    options: ["加密新建议"],
  };
  const newCt = await sealKConv(newInner, key);
  const decNew = await decodeReplyRecommendations({
    conversation_id: "c1",
    run_id: "r2",
    assistant_msg_id: "m2",
    message_version: 1,
    persistent: true,
    expires_at: compatExp,
    ciphertext: newCt,
  }, async () => key);
  assert.ok(decNew);
  assert.equal(decNew.persistent, true);
  assert.equal(decNew.expires_at, null);
  assert.equal(decNew.encrypted, true);
  assert.deepEqual(decNew.options, ["加密新建议"]);

  // 3. Pre-patch legacy archived encrypted payload (inner expires_at in the past, NO inner persistent=true)
  //    MUST fail closed even if outer envelope sets persistent=true (prevents outer metadata upgrade).
  const legacyInner = {
    conversation_id: "c1",
    run_id: "r-old",
    assistant_msg_id: "m-old",
    message_version: 1,
    expires_at: pastTs,
    options: ["桌面客户端怎么更新？"],
  };
  const legacyCt = await sealKConv(legacyInner, key);
  assert.equal(
    await decodeReplyRecommendations({
      conversation_id: "c1",
      run_id: "r-old",
      assistant_msg_id: "m-old",
      message_version: 1,
      persistent: true,
      expires_at: null,
      ciphertext: legacyCt,
    }, async () => key),
    null,
  );

  // 3b. Genuine persistent encrypted payload past its 20-day compat window (outer expires_at=null,
  //     inner ciphertext authenticates persistent=true) MUST succeed!
  const agedPersistentInner = {
    conversation_id: "c1",
    run_id: "r-aged",
    assistant_msg_id: "m-aged",
    message_version: 1,
    persistent: true,
    expires_at: pastTs,
    options: ["超20天仍持久保留"],
  };
  const agedCt = await sealKConv(agedPersistentInner, key);
  const decAged = await decodeReplyRecommendations({
    conversation_id: "c1",
    run_id: "r-aged",
    assistant_msg_id: "m-aged",
    message_version: 1,
    persistent: true,
    expires_at: null,
    ciphertext: agedCt,
  }, async () => key);
  assert.ok(decAged);
  assert.equal(decAged.persistent, true);
  assert.equal(decAged.expires_at, null);
  assert.deepEqual(decAged.options, ["超20天仍持久保留"]);

  // 4. Security boundaries: wrong key, missing key, or tampered run_id/message_version/conversation_id MUST fail closed.
  assert.equal(
    await decodeReplyRecommendations({
      conversation_id: "c1", run_id: "r-aged", assistant_msg_id: "m-aged", message_version: 1,
      persistent: true, expires_at: null, ciphertext: agedCt,
    }, async () => wrongKey),
    null,
  );
  assert.equal(
    await decodeReplyRecommendations({
      conversation_id: "c1", run_id: "r-aged", assistant_msg_id: "m-aged", message_version: 1,
      persistent: true, expires_at: null, ciphertext: agedCt,
    }, async () => null),
    null,
  );
  assert.equal(
    await decodeReplyRecommendations({
      conversation_id: "c1", run_id: "r-other", assistant_msg_id: "m-aged", message_version: 1,
      persistent: true, expires_at: null, ciphertext: agedCt,
    }, async () => key),
    null,
  );
  assert.equal(
    await decodeReplyRecommendations({
      conversation_id: "c1", run_id: "r-aged", assistant_msg_id: "m-aged", message_version: 2,
      persistent: true, expires_at: null, ciphertext: agedCt,
    }, async () => key),
    null,
  );

  // 5. Legacy server (persistent not true) still enforces expires_at > now strictly.
  assert.equal(
    await decodeReplyRecommendations({
      conversation_id: "c1", run_id: "r-old", assistant_msg_id: "m-old", message_version: 1,
      expires_at: pastTs, ciphertext: legacyCt,
    }, async () => key),
    null,
  );
});

test("selectActiveRecommendations and 3-hour replacement keep persistent offers when background tasks are unknown and replace when confirmed idle >= 3h", () => {
  const now = Date.parse("2026-12-03T15:00:00Z");
  const active = selectActiveRecommendations({
    replyRecommendations: {
      conversation_id: "conv-1",
      run_id: "run-1",
      assistant_msg_id: "msg-1",
      message_version: 1,
      persistent: true,
      expires_at: null,
      encrypted: true,
      options: ["继续核对"],
    },
    protectedOfferState: null,
    panelId: "conv-1",
    protectedAccount: "srv:u1",
    resumeAccount: "srv:u1",
    eligible: true,
    now,
  });
  assert.ok(active);
  assert.equal(active.expiresAt, Number.POSITIVE_INFINITY);
  assert.deepEqual(active.options, ["继续核对"]);

  // Match succeeds even days later because expiresAt is Infinity.
  const matched = resolveRecommendationMatch({
    text: "继续核对",
    options: active.options,
    resumeText: null,
    resumeKey: null,
    recommendationKey: active.key,
    isResumeCurrent: () => false,
    dismissedKey: null,
    expiresAt: active.expiresAt,
    encrypted: true,
    isProtected: false,
    now: now + 30 * 24 * 3600 * 1000,
  });
  assert.ok(matched);

  // 3h+ elapsed, but inbox background-task inventory is UNKNOWN (incomplete snapshot) -> MUST NOT replace model options!
  const acct = "srv:u1";
  resetResumeInbox(acct);
  updateResumeInbox({ type: "inbox_snapshot", running: {}, tasks: {} }, acct); // missing cloud_tasks -> unknown
  const unknownEvidence = resumeInboxEvidence(acct, "conv-1");
  assert.equal(unknownEvidence, null);
  const resumeWhenUnknown = unknownEvidence ? conversationResumeSuggestion(now - 4 * 3600 * 1000, now)?.text : null;
  assert.deepEqual(resolveReplySuggestionOptions(resumeWhenUnknown, active.options), ["继续核对"]);

  // Background task IS running -> MUST NOT replace model options!
  updateResumeInbox({ type: "inbox_snapshot", running: {}, tasks: { "conv-1": ["bg-1"] }, cloud_tasks: {} }, acct);
  assert.equal(resumeInboxEvidence(acct, "conv-1"), null);
  assert.deepEqual(resolveReplySuggestionOptions(null, active.options), ["继续核对"]);

  // Confirmed idle (no background tasks) AND >= 3h elapsed -> replaces model options with resume suggestion ONLY!
  updateResumeInbox({ type: "task_status", conversation_id: "conv-1", task_id: "bg-1", status: "exited" }, acct);
  const idleEvidence = resumeInboxEvidence(acct, "conv-1");
  assert.ok(idleEvidence);
  const resumeText = conversationResumeSuggestion(now - 4 * 3600 * 1000, now)?.text;
  assert.equal(resumeText, "4 小时过去了，我们之前在聊什么来着？");
  assert.deepEqual(
    resolveReplySuggestionOptions(resumeText, active.options),
    ["4 小时过去了，我们之前在聊什么来着？"],
  );
  resetResumeInbox(null);
});

test("useReplyRecommendations keeps persistent results alive past 10m without scheduling an expiry timer and clamps long legacy timeouts", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const vm = await import("node:vm");
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const babel = require("@babel/core");

  function runHookFixture(loadResult) {
    const window = new EventTarget();
    const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const timers = new Map();
    let clock = 1_700_000_000_000;
    let serial = 0;
    let stateVal = null;
    const setStateCalls = [];
    const scheduledDelays = [];
    const react = {
      useState: initial => [stateVal ?? initial, next => { stateVal = typeof next === "function" ? next(stateVal) : next; setStateCalls.push(stateVal); }],
      useEffect: effect => { effect(); },
    };
    const source = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "../src/lib/useReplyRecommendations.js"),
      "utf8",
    );
    const code = babel.transformSync(source, {
      babelrc: false,
      configFile: false,
      presets: [["@babel/preset-env", { targets: { node: "current" } }]],
    }).code;
    const mod = { exports: {} };
    vm.runInNewContext(code, {
      exports: mod.exports,
      module: mod,
      window,
      document,
      navigator: { onLine: true },
      AbortController,
      Date: Object.assign(function (...a) { return new Date(...a); }, { now: () => clock }),
      Math,
      Number,
      Boolean,
      require: id => (id === "react" ? react : { hasReplyUpdateEvents: () => true }),
      setTimeout: (cb, delay) => {
        scheduledDelays.push(delay);
        timers.set(++serial, [clock + delay, cb]);
        return serial;
      },
      clearTimeout: id => timers.delete(id),
    });
    const refreshKey = {};
    const load = async () => loadResult;
    mod.exports.useReplyRecommendations({
      conversationId: "c1",
      assistantMessageId: "m1",
      runId: "r1",
      enabled: true,
      load,
      refreshKey,
    });
    return {
      scheduledDelays,
      timers,
      getState: () => stateVal,
      async advance(ms) {
        const until = clock + ms;
        await new Promise(r => setImmediate(r));
        for (;;) {
          const next = [...timers].sort((a, b) => a[1][0] - b[1][0])[0];
          if (!next || next[1][0] > until) break;
          timers.delete(next[0]);
          clock = next[1][0];
          next[1][1]();
          await new Promise(r => setImmediate(r));
        }
        clock = until;
      },
    };
  }

  // 1. Persistent result: only initial 40ms poll timer, ZERO expiry timer, stays populated past 10m and 30 days.
  const persistentFx = runHookFixture({
    conversation_id: "c1",
    assistant_msg_id: "m1",
    run_id: "r1",
    message_version: 1,
    persistent: true,
    expires_at: null,
    options: ["长期保留建议"],
  });
  await persistentFx.advance(40);
  assert.deepEqual(persistentFx.getState()?.result?.options, ["长期保留建议"]);
  assert.equal(persistentFx.timers.size, 0);
  await persistentFx.advance(30 * 24 * 3600 * 1000);
  assert.deepEqual(persistentFx.getState()?.result?.options, ["长期保留建议"]);

  // 2. Legacy finite expires_at > 24.85 days: clamped to <= 2_147_483_647ms, does NOT expire early, expires at deadline.
  const legacyDeadlineSec = 1_700_000_000 + 30 * 24 * 3600;
  const legacyFx = runHookFixture({
    conversation_id: "c1",
    assistant_msg_id: "m1",
    run_id: "r1",
    message_version: 1,
    persistent: false,
    expires_at: legacyDeadlineSec,
    options: ["旧服务端有限期建议"],
  });
  await legacyFx.advance(40);
  assert.deepEqual(legacyFx.getState()?.result?.options, ["旧服务端有限期建议"]);
  assert.ok(legacyFx.scheduledDelays.every(d => d <= 2_147_483_647));
  await legacyFx.advance(25 * 24 * 3600 * 1000);
  assert.deepEqual(legacyFx.getState()?.result?.options, ["旧服务端有限期建议"]);
  await legacyFx.advance(6 * 24 * 3600 * 1000);
  assert.equal(legacyFx.getState(), null);
});
