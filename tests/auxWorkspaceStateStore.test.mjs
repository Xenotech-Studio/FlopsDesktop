import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const store = require("../main/auxWorkspaceStateStore.js");
const restore = require("../main/auxWorkspaceRestore.js");

const {
  STORAGE_KINDS,
  ITEM_VERDICT,
  HOME_URL,
  buildAuxScopeKey,
  deriveMigratedLegacySharedTabId,
  readAuxWorkspaceStore,
  readAuxScopeWindows,
  writeAuxScopeWindows,
  classifyRuntimeItemForPersistence,
  buildScopeSnapshotFromRuntime,
  evaluatePersistedItemAuthority,
  reconcilePersistedAuxWindows,
  resolveAuxWindowCreationGeometry,
  computeDisplayChangeAdjustment,
} = store;

const { fetchConversationAuthority, createAuxWorkspaceSessionController } = restore;

function makeTempStateFile(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `flops-aux-store-unit-${label}-`));
  return path.join(dir, store.AUX_WORKSPACE_STATE_FILENAME);
}

test("scopeKey isolates accounts, servers, and device IDs", () => {
  const a1 = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com/", userId: "u1", deviceId: "d1" });
  const a1Norm = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "u1", deviceId: "d1" });
  const a2 = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "u2", deviceId: "d1" });
  const d2 = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "u1", deviceId: "d2" });
  const srv2 = buildAuxScopeKey({ serverBaseUrl: "https://staging.example.com", userId: "u1", deviceId: "d1" });

  assert.equal(a1, a1Norm);
  assert.notEqual(a1, a2);
  assert.notEqual(a1, d2);
  assert.notEqual(a1, srv2);
  assert.equal(buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "", deviceId: "d1" }), "");
  assert.equal(buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "u1", deviceId: "" }), "");
});

