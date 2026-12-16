/**
 * Desktop-side realtime E2EE key & agent-profile cache manager.
 *
 * Security invariants:
 * - Partitions `agentProfileCache` by `(serverBaseUrl, userId, agentId)` and clears
 *   ALL in-memory `agentProfileCache`, `transportPubkey`, and module-global
 *   `K_agent`/`K_conv` caches on logout, userId change, or server switch.
 * - Fails CLOSED whenever a conversation has a `boundAgentId` whose encryption
 *   status cannot be reliably verified (`getAgentProfile` missing, throws, or
 *   returns `{ ok: false }` / invalid object), preventing mic/WS startup on an
 *   encrypted agent without `K_agent`.
 * - Never relaxes encryption or logs key material.
 */
import {
  base64ToBytes,
  clearCachedKAgent,
  clearCachedKConv,
  deriveKAgentFromBlob,
  getCachedKAgent,
  setCachedKAgent,
  wrapKAgentForWire,
  wrapKConvForWire,
} from "../flops-chat-ui/crypto/index.js";

function _norm(v) {
  return String(v || "").trim();
}

export function createDesktopRealtimeKeyManager({
  getCachedKAgentFn = getCachedKAgent,
  setCachedKAgentFn = setCachedKAgent,
  clearCachedKAgentFn = clearCachedKAgent,
  clearCachedKConvFn = clearCachedKConv,
  deriveKAgentFromBlobFn = deriveKAgentFromBlob,
  wrapKConvForWireFn = wrapKConvForWire,
  wrapKAgentForWireFn = wrapKAgentForWire,
} = {}) {
  let activeScope = "";
  let transportPubkey = { serverBaseUrl: "", pem: "" };
  const agentProfileCache = new Map();

  function _clearAllCaches() {
    agentProfileCache.clear();
    transportPubkey = { serverBaseUrl: "", pem: "" };
    try { clearCachedKAgentFn(); } catch { /* ignore */ }
    try { clearCachedKConvFn(); } catch { /* ignore */ }
  }

  function syncScope({ authenticated = false, serverBaseUrl = "", userId = "" } = {}) {
    const srv = _norm(serverBaseUrl).replace(/\/+$/, "");
    const uid = _norm(userId);
    const nextScope = authenticated && srv && uid ? `${srv}::${uid}` : "";
    if (!authenticated || !nextScope || activeScope !== nextScope) {
      const changed = activeScope !== nextScope || !authenticated;
      if (changed) {
        _clearAllCaches();
      }
      activeScope = nextScope;
    }
    return activeScope;
  }

  function resetAll() {
    activeScope = "";
    _clearAllCaches();
  }

  async function _fetchTransportPubkey({ apiBase, serverBaseUrl, fetchFn, getFetchInit }) {
    const srv = _norm(serverBaseUrl).replace(/\/+$/, "");
    if (transportPubkey.pem && transportPubkey.serverBaseUrl === srv) {
      return transportPubkey.pem;
    }
    if (typeof fetchFn !== "function") {
      const err = new Error("fetch is unavailable to retrieve transport public key");
      err.code = "k_conv_required_or_invalid";
      throw err;
    }
    const init = typeof getFetchInit === "function"
      ? getFetchInit({ method: "GET" })
      : { method: "GET" };
    const pubRes = await fetchFn(`${apiBase}/transport/pubkey`, init);
    if (!pubRes || !pubRes.ok) {
      const err = new Error("Failed to fetch server transport public key");
      err.code = "k_conv_required_or_invalid";
      throw err;
    }
    const pubJson = await pubRes.json();
    if (!pubJson?.pubkey_pem) {
      const err = new Error("Server transport public key missing");
      err.code = "k_conv_required_or_invalid";
      throw err;
    }
    transportPubkey = { serverBaseUrl: srv, pem: pubJson.pubkey_pem };
    return pubJson.pubkey_pem;
  }

  async function resolveKeys({
    conversationId,
    encrypted = false,
    boundAgentId = null,
    session = null,
    conversationList = [],
    coreApi = null,
    apiBase = "/api",
    serverBaseUrl = "",
    fetchFn = typeof fetch === "function" ? fetch : null,
    getFetchInit = null,
    getLocalKUserB64 = () => {
      try {
        return typeof window !== "undefined"
          ? window.localStorage?.getItem("flowuser_kUser") || ""
          : "";
      } catch {
        return "";
      }
    },
  }) {
    const srv = _norm(serverBaseUrl || session?.server_base_url).replace(/\/+$/, "");
    const uid = _norm(session?.user_id || session?.user?.id);
    const authenticated = Boolean(session && srv && uid);

    // Synchronously enforce scope isolation BEFORE reading any cache!
    syncScope({ authenticated, serverBaseUrl: srv, userId: uid });

    const targetCid = _norm(conversationId);
    const aid = _norm(boundAgentId);
    const isEnc = Boolean(encrypted);

    if (!isEnc && !aid) return null;

    if (!authenticated) {
      const err = new Error("User session is not authenticated for encrypted key resolution");
      err.code = isEnc ? "k_conv_required_or_invalid" : "k_agent_required_or_invalid";
      throw err;
    }

    const convForCheck = Array.isArray(conversationList)
      ? conversationList.find((c) => String(c?.id) === targetCid) || null
      : null;

    let agentProfile = convForCheck?.agent_profile || null;
    if (aid && (!agentProfile || typeof agentProfile.encrypted !== "boolean")) {
      const cacheKey = `${srv}::${uid}::${aid}`;
      if (agentProfileCache.has(cacheKey)) {
        agentProfile = agentProfileCache.get(cacheKey);
      } else {
        // Strict fail-closed: NEVER assume an unverified bound agent is plaintext!
        if (!coreApi || typeof coreApi.getAgentProfile !== "function") {
          const err = new Error("Unable to verify bound agent encryption status (getAgentProfile unavailable)");
          err.code = "k_agent_required_or_invalid";
          throw err;
        }
        let fetched;
        try {
          fetched = await coreApi.getAgentProfile({ agent_id: aid });
        } catch (fetchErr) {
          const err = new Error("Failed to verify bound agent profile encryption status");
          err.code = "k_agent_required_or_invalid";
          err.cause = fetchErr;
          throw err;
        }
        if (!fetched || typeof fetched !== "object" || fetched.ok === false || fetched.error) {
          const err = new Error("Invalid agent profile response while verifying encryption status");
          err.code = "k_agent_required_or_invalid";
          throw err;
        }
        // Re-check scope after await in case user switched accounts while profile request was in flight!
        if (activeScope !== `${srv}::${uid}`) {
          const err = new Error("Session scope changed during agent profile verification");
          err.code = "k_agent_required_or_invalid";
          throw err;
        }
        agentProfile = fetched;
        agentProfileCache.set(cacheKey, fetched);
      }
    }

    const hasEncryptedBoundAgent = Boolean(
      aid &&
      (convForCheck?.agent_encrypted ||
        agentProfile?.encrypted ||
        agentProfile?.k_agent_blob),
    );

    let kAgentBytes = null;
    if (hasEncryptedBoundAgent) {
      kAgentBytes = getCachedKAgentFn(aid);
      if (!kAgentBytes && agentProfile?.k_agent_blob) {
        let kUserBytes = null;
        try {
          const kUserB64 = _norm(session?.k_user_base64) || _norm(getLocalKUserB64());
          if (kUserB64) kUserBytes = base64ToBytes(kUserB64);
        } catch {
          kUserBytes = null;
        }
        if (kUserBytes) {
          try {
            kAgentBytes = deriveKAgentFromBlobFn(_norm(agentProfile.k_agent_blob), kUserBytes);
            setCachedKAgentFn(aid, kAgentBytes);
          } catch {
            kAgentBytes = null;
          }
        }
      }
      if (!kAgentBytes) {
        const err = new Error("Encrypted bound agent K_agent is unavailable in Desktop renderer");
        err.code = agentProfile?.k_agent_blob
          ? "k_agent_required_or_invalid"
          : "desktop_k_agent_ipc_unavailable";
        throw err;
      }
    }

    if (!isEnc && !kAgentBytes) return null;

    const pubkeyPem = await _fetchTransportPubkey({
      apiBase,
      serverBaseUrl: srv,
      fetchFn,
      getFetchInit,
    });
    if (activeScope !== `${srv}::${uid}`) {
      const err = new Error("Session scope changed during transport key fetch");
      err.code = isEnc ? "k_conv_required_or_invalid" : "k_agent_required_or_invalid";
      throw err;
    }

    let kConvBytes = null;
    let kConvWire = null;
    let kAgentWire = null;

    if (isEnc) {
      const getKConv =
        coreApi?.getConversationKConv ||
        (typeof window !== "undefined" ? window.flopsCore?.getConversationKConv : null);
      if (typeof getKConv !== "function") {
        const err = new Error("Encrypted conversation K_conv IPC is unavailable in Desktop Core");
        err.code = "k_conv_required_or_invalid";
        throw err;
      }
      const kconvRes = await getKConv({ conversation_id: targetCid });
      if (activeScope !== `${srv}::${uid}`) {
        const err = new Error("Session scope changed during K_conv fetch");
        err.code = "k_conv_required_or_invalid";
        throw err;
      }
      const kConvB64 = kconvRes?.k_conv_b64;
      const cidMatches =
        !kconvRes?.conversation_id || String(kconvRes.conversation_id) === targetCid;
      if (!kConvB64 || !cidMatches) {
        const err = new Error("Encrypted conversation K_conv is unavailable in Desktop Core");
        err.code = "k_conv_required_or_invalid";
        throw err;
      }
      kConvBytes = base64ToBytes(kConvB64);
      kConvWire = wrapKConvForWireFn(kConvBytes, pubkeyPem);
    }

    if (kAgentBytes) {
      kAgentWire = wrapKAgentForWireFn(kAgentBytes, pubkeyPem);
    }
    return { kConvBytes, kConvWire, kAgentWire };
  }

  return {
    syncScope,
    resetAll,
    resolveKeys,
    _getCacheSize: () => agentProfileCache.size,
    _getActiveScope: () => activeScope,
  };
}
