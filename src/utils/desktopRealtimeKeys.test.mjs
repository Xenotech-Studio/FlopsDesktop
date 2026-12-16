/**
 * Adversarial tests for Desktop real-time E2EE key & agent-profile cache isolation
 * (`FlopsDesktop/src/utils/desktopRealtimeKeys.js`).
 *
 * Exercises REAL AES-GCM `deriveKAgentFromBlob` and REAL module-global
 * `getCachedKAgent` / `clearCachedKAgent` without mocks hiding cache leaks.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { aesGcmEncrypt, bytesToBase64 } from "../flops-chat-ui/crypto/aes.js";
import { clearCachedKAgent, getCachedKAgent } from "../flops-chat-ui/crypto/agent.js";
import { createDesktopRealtimeKeyManager } from "./desktopRealtimeKeys.js";

function _makeKey(fillByte) {
  const k = new Uint8Array(32);
  for (let i = 0; i < 32; i++) k[i] = (fillByte + i) & 0xff;
  return k;
}

function _makeKAgentBlob(kAgentBytes, kUserBytes) {
  return bytesToBase64(aesGcmEncrypt(kAgentBytes, kUserBytes));
}

function _mockPubkeyFetch(pemByUrl) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    const pem = pemByUrl[url];
    if (!pem) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ pubkey_pem: pem }) };
  };
  return { fn, calls };
}

test("1. Cross-user isolation: switching users on SAME server and SAME boundAgentId clears K_agent & agentProfile caches", async () => {
  clearCachedKAgent();
  const kUserA = _makeKey(0x11);
  const kAgentA = _makeKey(0xaa);
  const blobA = _makeKAgentBlob(kAgentA, kUserA);

  const kUserB = _makeKey(0x22);
  const kAgentB = _makeKey(0xbb);
  const blobB = _makeKAgentBlob(kAgentB, kUserB);

  const wrappedLog = [];
  const mgr = createDesktopRealtimeKeyManager({
    wrapKAgentForWireFn: (bytes, pem) => {
      wrappedLog.push({ firstByte: bytes[0], pem });
      return `WIRE_${bytes[0]}_${pem}`;
    },
    wrapKConvForWireFn: (bytes, pem) => `CONV_${bytes[0]}_${pem}`,
  });

  const pubFetch = _mockPubkeyFetch({
    "https://srv1.test/api/transport/pubkey": "PEM_SRV1",
  });

  let profileCalls = 0;
  let currentProfile = { ok: true, agent_id: "default", encrypted: true, k_agent_blob: blobA };
  const coreApi = {
    getAgentProfile: async () => {
      profileCalls++;
      return currentProfile;
    },
  };

  // User A resolves encrypted agent "default"
  const resA = await mgr.resolveKeys({
    conversationId: "conv_a",
    encrypted: false,
    boundAgentId: "default",
    session: {
      user_id: "user_A",
      server_base_url: "https://srv1.test",
      k_user_base64: bytesToBase64(kUserA),
    },
    conversationList: [{ id: "conv_a", bound_agent_id: "default" }],
    coreApi,
    apiBase: "https://srv1.test/api",
    serverBaseUrl: "https://srv1.test",
    fetchFn: pubFetch.fn,
    getLocalKUserB64: () => "",
  });
  assert.equal(resA.kAgentWire, `WIRE_${kAgentA[0]}_PEM_SRV1`);
  assert.equal(profileCalls, 1);
  assert.deepEqual(getCachedKAgent("default"), kAgentA);

  // Switch to User B on SAME server with SAME boundAgentId="default" (WITHOUT calling logout first!)
  currentProfile = { ok: true, agent_id: "default", encrypted: true, k_agent_blob: blobB };
  const resB = await mgr.resolveKeys({
    conversationId: "conv_b",
    encrypted: false,
    boundAgentId: "default",
    session: {
      user_id: "user_B",
      server_base_url: "https://srv1.test",
      k_user_base64: bytesToBase64(kUserB),
    },
    conversationList: [{ id: "conv_b", bound_agent_id: "default" }],
    coreApi,
    apiBase: "https://srv1.test/api",
    serverBaseUrl: "https://srv1.test",
    fetchFn: pubFetch.fn,
    getLocalKUserB64: () => "",
  });

  // MUST NOT reuse User A's profile OR User A's K_agent!
  assert.equal(profileCalls, 2);
  assert.equal(resB.kAgentWire, `WIRE_${kAgentB[0]}_PEM_SRV1`);
  assert.deepEqual(getCachedKAgent("default"), kAgentB);
  assert.notEqual(resB.kAgentWire, resA.kAgentWire);

  // Switch to User C who does NOT have K_user unlocked -> MUST fail-closed (NEVER inherit User B's K_agent!)
  currentProfile = { ok: true, agent_id: "default", encrypted: true, k_agent_blob: blobB };
  await assert.rejects(
    () =>
      mgr.resolveKeys({
        conversationId: "conv_c",
        encrypted: false,
        boundAgentId: "default",
        session: {
          user_id: "user_C",
          server_base_url: "https://srv1.test",
          k_user_base64: "",
        },
        conversationList: [{ id: "conv_c", bound_agent_id: "default" }],
        coreApi,
        apiBase: "https://srv1.test/api",
        serverBaseUrl: "https://srv1.test",
        fetchFn: pubFetch.fn,
        getLocalKUserB64: () => "",
      }),
    (err) => err.code === "k_agent_required_or_invalid",
  );
  assert.equal(getCachedKAgent("default"), null);
});

test("2. Logout / resetAll clears K_agent, agentProfileCache, and transportPubkey", async () => {
  clearCachedKAgent();
  const kUser = _makeKey(0x33);
  const kAgent = _makeKey(0xcc);
  const blob = _makeKAgentBlob(kAgent, kUser);

  const mgr = createDesktopRealtimeKeyManager({
    wrapKAgentForWireFn: (bytes, pem) => `WIRE_${bytes[0]}_${pem}`,
    wrapKConvForWireFn: (bytes, pem) => `CONV_${bytes[0]}_${pem}`,
  });
  const pubFetch = _mockPubkeyFetch({
    "https://srv1.test/api/transport/pubkey": "PEM_1",
    "https://srv2.test/api/transport/pubkey": "PEM_2",
  });
  const coreApi = {
    getAgentProfile: async () => ({ ok: true, agent_id: "a1", encrypted: true, k_agent_blob: blob }),
  };

  await mgr.resolveKeys({
    conversationId: "c1",
    encrypted: false,
    boundAgentId: "a1",
    session: { user_id: "u1", server_base_url: "https://srv1.test", k_user_base64: bytesToBase64(kUser) },
    conversationList: [{ id: "c1", bound_agent_id: "a1" }],
    coreApi,
    apiBase: "https://srv1.test/api",
    serverBaseUrl: "https://srv1.test",
    fetchFn: pubFetch.fn,
    getLocalKUserB64: () => "",
  });
  assert.equal(mgr._getCacheSize(), 1);
  assert.ok(getCachedKAgent("a1") instanceof Uint8Array);

  // Logout via syncScope(authenticated: false)
  mgr.syncScope({ authenticated: false, serverBaseUrl: "", userId: "" });
  assert.equal(mgr._getCacheSize(), 0);
  assert.equal(getCachedKAgent("a1"), null);

  // Re-login on srv2 -> fetches new transport pubkey PEM_2
  const res2 = await mgr.resolveKeys({
    conversationId: "c2",
    encrypted: false,
    boundAgentId: "a1",
    session: { user_id: "u1", server_base_url: "https://srv2.test", k_user_base64: bytesToBase64(kUser) },
    conversationList: [{ id: "c2", bound_agent_id: "a1" }],
    coreApi,
    apiBase: "https://srv2.test/api",
    serverBaseUrl: "https://srv2.test",
    fetchFn: pubFetch.fn,
    getLocalKUserB64: () => "",
  });
  assert.equal(res2.kAgentWire, `WIRE_${kAgent[0]}_PEM_2`);
  assert.equal(pubFetch.calls.length, 2);
});

test("3. Fail-closed when getAgentProfile throws, returns error/ok=false, is missing, or scope changes mid-flight", async () => {
  clearCachedKAgent();
  const mgr = createDesktopRealtimeKeyManager();
  const session = { user_id: "u1", server_base_url: "https://srv1.test", k_user_base64: "" };

  // Case A: getAgentProfile throws network error -> MUST fail-closed (never treat as plaintext!)
  await assert.rejects(
    () =>
      mgr.resolveKeys({
        conversationId: "c_fail1",
        encrypted: false,
        boundAgentId: "agent_sec",
        session,
        conversationList: [{ id: "c_fail1", bound_agent_id: "agent_sec" }],
        coreApi: { getAgentProfile: async () => { throw new Error("IPC timeout"); } },
        apiBase: "https://srv1.test/api",
        serverBaseUrl: "https://srv1.test",
      }),
    (err) => err.code === "k_agent_required_or_invalid",
  );

  // Case B: getAgentProfile returns { ok: false, error: "unauthorized" } -> MUST fail-closed
  await assert.rejects(
    () =>
      mgr.resolveKeys({
        conversationId: "c_fail2",
        encrypted: false,
        boundAgentId: "agent_sec",
        session,
        conversationList: [{ id: "c_fail2", bound_agent_id: "agent_sec" }],
        coreApi: { getAgentProfile: async () => ({ ok: false, error: "unauthorized" }) },
        apiBase: "https://srv1.test/api",
        serverBaseUrl: "https://srv1.test",
      }),
    (err) => err.code === "k_agent_required_or_invalid",
  );

  // Case C: coreApi.getAgentProfile missing while boundAgentId has unknown encryption -> MUST fail-closed
  await assert.rejects(
    () =>
      mgr.resolveKeys({
        conversationId: "c_fail3",
        encrypted: false,
        boundAgentId: "agent_sec",
        session,
        conversationList: [{ id: "c_fail3", bound_agent_id: "agent_sec" }],
        coreApi: {},
        apiBase: "https://srv1.test/api",
        serverBaseUrl: "https://srv1.test",
      }),
    (err) => err.code === "k_agent_required_or_invalid",
  );

  // Case D: Logout happens mid-flight while getAgentProfile is awaiting -> rejects fail-closed and caches nothing
  let resolveProfile;
  const pMid = mgr.resolveKeys({
    conversationId: "c_mid",
    encrypted: false,
    boundAgentId: "agent_plain",
    session,
    conversationList: [{ id: "c_mid", bound_agent_id: "agent_plain" }],
    coreApi: { getAgentProfile: () => new Promise((r) => { resolveProfile = r; }) },
    apiBase: "https://srv1.test/api",
    serverBaseUrl: "https://srv1.test",
  });
  await new Promise((r) => setTimeout(r, 10));
  mgr.syncScope({ authenticated: false, serverBaseUrl: "", userId: "" });
  resolveProfile({ ok: true, agent_id: "agent_plain", encrypted: false });
  await assert.rejects(() => pMid, (err) => err.code === "k_agent_required_or_invalid");
  assert.equal(mgr._getCacheSize(), 0);
});