test("classifyRuntimeItemForPersistence: B4 unsynced_local_page, N2 unknown generation=0, privacy & unsupported rejection", () => {
  // 1. shared_v2 website tab — URL & title stripped; unknown generation stays 0 (N2: never forged to 1!)
  const sharedUnknownGen = classifyRuntimeItemForPersistence(
    { kind: "cobrowser", itemId: "inst-1111222233334444", ownerConversationId: "conv-1", url: "https://secret.example.com?token=abc", title: "Private Doc" },
    {
      id: "inst-1111222233334444",
      ownerConversationId: "conv-1",
      sharedTabId: "stab-aaaa1111bbbb2222cccc3333",
      sharedGeneration: 0,
      instanceId: "stab-aaaa1111bbbb2222cccc3333:inst-1111222233334444",
      url: "https://secret.example.com?token=abc",
      title: "Private Doc",
    },
  );
  assert.equal(sharedUnknownGen.storageKind, STORAGE_KINDS.SHARED_V2);
  assert.equal(sharedUnknownGen.sharedGeneration, 0, "N2: unknown generation must stay 0, never forged to 1");
  assert.equal("url" in sharedUnknownGen, false);
  assert.equal("title" in sharedUnknownGen, false);

  // 2. Pure local blank newtab -> local_newtab
  const localNewtab = classifyRuntimeItemForPersistence(
    { kind: "cobrowser", itemId: "newtab-1122334455667788", ownerConversationId: "conv-1", url: HOME_URL },
    { id: "newtab-1122334455667788", ownerConversationId: "conv-1", special: "newtab", url: HOME_URL, metaSyncedAt: 0 },
  );
  assert.equal(localNewtab.storageKind, STORAGE_KINDS.LOCAL_NEWTAB);

  // 3. Server-ACKed legacy v1 tab -> legacy_v1 (no URL written)
  const legacyV1 = classifyRuntimeItemForPersistence(
    { kind: "cobrowser", itemId: "win-abcdef0123456789", ownerConversationId: "conv-1", url: "https://example.org" },
    { id: "win-abcdef0123456789", ownerConversationId: "conv-1", url: "https://example.org", metaSyncedAt: 1735000000000 },
  );
  assert.equal(legacyV1.storageKind, STORAGE_KINDS.LEGACY_V1);
  assert.equal("url" in legacyV1, false);
  assert.equal("localUrl" in legacyV1, false);

  // 4. B4: Unsynced ordinary http(s) webpage (metaSyncedAt=0, !sharedTabId) -> unsynced_local_page (NOT legacy_v1!)
  const unsynced = classifyRuntimeItemForPersistence(
    { kind: "cobrowser", itemId: "win-9988aabb5544ccdd", ownerConversationId: "conv-1", url: "https://docs.example.com/guide" },
    { id: "win-9988aabb5544ccdd", ownerConversationId: "conv-1", url: "https://docs.example.com/guide", metaSyncedAt: 0 },
  );
  assert.equal(unsynced.storageKind, STORAGE_KINDS.UNSYNCED_LOCAL_PAGE);
  assert.equal(unsynced.localUrl, "https://docs.example.com/guide");

  // 4b. Unsynced page with sensitive OAuth/token query param or embedded credentials -> rejected for privacy!
  assert.equal(
    classifyRuntimeItemForPersistence(
      { kind: "cobrowser", itemId: "win-9988aabb5544ccde", ownerConversationId: "conv-1" },
      { id: "win-9988aabb5544ccde", ownerConversationId: "conv-1", url: "https://auth.example.com/cb?code=secret123", metaSyncedAt: 0 },
    ),
    null,
  );
  assert.equal(
    classifyRuntimeItemForPersistence(
      { kind: "cobrowser", itemId: "win-9988aabb5544ccdf", ownerConversationId: "conv-1" },
      { id: "win-9988aabb5544ccdf", ownerConversationId: "conv-1", url: "https://user:pass@example.com/", metaSyncedAt: 0 },
    ),
    null,
  );

  // 5. Reject private, management, unsupported kinds, __global__, revoked, legacy win-N, explicit localOnly website
  assert.equal(
    classifyRuntimeItemForPersistence(
      { kind: "cobrowser", itemId: "win-abcdef0123456789", ownerConversationId: "conv-1" },
      { id: "win-abcdef0123456789", ownerConversationId: "conv-1", isPrivate: true, url: "https://private.example" },
    ),
    null,
  );
  assert.equal(
    classifyRuntimeItemForPersistence(
      { kind: "cobrowser", itemId: "win-abcdef0123456789", ownerConversationId: "conv-1" },
      { id: "win-abcdef0123456789", ownerConversationId: "conv-1", url: "flops://passwords" },
    ),
    null,
  );
  assert.equal(classifyRuntimeItemForPersistence({ kind: "cocoder", itemId: "term-1", ownerConversationId: "conv-1" }, null), null);
  assert.equal(classifyRuntimeItemForPersistence({ kind: "cowriter", itemId: "doc-1", ownerConversationId: "conv-1" }, null), null);
  assert.equal(
    classifyRuntimeItemForPersistence(
      { kind: "cobrowser", itemId: "win-abcdef0123456789", ownerConversationId: "__global__" },
      { id: "win-abcdef0123456789", ownerConversationId: "__global__", url: "https://example.com" },
    ),
    null,
  );
  assert.equal(
    classifyRuntimeItemForPersistence(
      { kind: "cobrowser", itemId: "win-abcdef0123456789", ownerConversationId: "conv-1" },
      { id: "win-abcdef0123456789", ownerConversationId: "conv-1", iconScopeRevoked: true, url: "https://example.com" },
    ),
    null,
  );
  assert.equal(
    classifyRuntimeItemForPersistence(
      { kind: "cobrowser", itemId: "win-12", ownerConversationId: "conv-1" },
      { id: "win-12", ownerConversationId: "conv-1", url: "https://example.com", metaSyncedAt: 100 },
    ),
    null,
  );
  assert.equal(
    classifyRuntimeItemForPersistence(
      { kind: "cobrowser", itemId: "win-abcdef0123456789", ownerConversationId: "conv-1" },
      { id: "win-abcdef0123456789", ownerConversationId: "conv-1", localOnly: true, url: "https://secret-local.example" },
    ),
    null,
  );
});

test("N1 disk hardening: 0o600 permissions, cross-window dedupe, oversized/corrupt guard, and future schema protection", () => {
  const filePath = makeTempStateFile("disk");
  const scopeA = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "alice", deviceId: "mac-1" });
  const scopeB = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "bob", deviceId: "mac-1" });

  // Duplicate stab-1 across two different windows -> B3 cross-window dedupe keeps only the first!
  const dupWin1 = {
    slotId: "aux-1",
    bounds: { x: 100, y: 120, width: 960, height: 700 },
    convOrder: ["conv-a"],
    lastVisibleConvId: "conv-a",
    conversations: {
      "conv-a": {
        activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-1" },
        items: [
          {
            kind: "cobrowser",
            storageKind: STORAGE_KINDS.SHARED_V2,
            ownerConversationId: "conv-a",
            sharedTabId: "stab-1",
            sharedGeneration: 1,
            url: "https://should-never-be-written.example/?secret=xyz",
          },
        ],
      },
    },
  };
  const dupWin2 = { ...dupWin1, slotId: "aux-2" };

  assert.equal(writeAuxScopeWindows(filePath, scopeA, [dupWin1, dupWin2]), true);
  if (process.platform !== "win32") {
    const mode = fs.statSync(filePath).mode & 0o777;
    assert.equal(mode, 0o600, "N1: persisted state file must have 0o600 permissions");
  }
  const rawDisk = fs.readFileSync(filePath, "utf8");
  assert.equal(rawDisk.includes("should-never-be-written"), false);
  const loadedA = readAuxScopeWindows(filePath, scopeA);
  assert.equal(loadedA.length, 1, "B3: duplicate sharedTabId across windows must be deduped");
  assert.equal(readAuxScopeWindows(filePath, scopeB).length, 0);

  // Corrupt JSON
  const corruptPath = makeTempStateFile("corrupt");
  fs.writeFileSync(corruptPath, "{not-valid-json", "utf8");
  assert.equal(readAuxWorkspaceStore(corruptPath).corrupted, true);

  // Future schema version is NOT clobbered
  const futurePath = makeTempStateFile("future");
  const futureRaw = JSON.stringify({ version: 99, scopes: { [scopeA]: { windows: [] } } });
  fs.writeFileSync(futurePath, futureRaw, "utf8");
  assert.equal(writeAuxScopeWindows(futurePath, scopeA, [dupWin1]), false);
  assert.equal(fs.readFileSync(futurePath, "utf8"), futureRaw);
});

test("N5 CRITICAL: non-authoritative HTTP 200 empty list (unpatched server swallowing Redis errors) NEVER deletes persisted records", () => {
  const persisted = [
    {
      slotId: "aux-n5",
      bounds: { x: 100, y: 100, width: 900, height: 700 },
      convOrder: ["conv-1"],
      lastVisibleConvId: "conv-1",
      conversations: {
        "conv-1": {
          activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-1" },
          items: [
            { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-1", sharedTabId: "stab-1", sharedGeneration: 1 },
          ],
        },
      },
    },
  ];

  // Unpatched server: HTTP 200 shared_tabs: [] WITHOUT authoritative: true
  const nonAuthRes = reconcilePersistedAuxWindows({
    persistedWindows: persisted,
    deviceId: "mac-local",
    convChecksById: new Map([
      [
        "conv-1",
        {
          meta: { status: "alive" },
          sharedTabs: { status: "ok", rows: [], authoritative: false },
          windows: { status: "ok", rows: [], authoritative: false },
        },
      ],
    ]),
  });
  assert.equal(nonAuthRes.windowsToRestore.length, 0, "must not open window without confirmation");
  assert.equal(nonAuthRes.prunedWindowSlotIds.length, 0, "N5: MUST NOT prune window on non-authoritative 200 []");
  assert.equal(nonAuthRes.pendingWindows.length, 1, "N5: MUST retain pending window");
  assert.equal(nonAuthRes.nextPersistedWindows.length, 1, "N5: MUST retain disk record");
  assert.equal(nonAuthRes.summary.unverifiedAbsenceCount, 1);

  // Patched server: HTTP 200 shared_tabs: [] WITH authoritative: true -> CONFIRMED_CLOSED & pruned!
  const authRes = reconcilePersistedAuxWindows({
    persistedWindows: persisted,
    deviceId: "mac-local",
    convChecksById: new Map([
      [
        "conv-1",
        {
          meta: { status: "alive" },
          sharedTabs: { status: "ok", rows: [], authoritative: true },
          windows: { status: "ok", rows: [], authoritative: true },
        },
      ],
    ]),
  });
  assert.equal(authRes.windowsToRestore.length, 0);
  assert.deepEqual(authRes.prunedWindowSlotIds, ["aux-n5"]);
  assert.equal(authRes.pendingWindows.length, 0);
  assert.equal(authRes.nextPersistedWindows.length, 0);
});

test("B4: consumed local_newtab does NOT resurrect; unsynced_local_page survives absence on authoritative server", () => {
  const convCheck = {
    meta: { status: "alive" },
    sharedTabs: { status: "ok", rows: [], authoritative: true },
    windows: { status: "ok", rows: [], authoritative: true },
  };

  // Consumed local_newtab -> CONFIRMED_CLOSED (must NOT resurrect!)
  const consumed = evaluatePersistedItemAuthority(
    { kind: "cobrowser", storageKind: STORAGE_KINDS.LOCAL_NEWTAB, ownerConversationId: "c1", itemId: "newtab-aaaabbbbccccdddd", isNewtab: true },
    { deviceId: "mac-local", convCheck, consumedNewtabIds: new Set(["newtab-aaaabbbbccccdddd"]) },
  );
  assert.equal(consumed.verdict, ITEM_VERDICT.CONFIRMED_CLOSED);
  assert.equal(consumed.reason, "local_newtab_consumed");

  // Unconsumed local_newtab -> CONFIRMED_ALIVE
  const unconsumed = evaluatePersistedItemAuthority(
    { kind: "cobrowser", storageKind: STORAGE_KINDS.LOCAL_NEWTAB, ownerConversationId: "c1", itemId: "newtab-1111222233334444", isNewtab: true },
    { deviceId: "mac-local", convCheck, consumedNewtabIds: new Set(["newtab-aaaabbbbccccdddd"]) },
  );
  assert.equal(unconsumed.verdict, ITEM_VERDICT.CONFIRMED_ALIVE);

  // Unsynced ordinary webpage -> CONFIRMED_ALIVE even though server lists are empty (never synced before quit!)
  const unsyncedAlive = evaluatePersistedItemAuthority(
    { kind: "cobrowser", storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE, ownerConversationId: "c1", itemId: "win-1122334455667788", localUrl: "https://example.org/draft-page" },
    { deviceId: "mac-local", convCheck },
  );
  assert.equal(unsyncedAlive.verdict, ITEM_VERDICT.CONFIRMED_ALIVE);
  assert.equal(unsyncedAlive.resolvedItem.url, "https://example.org/draft-page");

  // N2: shared_v2 with unknown generation (0) matches server generation 2 without false stale eviction!
  const unknownGenMatch = evaluatePersistedItemAuthority(
    { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "c1", sharedTabId: "stab-g2", sharedGeneration: 0 },
    {
      deviceId: "mac-local",
      convCheck: {
        meta: { status: "alive" },
        sharedTabs: {
          status: "ok",
          authoritative: true,
          rows: [
            {
              shared_tab_id: "stab-g2",
              generation: 2,
              canonical_url: "https://gen2.example.com",
              canonical_revision: 1,
              instances: [{ device_id: "mac-local", instance_id: "stab-g2:inst-22222222" }],
            },
          ],
        },
      },
    },
  );
  assert.equal(unknownGenMatch.verdict, ITEM_VERDICT.CONFIRMED_ALIVE);
  assert.equal(unknownGenMatch.resolvedItem.sharedGeneration, 2);
});

test("N3: mixed [shared_v2, local_newtab] conversation defers atomically on /shared_tabs 503 without scrambling order or active item", () => {
  const persisted = [
    {
      slotId: "aux-mixed",
      bounds: { x: 100, y: 100, width: 900, height: 700 },
      convOrder: ["conv-mix"],
      lastVisibleConvId: "conv-mix",
      conversations: {
        "conv-mix": {
          activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-first" },
          items: [
            { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-mix", sharedTabId: "stab-first", sharedGeneration: 1 },
            { kind: "cobrowser", storageKind: STORAGE_KINDS.LOCAL_NEWTAB, ownerConversationId: "conv-mix", itemId: "newtab-1122334455667788", isNewtab: true },
          ],
        },
      },
    },
  ];

  // /meta returns 200 alive, but /shared_tabs returns 503 unknown
  const res = reconcilePersistedAuxWindows({
    persistedWindows: persisted,
    deviceId: "mac-local",
    convChecksById: new Map([
      [
        "conv-mix",
        {
          meta: { status: "alive" },
          sharedTabs: { status: "unknown", reason: "shared_tabs_http_503", authoritative: false },
          windows: { status: "unknown", reason: "not_requested", authoritative: false },
        },
      ],
    ]),
  });

  // Entire conversation deferred atomically -> local_newtab does NOT jump ahead of stab-first!
  assert.equal(res.windowsToRestore.length, 0);
  assert.equal(res.pendingWindows.length, 1);
  assert.deepEqual(
    res.pendingWindows[0].conversations["conv-mix"].items.map((i) => i.storageKind),
    [STORAGE_KINDS.SHARED_V2, STORAGE_KINDS.LOCAL_NEWTAB],
  );
  assert.equal(res.pendingWindows[0].conversations["conv-mix"].activeItemRef.sharedTabId, "stab-first");
});

test("B1, B2, B3, N3, N4 controller races: token refresh aborts slow request, materialize throw preserves pending, live item dedupe, cancelPendingSlot", async () => {
  const filePath = makeTempStateFile("ctrl-races");
  const idA = { serverBaseUrl: "http://127.0.0.1:9999", userId: "alice", deviceId: "mac-1", accessToken: "old-tok" };
  const scopeA = buildAuxScopeKey(idA);

  const w1 = {
    slotId: "slot-1",
    bounds: { x: 100, y: 100, width: 900, height: 700 },
    convOrder: ["conv-1"],
    lastVisibleConvId: "conv-1",
    conversations: {
      "conv-1": {
        activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-1" },
        items: [{ kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-1", sharedTabId: "stab-1", sharedGeneration: 1 }],
      },
    },
  };
  const w2 = {
    slotId: "slot-2",
    bounds: { x: 200, y: 150, width: 900, height: 700 },
    convOrder: ["conv-2"],
    lastVisibleConvId: "conv-2",
    conversations: {
      "conv-2": {
        activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-2" },
        items: [{ kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-2", sharedTabId: "stab-2", sharedGeneration: 1 }],
      },
    },
  };
  writeAuxScopeWindows(filePath, scopeA, [w1, w2]);

  // ── B1: In-flight slow old-token fetch aborted immediately when new token arrives ──
  let abortedOld = false;
  let sawNewTok = false;
  let shouldThrowMaterialize = true;
  const materializedSlots = [];
  const liveKeys = new Set();

  const ctrl = createAuxWorkspaceSessionController({
    getStateFilePath: () => filePath,
    getLiveHostedItemKeys: () => liveKeys,
    retryDelaysMs: [60000],
    fetchFn: async (url, opts) => {
      const auth = opts?.headers?.Authorization || "";
      if (auth === "Bearer old-tok") {
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            abortedOld = true;
            const e = new Error("aborted");
            e.name = "AbortError";
            reject(e);
          });
        });
      }
      if (auth === "Bearer new-tok") {
        sawNewTok = true;
        if (url.includes("/meta")) return { status: 200, ok: true, json: async () => ({ id: "conv" }) };
        assert.ok(url.includes("/api/cobrowser/restore-authority"), `must ONLY call /api/cobrowser/restore-authority, got: ${url}`);
        const cid = new URL(url).searchParams.get("conversation_id");
        const sid = cid === "conv-1" ? "stab-1" : "stab-2";
        return {
          status: 200,
          ok: true,
          json: async () => ({
            ok: true,
            storage_verified: true,
            shared_tabs: [
              {
                shared_tab_id: sid,
                generation: 1,
                canonical_url: `https://example.com/${sid}`,
                canonical_revision: 1,
                instances: [{ device_id: "mac-1", instance_id: `${sid}:inst-${sid}` }],
              },
            ],
            windows: [],
          }),
        };
      }
      return { status: 401, ok: false, json: async () => ({ detail: "Unauthorized" }) };
    },
    materializeAndDockWindow: async ({ winSpec }) => {
      if (shouldThrowMaterialize && winSpec.slotId === "slot-1") {
        throw new Error("simulated BrowserWindow creation failure");
      }
      materializedSlots.push(winSpec.slotId);
      return { ok: true };
    },
  });

  // Start slow old-token restore (do NOT await)
  const slowP = ctrl.onIdentityReady(idA);
  await new Promise((r) => setTimeout(r, 15));

  // New token arrives while old-token fetch is in-flight -> MUST abort old & run immediately!
  const refreshRes = await ctrl.onIdentityReady({ ...idA, accessToken: "new-tok" });
  await slowP;

  assert.equal(abortedOld, true, "B1: old-token in-flight fetch must be aborted on token refresh");
  assert.equal(sawNewTok, true, "B1: new token must execute immediately");
  // B2: slot-1 threw inside materializeAndDockWindow -> slot-2 succeeded, AND slot-1 stayed in pendingWindows!
  assert.equal(refreshRes.restoredCount, 1);
  assert.deepEqual(materializedSlots, ["slot-2"]);
  assert.deepEqual(ctrl.getPendingWindows().map((w) => w.slotId), ["slot-1"], "B2: thrown slot-1 must stay in pendingWindows");

  // B3: Before retry, user already opened & hosted stab-1 in another live window -> retry MUST NOT duplicate/steal!
  shouldThrowMaterialize = false;
  liveKeys.add("shared_v2:stab-1");
  const dedupeRetry = await ctrl.retryPendingRestore("online");
  assert.equal(dedupeRetry.restoredCount, 0, "B3: already-live tab must not be restored again or stolen");
  assert.equal(dedupeRetry.summary.deduplicatedItemCount, 1);
  assert.equal(ctrl.getPendingWindows().length, 0);

  // N3: cancelPendingSlot drops manually closed pending slot
  writeAuxScopeWindows(filePath, scopeA, [w1]);
  ctrl.dispose();
  const ctrl2 = createAuxWorkspaceSessionController({
    getStateFilePath: () => filePath,
    retryDelaysMs: [60000],
    fetchFn: async () => ({ status: 503, ok: false, json: async () => ({}) }),
  });
  await ctrl2.onIdentityReady({ ...idA, accessToken: "new-tok" });
  assert.equal(ctrl2.getPendingWindows().length, 1);
  assert.equal(ctrl2.cancelPendingSlot("slot-1", "manual-close"), true);
  assert.equal(ctrl2.getPendingWindows().length, 0);
  assert.equal(readAuxScopeWindows(filePath, scopeA).length, 0);
  ctrl2.dispose();
});

test("legacy v1 -> v2 deterministic migration + multi-monitor & Windows/Wayland geometry", async () => {
  const itemId = "win-0123456789abcdef";
  const deviceId = "mac-local";
  const migratedTabId = deriveMigratedLegacySharedTabId(itemId, deviceId);
  assert.match(migratedTabId, /^stab-legacy-[a-f0-9]{24}$/);

  const res = evaluatePersistedItemAuthority(
    { kind: "cobrowser", storageKind: STORAGE_KINDS.LEGACY_V1, ownerConversationId: "c1", itemId },
    {
      deviceId,
      convCheck: {
        meta: { status: "alive" },
        windows: { status: "ok", rows: [], authoritative: true },
        sharedTabs: {
          status: "ok",
          authoritative: true,
          rows: [
            {
              shared_tab_id: migratedTabId,
              generation: 1,
              canonical_url: "https://migrated.example.com",
              canonical_revision: 3,
              title: "Migrated",
              instances: [{ device_id: deviceId, instance_id: `${migratedTabId}:inst-99999999` }],
            },
          ],
        },
      },
    },
  );
  assert.equal(res.verdict, ITEM_VERDICT.CONFIRMED_ALIVE);
  assert.equal(res.resolvedItem.storageKind, STORAGE_KINDS.SHARED_V2);

  // Also verify fetchConversationAuthority: old server 404 or missing storage_verified -> UNKNOWN (NEVER falls back to legacy /shared_tabs or /windows!)
  const calledUrls = [];
  const oldServerCheck = await fetchConversationAuthority({
    fetchFn: async (u) => {
      calledUrls.push(u);
      if (u.includes("/meta")) return { status: 200, ok: true, json: async () => ({ id: "c1" }) };
      if (u.includes("/restore-authority")) return { status: 404, ok: false, json: async () => ({ detail: "Not Found" }) };
      throw new Error(`Unexpected legacy fallback URL: ${u}`);
    },
    serverBaseUrl: "http://127.0.0.1:9999",
    accessToken: "tok",
    conversationId: "c1",
  });
  assert.equal(oldServerCheck.meta.status, "alive");
  assert.equal(oldServerCheck.sharedTabs.status, "unknown");
  assert.equal(oldServerCheck.sharedTabs.reason, "restore_authority_unsupported_404");
  assert.equal(calledUrls.some((u) => u.includes("/shared_tabs") || u.includes("/windows")), false);

  const unverifiedCheck = await fetchConversationAuthority({
    fetchFn: async (u) => {
      if (u.includes("/meta")) return { status: 200, ok: true, json: async () => ({ id: "c1" }) };
      return { status: 200, ok: true, json: async () => ({ ok: true, storage_verified: false, shared_tabs: [], windows: [] }) };
    },
    serverBaseUrl: "http://127.0.0.1:9999",
    accessToken: "tok",
    conversationId: "c1",
  });
  assert.equal(unverifiedCheck.sharedTabs.status, "unknown");
  assert.equal(unverifiedCheck.sharedTabs.reason, "restore_authority_storage_unverified");

  // Multi-monitor & unplugged fallback + Wayland
  const primary = { workArea: { x: 0, y: 25, width: 1728, height: 1080 } };
  const external = { workArea: { x: 1728, y: 0, width: 2560, height: 1440 } };
  const onExternal = resolveAuxWindowCreationGeometry({
    savedWindow: { bounds: { x: 2000, y: 120, width: 1100, height: 800 }, isMaximized: false, displayWorkArea: external.workArea },
    displays: [primary, external],
    primaryDisplay: primary,
    platform: "darwin",
  });
  assert.deepEqual(onExternal.browserWindowBounds, { x: 2000, y: 120, width: 1100, height: 800 });

  const unplugged = resolveAuxWindowCreationGeometry({
    savedWindow: { bounds: { x: 2000, y: 120, width: 1100, height: 800 }, isMaximized: false, displayWorkArea: external.workArea },
    displays: [primary],
    primaryDisplay: primary,
    platform: "win32",
  });
  assert.ok(unplugged.browserWindowBounds.x >= primary.workArea.x);
  assert.ok(unplugged.browserWindowBounds.x + unplugged.browserWindowBounds.width <= primary.workArea.x + primary.workArea.width);

  const runtimeAdj = computeDisplayChangeAdjustment({
    currentBounds: { x: 2200, y: 200, width: 980, height: 720 },
    displays: [primary],
    primaryDisplay: primary,
    minWidth: 460,
    minHeight: 360,
    platform: "win32",
  });
  assert.ok(runtimeAdj && runtimeAdj.x >= primary.workArea.x);

  const wayland = resolveAuxWindowCreationGeometry({
    savedWindow: { bounds: { x: 200, y: 150, width: 1000, height: 760 }, isMaximized: true },
    displays: [primary],
    primaryDisplay: primary,
    platform: "linux",
    env: { XDG_SESSION_TYPE: "wayland" },
  });
  assert.equal("x" in wayland.browserWindowBounds, false);
  assert.equal(wayland.isMaximized, true);
});
