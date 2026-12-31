import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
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
  assert.equal(classifyRuntimeItemForPersistence({ kind: "cocoder", itemId: "git:dev-1:/repo", ownerConversationId: "conv-1" }, null), null);
  assert.equal(classifyRuntimeItemForPersistence({ kind: "cowriter", itemId: "draft:doc-1", ownerConversationId: "conv-1" }, null), null);
  assert.equal(
    classifyRuntimeItemForPersistence(
      { kind: "cowriter", itemId: "doc-web-1", ownerConversationId: "conv-1", meta: { docKind: "webpage" } },
      null,
    ),
    null,
  );
  // Valid collaborative editor items persist structurally without content/drafts
  const validCode = classifyRuntimeItemForPersistence(
    { kind: "cocoder", itemId: "dev-1:/repo/app.js", ownerConversationId: "conv-1", title: "app.js" },
    null,
  );
  assert.equal(validCode?.storageKind, STORAGE_KINDS.COCODER_FILE);
  const validDoc = classifyRuntimeItemForPersistence(
    { kind: "cowriter", itemId: "doc-1", ownerConversationId: "conv-1", title: "Spec", meta: { docKind: "rich" } },
    null,
  );
  assert.equal(validDoc?.storageKind, STORAGE_KINDS.COWRITER_DOC);
  const validProj = classifyRuntimeItemForPersistence(
    { kind: "coplanner", itemId: "proj-1", ownerConversationId: "conv-1", title: "Roadmap" },
    null,
  );
  assert.equal(validProj?.storageKind, STORAGE_KINDS.COPLANNER_PROJECT);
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

  assert.equal(writeAuxScopeWindows(filePath, scopeA, [dupWin1, dupWin2]).ok, true);
  if (process.platform !== "win32") {
    const mode = fs.statSync(filePath).mode & 0o777;
    assert.equal(mode, 0o600, "N1: persisted state file must have 0o600 permissions");
  }
  const rawDisk = fs.readFileSync(filePath, "utf8");
  assert.equal(rawDisk.includes("should-never-be-written"), false);
  const loadedA = readAuxScopeWindows(filePath, scopeA);
  assert.equal(loadedA.length, 1, "B3: duplicate sharedTabId across windows must be deduped");
  assert.equal(readAuxScopeWindows(filePath, scopeB).length, 0);

  // Corrupt JSON: R-B4 NEVER overwrites corrupted file (protects other accounts!)
  const corruptPath = makeTempStateFile("corrupt");
  fs.writeFileSync(corruptPath, "{not-valid-json", "utf8");
  assert.equal(readAuxWorkspaceStore(corruptPath).corrupted, true);
  const corruptWriteRes = writeAuxScopeWindows(corruptPath, scopeA, [dupWin1]);
  assert.equal(corruptWriteRes.ok, false);
  assert.equal(corruptWriteRes.reason, "store_corrupted");
  assert.equal(fs.readFileSync(corruptPath, "utf8"), "{not-valid-json");

  // Future schema version is NOT clobbered
  const futurePath = makeTempStateFile("future");
  const futureRaw = JSON.stringify({ version: 99, scopes: { [scopeA]: { windows: [] } } });
  fs.writeFileSync(futurePath, futureRaw, "utf8");
  const futureRes = writeAuxScopeWindows(futurePath, scopeA, [dupWin1]);
  assert.equal(futureRes.ok, false);
  assert.equal(futureRes.reason, "unsupported_future_version");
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

function makeTestSafeStorage({ initialAvailable = true } = {}) {
  const masterKey = crypto.randomBytes(32);
  let available = initialAvailable;
  return {
    setAvailable(v) { available = Boolean(v); },
    isEncryptionAvailable() { return available; },
    getSelectedStorageBackend() { return available ? "gnome_libsecret" : "basic_text"; },
    encryptString(plain) {
      if (!available) throw new Error("safeStorage_locked");
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", masterKey, iv);
      const ct = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, ct]);
    },
    decryptString(buf) {
      if (!available) throw new Error("safeStorage_locked");
      const raw = Buffer.from(buf);
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const ct = raw.subarray(28);
      const decipher = crypto.createDecipheriv("aes-256-gcm", masterKey, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
    },
  };
}

test("R-B3: encrypted unsynced_local_page (zero plaintext, 404/503 gate, closed-after-sync, safeStorage fault-tolerance)", async () => {
  const filePath = makeTempStateFile("rb3-enc");
  const safeStorage = makeTestSafeStorage({ initialAvailable: true });
  const scopeA = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "alice", deviceId: "mac-1" });
  const scopeB = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "bob", deviceId: "mac-1" });

  const unsyncedWin = {
    slotId: "aux-unsynced-1",
    bounds: { x: 100, y: 120, width: 920, height: 680 },
    convOrder: ["conv-1"],
    lastVisibleConvId: "conv-1",
    conversations: {
      "conv-1": {
        activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE, itemId: "win-unsynced-aa11" },
        items: [
          {
            kind: "cobrowser",
            storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE,
            ownerConversationId: "conv-1",
            itemId: "win-unsynced-aa11",
            localUrl: "https://private-docs.example.com/project/alpha",
          },
        ],
      },
    },
  };

  // 1. Encrypt on write -> ZERO plaintext URL on disk!
  const w1 = writeAuxScopeWindows(filePath, scopeA, [unsyncedWin], { safeStorage });
  assert.equal(w1.ok, true);
  const rawDisk = fs.readFileSync(filePath, "utf8");
  assert.equal(rawDisk.includes("private-docs.example.com"), false, "R-B3: plaintext URL must NEVER appear in aux-workspace-state.json");
  assert.equal(rawDisk.includes('"localUrl"'), false, "R-B3: localUrl field must NEVER appear on disk");
  assert.ok(rawDisk.includes('"encryptedLocalUrl"'));
  assert.ok(rawDisk.includes('"wrappedDataKey"'));

  // 2. Decrypt on read with working safeStorage
  const readOk = readAuxScopeWindows(filePath, scopeA, { safeStorage });
  assert.equal(readOk.length, 1);
  assert.equal(readOk[0].conversations["conv-1"].items[0].localUrl, "https://private-docs.example.com/project/alpha");

  // 3. R-B3 STRICT GATE: unknown/404/503 authority MUST NOT resurrect unsynced_local_page!
  const gated404 = reconcilePersistedAuxWindows({
    persistedWindows: readOk,
    deviceId: "mac-1",
    convChecksById: new Map([
      ["conv-1", {
        meta: { status: "alive" },
        sharedTabs: { status: "unknown", reason: "restore_authority_unsupported_404", authoritative: false },
        windows: { status: "unknown", reason: "restore_authority_unsupported_404", authoritative: false },
      }],
    ]),
  });
  assert.equal(gated404.windowsToRestore.length, 0, "R-B3: must NOT resurrect unsynced_local_page when authority is 404/unknown");
  assert.equal(gated404.pendingWindows.length, 1, "R-B3: must keep pending until authority is verified");

  // 4. Unsynced page later synced & closed on this device -> CONFIRMED_CLOSED (no resurrection!)
  const migratedId = deriveMigratedLegacySharedTabId("win-unsynced-aa11", "mac-1");
  const closedAfterSync = reconcilePersistedAuxWindows({
    persistedWindows: readOk,
    deviceId: "mac-1",
    convChecksById: new Map([
      ["conv-1", {
        meta: { status: "alive" },
        sharedTabs: {
          status: "ok",
          authoritative: true,
          rows: [{
            shared_tab_id: migratedId,
            canonical_url: "https://private-docs.example.com/project/alpha",
            generation: 1,
            instances: [{ device_id: "other-device", instance_id: "win-other-1" }], // mac-1 closed!
          }],
        },
        windows: { status: "ok", authoritative: true, rows: [] },
      }],
    ]),
  });
  assert.equal(closedAfterSync.windowsToRestore.length, 0);
  assert.equal(closedAfterSync.pendingWindows.length, 0);
  assert.equal(closedAfterSync.prunedWindowSlotIds.length, 1);

  // 5. safeStorage temporarily UNAVAILABLE -> read retains ciphertext, saving OTHER window & switching account preserves it, recovery decrypts!
  safeStorage.setAvailable(false);
  const readLocked = readAuxScopeWindows(filePath, scopeA, { safeStorage });
  assert.equal(readLocked.length, 1, "locked ciphertext must NOT be dropped on read");
  const lockedItem = readLocked[0].conversations["conv-1"].items[0];
  assert.equal(lockedItem.localUrl, undefined);
  assert.equal(lockedItem.decryptStatus, "secure_storage_unavailable");
  assert.ok(lockedItem.encryptedLocalUrl?.ciphertext);

  // Save ANOTHER synced window in scopeA AND save scopeB while safeStorage is STILL unavailable!
  const otherWin = {
    slotId: "aux-other-2",
    bounds: { x: 200, y: 200, width: 880, height: 640 },
    convOrder: ["conv-2"],
    lastVisibleConvId: "conv-2",
    conversations: {
      "conv-2": {
        activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-other-1" },
        items: [{ kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-2", sharedTabId: "stab-other-1", sharedGeneration: 1 }],
      },
    },
  };
  assert.equal(writeAuxScopeWindows(filePath, scopeA, [otherWin], { safeStorage }).ok, true);
  assert.equal(writeAuxScopeWindows(filePath, scopeB, [otherWin], { safeStorage }).ok, true);

  // When safeStorage becomes AVAILABLE again -> BOTH otherWin AND the previously locked unsyncedWin decrypt cleanly!
  safeStorage.setAvailable(true);
  const afterRecover = readAuxScopeWindows(filePath, scopeA, { safeStorage });
  assert.equal(afterRecover.length, 2, "previously locked encryptedLocalUrl must survive other-window saves & account switch");
  const recoveredUnsynced = afterRecover.find((w) => w.slotId === "aux-unsynced-1");
  assert.equal(recoveredUnsynced.conversations["conv-1"].items[0].localUrl, "https://private-docs.example.com/project/alpha");

  // 6. Corrupt existing ciphertext tag -> retained as ciphertext_corrupt & NEVER silently wiped by other saves!
  const rawObj = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const targetWin = rawObj.scopes[scopeA].windows.find((w) => w.slotId === "aux-unsynced-1");
  targetWin.conversations["conv-1"].items[0].encryptedLocalUrl.tag = Buffer.alloc(16, 0xaa).toString("base64");
  fs.writeFileSync(filePath, JSON.stringify(rawObj, null, 2), "utf8");

  const readCorrupt = readAuxScopeWindows(filePath, scopeA, { safeStorage });
  const corruptItem = readCorrupt.find((w) => w.slotId === "aux-unsynced-1").conversations["conv-1"].items[0];
  assert.equal(corruptItem.localUrl, undefined);
  assert.equal(corruptItem.decryptStatus, "ciphertext_corrupt");
  // Save only otherWin -> corrupt ciphertext record MUST STILL be preserved on disk!
  assert.equal(writeAuxScopeWindows(filePath, scopeA, [otherWin], { safeStorage }).ok, true);
  const afterOtherSave = readAuxWorkspaceStore(filePath);
  assert.ok(
    afterOtherSave.scopes[scopeA].windows.some((w) => w.slotId === "aux-unsynced-1"),
    "existing corrupt ciphertext record must be preserved when other windows save",
  );

  // 7. New unsynced webpage when safeStorage is unavailable -> NEVER writes plaintext AND reports explicit failure (not silent ok:true)!
  const newFile = makeTempStateFile("rb3-new-locked");
  safeStorage.setAvailable(false);
  const failNewRes = writeAuxScopeWindows(newFile, scopeA, [unsyncedWin, otherWin], { safeStorage });
  assert.equal(failNewRes.ok, false, "must NOT silently claim ok:true when new unsynced URL cannot be encrypted");
  assert.equal(failNewRes.reason, "secure_storage_unavailable");
  assert.equal(failNewRes.partialSaved, true);
  assert.equal(failNewRes.unpersistedUnsyncedCount, 1);
  assert.equal(fs.readFileSync(newFile, "utf8").includes("private-docs.example.com"), false, "NEVER downgrade to plaintext");
  assert.equal(readAuxScopeWindows(newFile, scopeA, { safeStorage }).length, 1, "other synced window still persisted");

  // Controller end-to-end: locked on boot -> recovers when safeStorage unlocks!
  const ctrlFile = makeTempStateFile("rb3-ctrl-recover");
  safeStorage.setAvailable(true);
  assert.equal(writeAuxScopeWindows(ctrlFile, scopeA, [unsyncedWin], { safeStorage }).ok, true);
  safeStorage.setAvailable(false);
  const docked = [];
  const ctrl = createAuxWorkspaceSessionController({
    getStateFilePath: () => ctrlFile,
    safeStorage,
    fetchFn: async (u) => {
      if (u.includes("/meta")) return { status: 200, ok: true, json: async () => ({ id: "conv-1" }) };
      return { status: 200, ok: true, json: async () => ({ ok: true, storage_verified: true, shared_tabs: [], windows: [] }) };
    },
    materializeAndDockWindow: async ({ winSpec }) => {
      docked.push(winSpec);
      return { ok: true };
    },
    retryDelaysMs: [60000],
  });
  await ctrl.onIdentityReady({ serverBaseUrl: "https://flops.example.com", userId: "alice", deviceId: "mac-1", accessToken: "tok" });
  assert.equal(docked.length, 0, "locked encrypted URL cannot materialize yet");
  assert.equal(ctrl.getStatus().pendingWindowCount, 1);
  assert.equal(ctrl.getStatus().secureStorageUnavailable, true);

  safeStorage.setAvailable(true);
  await ctrl.retryPendingRestore("keychain-unlocked");
  assert.equal(docked.length, 1, "rehydrated encrypted URL restores once safeStorage recovers");
  assert.equal(docked[0].conversations["conv-1"].items[0].url, "https://private-docs.example.com/project/alpha");
  ctrl.dispose();
});

test("R-B4: two real OS processes concurrent multi-account writes, dead-PID lock recovery, and write-failure observability", async () => {
  const filePath = makeTempStateFile("rb4-concurrent");
  const storeModulePath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../main/auxWorkspaceStateStore.js");
  const workerScript = `
    const { STORAGE_KINDS, buildAuxScopeKey, writeAuxScopeWindows } = require(${JSON.stringify(storeModulePath)});
    const [filePath, userId, iterations] = process.argv.slice(1);
    const scopeKey = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId, deviceId: "mac-1" });
    for (let i = 0; i < Number(iterations); i += 1) {
      const res = writeAuxScopeWindows(filePath, scopeKey, [{
        slotId: "slot-" + userId,
        bounds: { x: 100 + i, y: 120, width: 900, height: 680 },
        convOrder: ["conv-" + userId],
        lastVisibleConvId: "conv-" + userId,
        conversations: {
          ["conv-" + userId]: {
            activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-" + userId + "-" + i },
            items: [{ kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-" + userId, sharedTabId: "stab-" + userId + "-" + i, sharedGeneration: 1 }],
          },
        },
      }]);
      if (!res.ok) {
        console.error("WRITE_FAILED", userId, i, res);
        process.exit(1);
      }
    }
  `;

  const runWorker = (userId) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", workerScript, filePath, userId, "12"], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => { err += d.toString("utf8"); });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker ${userId} failed (${code}): ${err}`))));
  });

  // Launch TWO real OS processes concurrently writing Account A and Account B to the SAME file!
  await Promise.all([runWorker("acctA"), runWorker("acctB")]);

  const parsed = readAuxWorkspaceStore(filePath);
  assert.equal(Boolean(parsed.corrupted), false, "file must NEVER be truncated or corrupted under concurrent multi-process writes");
  const scopeA = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "acctA", deviceId: "mac-1" });
  const scopeB = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "acctB", deviceId: "mac-1" });
  const winsA = readAuxScopeWindows(filePath, scopeA);
  const winsB = readAuxScopeWindows(filePath, scopeB);
  assert.equal(winsA.length, 1, "Account A must NOT be lost due to RMW race");
  assert.equal(winsB.length, 1, "Account B must NOT be lost due to RMW race");
  assert.equal(winsA[0].conversations["conv-acctA"].items[0].sharedTabId, "stab-acctA-11");
  assert.equal(winsB[0].conversations["conv-acctB"].items[0].sharedTabId, "stab-acctB-11");

  // Crash recovery: spawn a real child process that acquires OS SQLite lock & gets SIGKILLed without releasing!
  const crashFile = makeTempStateFile("rb4-crash-lock");
  await new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ["-e", `
      const { withStoreFileLock } = require(${JSON.stringify(storeModulePath)});
      withStoreFileLock(${JSON.stringify(crashFile)}, () => {
        console.log("CRASH_LOCK_HELD");
        setTimeout(() => {}, 10000);
      });
    `], { stdio: ["ignore", "pipe", "pipe"] });
    c.stdout.on("data", (d) => {
      if (d.toString().includes("CRASH_LOCK_HELD")) {
        c.kill("SIGKILL");
      }
    });
    c.on("exit", () => resolve());
    c.on("error", reject);
  });
  const afterCrash = writeAuxScopeWindows(crashFile, scopeA, winsA);
  assert.equal(afterCrash.ok, true, "OS kernel lock must release immediately on SIGKILL without waiting for timeout");
  assert.equal(readAuxScopeWindows(crashFile, scopeA).length, 1);

  // Write failure observability & retry recovery (read-only directory on POSIX)
  if (process.platform !== "win32") {
    const roDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-aux-ro-"));
    const roFile = path.join(roDir, "aux-workspace-state.json");
    fs.chmodSync(roDir, 0o500);
    const errorsSeen = [];
    const ctrl = createAuxWorkspaceSessionController({
      getStateFilePath: () => roFile,
      getLiveRuntimeWindows: () => [{
        slotId: "aux-ro",
        bounds: { x: 100, y: 100, width: 900, height: 680 },
        convOrder: ["conv-ro"],
        lastVisibleConvId: "conv-ro",
        itemsByConv: {
          "conv-ro": [{
            item: { kind: "cobrowser", itemId: "win-ro-a1b2", ownerConversationId: "conv-ro" },
            liveSummary: { id: "win-ro-a1b2", ownerConversationId: "conv-ro", sharedTabId: "stab-ro-1", sharedGeneration: 1 },
          }],
        },
        activeItemKeyByConv: { "conv-ro": "cobrowser:win-ro-a1b2" },
      }],
      onPersistError: (e) => errorsSeen.push(e),
      persistRetryDelayMs: 60,
    });
    try {
      await ctrl.onIdentityReady({ serverBaseUrl: "https://flops.example.com", userId: "ro-user", deviceId: "mac-1", accessToken: "tok" });
      const failRes = ctrl.persistNow("test-ro");
      assert.equal(failRes.ok, false);
      assert.equal(ctrl.getStatus().persistDirty, true);
      assert.ok(ctrl.getStatus().persistFailureCount >= 1);
      assert.ok(ctrl.getStatus().lastPersistError?.code);
      assert.ok(errorsSeen.length >= 1, "onPersistError callback must observe write failure");

      // Restore directory permissions -> automatic dirty retry recovers cleanly!
      fs.chmodSync(roDir, 0o700);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(ctrl.getStatus().persistDirty, false, "dirty persist must automatically recover once directory is writable");
      assert.equal(ctrl.getStatus().lastPersistError, null);
      const roScope = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "ro-user", deviceId: "mac-1" });
      assert.equal(readAuxScopeWindows(roFile, roScope).length, 1);
    } finally {
      try { fs.chmodSync(roDir, 0o700); } catch (_e) {}
      ctrl.dispose();
    }
  }
});

test("Defensive server-contract checks: migrating/partial/malformed/foreign-conv/false-verified NEVER prune persisted records", async () => {
  const cases = [
    {
      name: "migration in progress with empty shared_tabs",
      body: { ok: true, storage_verified: true, migrating: true, shared_tabs: [], windows: [] },
      expectedReason: "restore_authority_migrating",
    },
    {
      name: "partial/incomplete snapshot",
      body: { ok: true, storage_verified: true, partial: true, shared_tabs: [], windows: [] },
      expectedReason: "restore_authority_partial",
    },
    {
      name: "echoed conversation_id mismatch",
      body: { ok: true, storage_verified: true, conversation_id: "conv-OTHER", shared_tabs: [], windows: [] },
      expectedReason: "restore_authority_conversation_mismatch",
    },
    {
      name: "malformed shared_tab row missing shared_tab_id",
      body: { ok: true, storage_verified: true, shared_tabs: [{ canonical_url: "https://a" }], windows: [] },
      expectedReason: "restore_authority_malformed_or_foreign_row",
    },
    {
      name: "foreign conversation_id row inside response",
      body: {
        ok: true,
        storage_verified: true,
        shared_tabs: [{ shared_tab_id: "stab-x", conversation_id: "conv-FOREIGN", instances: [] }],
        windows: [],
      },
      expectedReason: "restore_authority_malformed_or_foreign_row",
    },
    {
      name: "false storage_verified with 200 empty list",
      body: { ok: true, storage_verified: false, shared_tabs: [], windows: [] },
      expectedReason: "restore_authority_storage_unverified",
    },
  ];

  const persisted = [{
    slotId: "aux-def",
    bounds: { x: 100, y: 100, width: 900, height: 680 },
    convOrder: ["conv-1"],
    lastVisibleConvId: "conv-1",
    conversations: {
      "conv-1": {
        activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-1" },
        items: [{ kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-1", sharedTabId: "stab-1", sharedGeneration: 1 }],
      },
    },
  }];

  for (const tc of cases) {
    const check = await fetchConversationAuthority({
      fetchFn: async (u) => {
        if (u.includes("/meta")) return { status: 200, ok: true, json: async () => ({ id: "conv-1" }) };
        return { status: 200, ok: true, json: async () => tc.body };
      },
      serverBaseUrl: "http://127.0.0.1:9999",
      accessToken: "tok",
      conversationId: "conv-1",
    });
    assert.equal(check.sharedTabs.status, "unknown", `${tc.name}: must be unknown`);
    assert.equal(check.sharedTabs.authoritative, false, `${tc.name}: must not be authoritative`);
    assert.equal(check.sharedTabs.reason, tc.expectedReason, `${tc.name}: expected reason`);

    const rec = reconcilePersistedAuxWindows({
      persistedWindows: persisted,
      deviceId: "mac-1",
      convChecksById: new Map([["conv-1", check]]),
    });
    assert.equal(rec.prunedWindowSlotIds.length, 0, `${tc.name}: MUST NEVER prune persisted window`);
    assert.equal(rec.pendingWindows.length, 1, `${tc.name}: must keep pending`);
  }
});

test("B-1: OS SQLite lock never steals paused live holder, recovers immediately on SIGKILL, heals empty/bad-JSON/corrupt lock.db, and serializes concurrent racers with bounded files", async () => {
  const filePath = makeTempStateFile("b1-lock-hardening");
  const lockDbPath = `${filePath}.lock.db`;
  const storeModulePath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../main/auxWorkspaceStateStore.js");
  const scopeA = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "liveA", deviceId: "mac-1" });
  const winA = [{
    slotId: "slot-live-a",
    bounds: { x: 100, y: 100, width: 900, height: 680 },
    convOrder: ["conv-1"],
    lastVisibleConvId: "conv-1",
    conversations: {
      "conv-1": {
        activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-live-1" },
        items: [{ kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-1", sharedTabId: "stab-live-1", sharedGeneration: 1 }],
      },
    },
  }];

  // 1) Spawn a REAL live child process holding the OS lock (blocking inside critical section).
  //    Waiter MUST timeout cleanly and NEVER steal a live holder's lock!
  const liveHolder = spawn(process.execPath, ["-e", `
    const { withStoreFileLock } = require(${JSON.stringify(storeModulePath)});
    withStoreFileLock(${JSON.stringify(filePath)}, () => {
      console.log("LIVE_LOCK_HELD");
      const sab = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(sab), 0, 0, 15000);
    });
  `], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    await new Promise((resolve, reject) => {
      liveHolder.stdout.on("data", (d) => { if (d.toString().includes("LIVE_LOCK_HELD")) resolve(); });
      liveHolder.on("exit", (c) => reject(new Error(`holder exited early: ${c}`)));
    });
    const stolenAttempt = writeAuxScopeWindows(filePath, scopeA, winA, { lockTimeoutMs: 140 });
    assert.equal(stolenAttempt.ok, false, "B-1: MUST NOT steal OS lock held by live paused process");
    assert.equal(stolenAttempt.reason, "lock_timeout");
  } finally {
    liveHolder.kill("SIGKILL");
    await new Promise((r) => liveHolder.once("exit", r));
  }

  // 2) Immediately after SIGKILL, launch THREE real OS child processes racing to write distinct scopes!
  const racerScript = `
    const { STORAGE_KINDS, buildAuxScopeKey, writeAuxScopeWindows } = require(${JSON.stringify(storeModulePath)});
    const [filePath, userId] = process.argv.slice(1);
    const scopeKey = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId, deviceId: "mac-1" });
    for (let i = 0; i < 10; i += 1) {
      const res = writeAuxScopeWindows(filePath, scopeKey, [{
        slotId: "slot-" + userId,
        bounds: { x: 100 + i, y: 120, width: 900, height: 680 },
        convOrder: ["conv-" + userId],
        lastVisibleConvId: "conv-" + userId,
        conversations: {
          ["conv-" + userId]: {
            activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-" + userId + "-" + i },
            items: [{ kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-" + userId, sharedTabId: "stab-" + userId + "-" + i, sharedGeneration: 1 }],
          },
        },
      }]);
      if (!res.ok) { console.error("RACE_FAIL", userId, i, res); process.exit(1); }
    }
  `;
  const runRacer = (uid) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["-e", racerScript, filePath, uid], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => { err += d.toString(); });
    p.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(`${uid} failed (${c}): ${err}`))));
  });
  await Promise.all([runRacer("racerB"), runRacer("racerC"), runRacer("racerD")]);

  const parsed = readAuxWorkspaceStore(filePath);
  assert.equal(Boolean(parsed.corrupted), false);
  for (const uid of ["racerB", "racerC", "racerD"]) {
    const s = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: uid, deviceId: "mac-1" });
    assert.equal(readAuxScopeWindows(filePath, s)[0].conversations[`conv-${uid}`].items[0].sharedTabId, `stab-${uid}-9`);
  }

  // 3) Empty 0-byte `.lock.db` initializes cleanly under OS lock.
  {
    const emptyFile = makeTempStateFile("b1-empty-lockdb");
    fs.writeFileSync(`${emptyFile}.lock.db`, "", { mode: 0o600 });
    const res = writeAuxScopeWindows(emptyFile, scopeA, winA, { lockTimeoutMs: 500 });
    assert.equal(res.ok, true, `0-byte lock.db must initialize cleanly: ${JSON.stringify(res)}`);
    assert.equal(readAuxScopeWindows(emptyFile, scopeA).length, 1);
  }

  // 4) BLK-2: Corrupt `.lock.db` (both SQLITE_NOTADB garbage AND SQLITE_CORRUPT valid-header corrupt-page)
  //    MUST fail closed (`lock_corrupted`) under concurrent multi-process race, NEVER rename a
  //    potentially live `.lock.db`, NEVER overwrite `aux-workspace-state.json`, and NEVER infinite-retry!
  for (const kind of ["notadb-json", "notadb-bad-pid", "sqlite-corrupt-err11"]) {
    const badFile = makeTempStateFile(`blk2-${kind}`);
    const seedScope = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "seedUser", deviceId: "mac-1" });
    assert.equal(writeAuxScopeWindows(badFile, seedScope, winA).ok, true);
    const seedRawBefore = fs.readFileSync(badFile, "utf8");

    if (kind === "notadb-json") {
      fs.writeFileSync(`${badFile}.lock.db`, "{}", { mode: 0o600 });
    } else if (kind === "notadb-bad-pid") {
      fs.writeFileSync(`${badFile}.lock.db`, '{"pid":0}', { mode: 0o600 });
    } else {
      // Valid 16-byte SQLite header + corrupted B-tree page (triggers SQLITE_CORRUPT errcode 11!)
      const dbBytes = Buffer.from(fs.readFileSync(`${badFile}.lock.db`));
      assert.ok(dbBytes.length >= 4096, "initialized lock.db must be at least 1 SQLite page");
      dbBytes.fill(0xff, 100, Math.min(dbBytes.length, 4096));
      fs.writeFileSync(`${badFile}.lock.db`, dbBytes, { mode: 0o600 });
    }
    const badLockInoBefore = fs.statSync(`${badFile}.lock.db`).ino;

    const corruptRacerScript = `
      const { STORAGE_KINDS, buildAuxScopeKey, writeAuxScopeWindows } = require(${JSON.stringify(storeModulePath)});
      const [filePath, userId] = process.argv.slice(1);
      const scopeKey = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId, deviceId: "mac-1" });
      const res = writeAuxScopeWindows(filePath, scopeKey, [{
        slotId: "slot-" + userId,
        bounds: { x: 100, y: 120, width: 900, height: 680 },
        convOrder: ["conv-" + userId],
        lastVisibleConvId: "conv-" + userId,
        conversations: {
          ["conv-" + userId]: {
            activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-" + userId },
            items: [{ kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-" + userId, sharedTabId: "stab-" + userId, sharedGeneration: 1 }],
          },
        },
      }], { lockTimeoutMs: 500 });
      process.stdout.write(JSON.stringify(res));
    `;
    const runCorruptRacer = (uid) => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ["-e", corruptRacerScript, badFile, uid], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => { out += d.toString(); });
      p.stderr.on("data", (d) => { err += d.toString(); });
      p.on("exit", (c) => (c === 0 ? resolve(JSON.parse(out)) : reject(new Error(`${uid} crashed (${c}): ${err}`))));
    });

    const [r1, r2] = await Promise.all([runCorruptRacer("badA"), runCorruptRacer("badB")]);
    assert.equal(r1.ok, false, `${kind}: racer 1 must fail closed`);
    assert.equal(r2.ok, false, `${kind}: racer 2 must fail closed`);
    assert.equal(r1.reason, "lock_corrupted", `${kind}: racer 1 reason must be lock_corrupted (got ${JSON.stringify(r1)})`);
    assert.equal(r2.reason, "lock_corrupted", `${kind}: racer 2 reason must be lock_corrupted (got ${JSON.stringify(r2)})`);
    assert.equal(fs.statSync(`${badFile}.lock.db`).ino, badLockInoBefore, `${kind}: MUST NOT rename/replace .lock.db`);
    assert.equal(fs.readFileSync(badFile, "utf8"), seedRawBefore, `${kind}: existing aux-workspace-state.json MUST remain untouched`);
  }

  // Verify permanent `lock_corrupted` stops retry timer instead of spinning every 50ms, AND surfaces distinct warning text!
  {
    const badFile = makeTempStateFile("blk2-no-spin");
    fs.writeFileSync(`${badFile}.lock.db`, "{corrupt-lock-db}", { mode: 0o600 });
    let errCalls = 0;
    const ctrl = createAuxWorkspaceSessionController({
      getStateFilePath: () => badFile,
      getLiveRuntimeWindows: () => [{
        slotId: "aux-1",
        bounds: { x: 100, y: 100, width: 900, height: 680 },
        convOrder: ["conv-1"],
        lastVisibleConvId: "conv-1",
        itemsByConv: {
          "conv-1": [{
            item: { kind: "cobrowser", itemId: "win-lc-1", ownerConversationId: "conv-1" },
            liveSummary: { id: "win-lc-1", ownerConversationId: "conv-1", sharedTabId: "stab-lc-1", sharedGeneration: 1 },
          }],
        },
        activeItemKeyByConv: { "conv-1": "cobrowser:win-lc-1" },
      }],
      onPersistError: () => { errCalls += 1; },
      persistRetryDelayMs: 50,
    });
    await ctrl.onIdentityReady({ serverBaseUrl: "https://flops.example.com", userId: "alice", deviceId: "mac-1", accessToken: "tok" });
    const pRes = ctrl.persistNow("test-lock-corrupted");
    assert.equal(pRes.ok, false);
    assert.equal(pRes.errorCode, "lock_corrupted");
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(errCalls, 1, "permanent lock_corrupted MUST NOT spin infinite persist retry timer");
    ctrl.dispose();
  }

  // 5) Verify ZERO unbounded lock file accumulation (only fixed files in dir).
  const dirEntries = fs.readdirSync(path.dirname(filePath));
  assert.ok(dirEntries.length <= 4, `expected bounded fixed files, got: ${JSON.stringify(dirEntries)}`);
  assert.ok(fs.existsSync(lockDbPath), "fixed lock.db file present");
});

test("B-2: explicit user close & deleted conversation remove locked/corrupt unsynced records while preserving OTHER locked records", async () => {
  const filePath = makeTempStateFile("b2-explicit-drop");
  const safeStorage = makeTestSafeStorage({ initialAvailable: true });
  const scopeA = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "alice", deviceId: "mac-1" });

  const makeUnsyncedWin = (slotId, convId, itemId, url) => ({
    slotId,
    bounds: { x: 100, y: 120, width: 900, height: 680 },
    convOrder: [convId],
    lastVisibleConvId: convId,
    conversations: {
      [convId]: {
        activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE, itemId },
        items: [{ kind: "cobrowser", storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE, ownerConversationId: convId, itemId, localUrl: url }],
      },
    },
  });

  assert.equal(
    writeAuxScopeWindows(
      filePath,
      scopeA,
      [
        makeUnsyncedWin("slot-1", "conv-1", "win-lock-1111", "https://docs.example.com/one"),
        makeUnsyncedWin("slot-2", "conv-2", "win-lock-2222", "https://docs.example.com/two"),
        makeUnsyncedWin("slot-3", "conv-3", "win-lock-3333", "https://docs.example.com/three"),
      ],
      { safeStorage },
    ).ok,
    true,
  );

  // Lock safeStorage so all 3 encrypted records are locked!
  safeStorage.setAvailable(false);
  const ctrl = createAuxWorkspaceSessionController({
    getStateFilePath: () => filePath,
    safeStorage,
    fetchFn: async (u) => {
      // conv-2 is confirmed DELETED (404 "Conversation not found"); conv-1 & conv-3 are alive!
      if (u.includes("/conversations/conv-2/meta")) {
        return { status: 404, ok: false, json: async () => ({ detail: "Conversation not found" }) };
      }
      if (u.includes("/meta")) return { status: 200, ok: true, json: async () => ({ id: "alive" }) };
      return { status: 200, ok: true, json: async () => ({ ok: true, storage_verified: true, shared_tabs: [], windows: [] }) };
    },
    retryDelaysMs: [60000],
  });

  // Boot: conv-2 confirmed deleted -> win-lock-2222 dropped even while locked; conv-1 & conv-3 remain pending!
  await ctrl.onIdentityReady({ serverBaseUrl: "https://flops.example.com", userId: "alice", deviceId: "mac-1", accessToken: "tok" });
  assert.deepEqual(ctrl.getStatus().pendingSlotIds.sort(), ["slot-1", "slot-3"]);

  // User explicitly closes slot-1 while safeStorage is STILL locked -> win-lock-1111 dropped, slot-3 preserved!
  assert.equal(ctrl.cancelPendingSlot("slot-1", "manual-close"), true);
  assert.deepEqual(ctrl.getStatus().pendingSlotIds, ["slot-3"]);

  // Unlock safeStorage & cold-read from disk: ONLY slot-3 survives (slot-1 & slot-2 NEVER resurrect!)
  safeStorage.setAvailable(true);
  const onDisk = readAuxScopeWindows(filePath, scopeA, { safeStorage });
  assert.deepEqual(onDisk.map((w) => w.slotId), ["slot-3"]);
  assert.equal(onDisk[0].conversations["conv-3"].items[0].localUrl, "https://docs.example.com/three");
  ctrl.dispose();
});

test("B-2 regression: single-tab closeItemInAux when closeAuxTab synchronously fires onWindowDestroyed drops closed corrupt/locked item without resurrecting it (and preserves other locked items)", async () => {
  const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager.js");
  const filePath = makeTempStateFile("b2-single-tab-close-timing");
  const safeStorage = makeTestSafeStorage({ initialAvailable: true });
  const scopeKey = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "alice", deviceId: "mac-1" });

  // Seed disk with 2 unsynced items in same aux window (slot-aux-1) + 1 in slot-aux-2.
  const initial = [
    {
      slotId: "aux-1",
      bounds: { x: 100, y: 120, width: 900, height: 680 },
      convOrder: ["conv-1"],
      lastVisibleConvId: "conv-1",
      conversations: {
        "conv-1": {
          activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE, itemId: "win-tab-a111" },
          items: [
            { kind: "cobrowser", storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE, ownerConversationId: "conv-1", itemId: "win-tab-a111", localUrl: "https://docs.example.com/close-me" },
            { kind: "cobrowser", storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE, ownerConversationId: "conv-1", itemId: "win-tab-b222", localUrl: "https://docs.example.com/keep-me" },
          ],
        },
      },
    },
    {
      slotId: "aux-2",
      bounds: { x: 200, y: 200, width: 900, height: 680 },
      convOrder: ["conv-2"],
      lastVisibleConvId: "conv-2",
      conversations: {
        "conv-2": {
          activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE, itemId: "win-tab-c333" },
          items: [
            { kind: "cobrowser", storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE, ownerConversationId: "conv-2", itemId: "win-tab-c333", localUrl: "https://docs.example.com/other-locked" },
          ],
        },
      },
    },
  ];
  assert.equal(writeAuxScopeWindows(filePath, scopeKey, initial, { safeStorage }).ok, true);

  // Tamper ONLY win-tab-a111 ciphertext tag so it is unreadable/corrupt on disk, AND lock safeStorage so win-tab-c333 is locked!
  const rawDisk = JSON.parse(fs.readFileSync(filePath, "utf8"));
  rawDisk.scopes[scopeKey].windows[0].conversations["conv-1"].items[0].encryptedLocalUrl.tag = Buffer.alloc(16, 0xaa).toString("base64");
  fs.writeFileSync(filePath, JSON.stringify(rawDisk, null, 2), { mode: 0o600 });

  let capturedBridge = null;
  let blockNextClose = true;
  const fakeWindows = new Map();
  class FakeBrowserWindow {
    constructor(opts = {}) {
      this._bounds = { x: opts.x || 100, y: opts.y || 100, width: opts.width || 900, height: opts.height || 680 };
      this._destroyed = false;
      this.webContents = {
        id: fakeWindows.size + 1,
        isDestroyed: () => this._destroyed,
        send: () => {},
        mainFrame: {},
        on: () => {},
        setWindowOpenHandler: () => {},
        setVisualZoomLevelLimits: () => Promise.resolve(),
        setZoomFactor: () => {},
      };
      this.contentView = { children: [], removeChildView: () => {}, addChildView: () => {} };
      fakeWindows.set(this.webContents.id, this);
    }
    on() {}
    off() {}
    removeListener() {}
    once() {}
    loadURL() { return Promise.resolve(); }
    loadFile() { return Promise.resolve(); }
    show() {}
    showInactive() {}
    focus() {}
    isVisible() { return !this._destroyed; }
    isMinimized() { return false; }
    isMaximized() { return false; }
    isDestroyed() { return this._destroyed; }
    getBounds() { return { ...this._bounds }; }
    destroy() { this._destroyed = true; }
    close() { this._destroyed = true; }
  }
  const summaries = new Map([
    ["win-tab-a111", { id: "win-tab-a111", ownerConversationId: "conv-1", url: "https://docs.example.com/close-me", title: "Close Me", sharedTabId: "", metaSyncedAt: 0 }],
    ["win-tab-b222", { id: "win-tab-b222", ownerConversationId: "conv-1", url: "https://docs.example.com/keep-me", title: "Keep Me", sharedTabId: "stab-keep-b222", sharedGeneration: 1, metaSyncedAt: 100 }],
  ]);

  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    BrowserWindow: FakeBrowserWindow,
    appRoot: path.resolve(path.dirname(new URL(import.meta.url).pathname), ".."),
    stateFilePath: filePath,
    safeStorage,
    fetchFn: async () => ({ status: 503, ok: false, json: async () => ({ detail: "offline" }) }),
    restoreRetryDelaysMs: [60000],
    getMainWindow: () => null,
    browserView: {
      setAuxHostBridge: (b) => { capturedBridge = b; },
      applyBounds: () => {},
      syncWindowZoom: () => {},
      hasLiveWindow: (wid) => summaries.has(wid),
      isWindowAuxEligible: (wid) => (summaries.has(wid) ? { ok: true, summary: summaries.get(wid) } : { ok: false }),
      getAuxWindowSummary: (wid) => summaries.get(wid) || null,
      getAllLiveItemKeys: () => new Set(),
      closeAuxTab: async (wid) => {
        if (blockNextClose) return { ok: false, blocked: true, reason: "beforeunload_cancelled" };
        // EXACT PRODUCTION ORDER: destroyWindow fires onWindowDestroyed SYNCHRONOUSLY inside closeAuxTab BEFORE returning!
        summaries.delete(wid);
        capturedBridge.onWindowDestroyed(wid);
        return { ok: true };
      },
    },
  });

  // Lock safeStorage so win-tab-c333 (in aux-2) is locked on disk while user closes win-tab-a111!
  safeStorage.setAvailable(false);
  capturedBridge.onIdentityReady({ serverBaseUrl: "https://flops.example.com", userId: "alice", deviceId: "mac-1", accessToken: "tok" });
  await new Promise((r) => setTimeout(r, 30));
  const p1 = mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "win-tab-a111", ownerConversationId: "conv-1", title: "Close Me", url: "https://docs.example.com/close-me" });
  assert.equal(p1.ok, true, `detachOrMoveItem p1 must succeed: ${JSON.stringify(p1)}`);
  const p2 = mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "win-tab-b222", ownerConversationId: "conv-1", targetAuxWindowId: p1.auxWindowId, title: "Keep Me", url: "https://docs.example.com/keep-me" });
  assert.equal(p2.ok, true, `detachOrMoveItem p2 must succeed: ${JSON.stringify(p2)}`);

  // 1) Cancelled close (e.g. beforeunload) -> MUST NOT drop win-tab-a111!
  const cancelledRes = await mgr.closeItemInAux({ auxWindowId: p1.auxWindowId, itemKey: p1.itemKey });
  assert.equal(cancelledRes.ok, false);
  const rawAfterCancel = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const allIdsAfterCancel = rawAfterCancel.scopes[scopeKey].windows.flatMap((w) => w.convOrder.flatMap((c) => w.conversations[c].items.map((i) => i.itemId)));
  assert.ok(allIdsAfterCancel.includes("win-tab-a111"), "cancelled close MUST preserve win-tab-a111");

  // 2) Successful single-tab close -> onWindowDestroyed fires synchronously BEFORE closeAuxTab returns!
  //    win-tab-a111 MUST be removed from disk (NO resurrection!), while win-tab-b222 and locked win-tab-c333 MUST remain!
  blockNextClose = false;
  const closedRes = await mgr.closeItemInAux({ auxWindowId: p1.auxWindowId, itemKey: p1.itemKey });
  assert.equal(closedRes.ok, true);
  const rawAfterClose = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const allIdsAfterClose = rawAfterClose.scopes[scopeKey].windows.flatMap((w) => w.convOrder.flatMap((c) => w.conversations[c].items.map((i) => i.itemId)));
  assert.equal(allIdsAfterClose.includes("win-tab-a111"), false, "B-2: closed single tab with corrupt ciphertext MUST NOT resurrect on disk");
  assert.ok(allIdsAfterClose.includes("win-tab-b222"), "remaining open tab must stay persisted");
  assert.ok(allIdsAfterClose.includes("win-tab-c333"), "unrelated locked encrypted tab must remain protected");
  mgr.destroyAll();
});

test("B-2 regression: reclaimItemToMain, reclaimConversationToMain, and webpage self-close window.close() drop corrupt/locked ciphertext without resurrecting while preserving OTHER locked records", async () => {
  const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager.js");
  const filePath = makeTempStateFile("b2-reclaim-and-selfclose");
  const safeStorage = makeTestSafeStorage({ initialAvailable: true });
  const scopeKey = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "alice", deviceId: "mac-1" });

  const makeItem = (convId, itemId, url) => ({
    kind: "cobrowser",
    storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE,
    ownerConversationId: convId,
    itemId,
    localUrl: url,
  });

  // Seed 4 unsynced items across 3 conversations + 2 aux windows:
  // - win-reclaim-1 (conv-1): will be reclaimed via reclaimItemToMain
  // - win-selfclose-2 (conv-1): will self-close via webpage window.close() -> onWindowDestroyed
  // - win-reclaim-conv-3 (conv-2): will be reclaimed via reclaimConversationToMain
  // - win-keep-locked-4 (conv-3, aux-2): untouched, MUST stay protected on disk!
  const seeded = [
    {
      slotId: "aux-1",
      bounds: { x: 100, y: 120, width: 900, height: 680 },
      convOrder: ["conv-1", "conv-2"],
      lastVisibleConvId: "conv-1",
      conversations: {
        "conv-1": {
          activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE, itemId: "win-reclaim-1" },
          items: [
            makeItem("conv-1", "win-reclaim-1", "https://docs.example.com/reclaim-1"),
            makeItem("conv-1", "win-selfclose-2", "https://docs.example.com/selfclose-2"),
          ],
        },
        "conv-2": {
          activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE, itemId: "win-reclaim-conv-3" },
          items: [makeItem("conv-2", "win-reclaim-conv-3", "https://docs.example.com/reclaim-conv-3")],
        },
      },
    },
    {
      slotId: "aux-2",
      bounds: { x: 240, y: 200, width: 900, height: 680 },
      convOrder: ["conv-3"],
      lastVisibleConvId: "conv-3",
      conversations: {
        "conv-3": {
          activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE, itemId: "win-keep-locked-4" },
          items: [makeItem("conv-3", "win-keep-locked-4", "https://docs.example.com/keep-locked-4")],
        },
      },
    },
  ];
  assert.equal(writeAuxScopeWindows(filePath, scopeKey, seeded, { safeStorage }).ok, true);

  // Tamper ciphertext tags of the first 3 items AND lock safeStorage so ALL 4 are unreadable on disk!
  const rawDisk = JSON.parse(fs.readFileSync(filePath, "utf8"));
  for (const it of [
    rawDisk.scopes[scopeKey].windows[0].conversations["conv-1"].items[0],
    rawDisk.scopes[scopeKey].windows[0].conversations["conv-1"].items[1],
    rawDisk.scopes[scopeKey].windows[0].conversations["conv-2"].items[0],
  ]) {
    it.encryptedLocalUrl.tag = Buffer.alloc(16, 0xbb).toString("base64");
  }
  fs.writeFileSync(filePath, JSON.stringify(rawDisk, null, 2), { mode: 0o600 });

  let capturedBridge = null;
  let nextWcId = 10;
  class FakeBrowserWindow {
    constructor(opts = {}) {
      this._bounds = { x: opts.x || 100, y: opts.y || 100, width: opts.width || 900, height: opts.height || 680 };
      this._destroyed = false;
      this.webContents = {
        id: nextWcId++,
        isDestroyed: () => this._destroyed,
        send: () => {},
        mainFrame: {},
        on: () => {},
        setWindowOpenHandler: () => {},
        setVisualZoomLevelLimits: () => Promise.resolve(),
        setZoomFactor: () => {},
      };
      this.contentView = { children: [], removeChildView: () => {}, addChildView: () => {} };
    }
    on() {} off() {} removeListener() {} once() {}
    loadURL() { return Promise.resolve(); }
    loadFile() { return Promise.resolve(); }
    show() {} showInactive() {} focus() {}
    isVisible() { return !this._destroyed; }
    isMinimized() { return false; }
    isMaximized() { return false; }
    isDestroyed() { return this._destroyed; }
    getBounds() { return { ...this._bounds }; }
    destroy() { this._destroyed = true; }
    close() { this._destroyed = true; }
  }

  const summaries = new Map([
    ["win-reclaim-1", { id: "win-reclaim-1", ownerConversationId: "conv-1", url: "https://docs.example.com/reclaim-1", title: "R1", sharedTabId: "", metaSyncedAt: 0 }],
    ["win-selfclose-2", { id: "win-selfclose-2", ownerConversationId: "conv-1", url: "https://docs.example.com/selfclose-2", title: "S2", sharedTabId: "", metaSyncedAt: 0 }],
    ["win-reclaim-conv-3", { id: "win-reclaim-conv-3", ownerConversationId: "conv-2", url: "https://docs.example.com/reclaim-conv-3", title: "R3", sharedTabId: "", metaSyncedAt: 0 }],
  ]);
  const mainFake = new FakeBrowserWindow();
  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    BrowserWindow: FakeBrowserWindow,
    appRoot: path.resolve(path.dirname(new URL(import.meta.url).pathname), ".."),
    stateFilePath: filePath,
    safeStorage,
    fetchFn: async () => ({ status: 503, ok: false, json: async () => ({ detail: "offline" }) }),
    restoreRetryDelaysMs: [60000],
    getMainWindow: () => mainFake,
    browserView: {
      setAuxHostBridge: (b) => { capturedBridge = b; },
      applyBounds: () => {},
      syncWindowZoom: () => {},
      execCommand: async () => ({ ok: true }),
      isWindowAuxEligible: (wid) => (summaries.has(wid) ? { ok: true, summary: summaries.get(wid) } : { ok: false }),
      getAuxWindowSummary: (wid) => summaries.get(wid) || null,
      getAllLiveItemKeys: () => new Set(),
    },
  });

  safeStorage.setAvailable(false);
  capturedBridge.onIdentityReady({ serverBaseUrl: "https://flops.example.com", userId: "alice", deviceId: "mac-1", accessToken: "tok" });
  await new Promise((r) => setTimeout(r, 30));

  const p1 = mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "win-reclaim-1", ownerConversationId: "conv-1", title: "R1", url: "https://docs.example.com/reclaim-1" });
  assert.equal(p1.ok, true);
  const p2 = mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "win-selfclose-2", ownerConversationId: "conv-1", targetAuxWindowId: p1.auxWindowId, title: "S2", url: "https://docs.example.com/selfclose-2" });
  assert.equal(p2.ok, true);
  const p3 = mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "win-reclaim-conv-3", ownerConversationId: "conv-2", targetAuxWindowId: p1.auxWindowId, title: "R3", url: "https://docs.example.com/reclaim-conv-3" });
  assert.equal(p3.ok, true);

  const readDiskIds = () => {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return (raw.scopes?.[scopeKey]?.windows || []).flatMap((w) => w.convOrder.flatMap((c) => w.conversations[c].items.map((i) => i.itemId)));
  };

  // 1) reclaimItemToMain -> drops win-reclaim-1 from aux disk state, keeps the other 3!
  const rec1 = mgr.reclaimItemToMain({ itemKey: p1.itemKey });
  assert.equal(rec1.ok, true);
  assert.equal(readDiskIds().includes("win-reclaim-1"), false, "reclaimItemToMain must not resurrect corrupt/locked item");
  assert.ok(readDiskIds().includes("win-keep-locked-4"), "unrelated locked item must remain preserved");

  // 2) Webpage self-close (`window.close()`) -> invokes onWindowDestroyed directly without closeItemInAux!
  summaries.delete("win-selfclose-2");
  capturedBridge.onWindowDestroyed("win-selfclose-2");
  assert.equal(readDiskIds().includes("win-selfclose-2"), false, "webpage self-close must not resurrect corrupt/locked item");
  assert.ok(readDiskIds().includes("win-keep-locked-4"), "unrelated locked item must remain preserved");

  // 3) reclaimConversationToMain -> drops conv-2's win-reclaim-conv-3 from aux disk state, keeps ONLY win-keep-locked-4!
  const recConv = mgr.reclaimConversationToMain({ auxWindowId: p1.auxWindowId, conversationId: "conv-2" });
  assert.equal(recConv.ok, true);
  assert.deepEqual(readDiskIds(), ["win-keep-locked-4"], "ONLY untouched locked record should remain on disk");

  // Unlock safeStorage and verify cold-read restores ONLY win-keep-locked-4 with intact decrypted URL!
  safeStorage.setAvailable(true);
  const cold = readAuxScopeWindows(filePath, scopeKey, { safeStorage });
  assert.equal(cold.length, 1);
  assert.equal(cold[0].conversations["conv-3"].items[0].localUrl, "https://docs.example.com/keep-locked-4");
  mgr.destroyAll();
});

test("B-4 regression: cross-account switch clears stale persistenceWarning (store_corrupted & secure_storage_unavailable) so Account A warning NEVER leaks to Account B", async () => {
  const corruptFile = makeTempStateFile("b4-corrupt-a");
  const cleanFile = makeTempStateFile("b4-clean-b");
  fs.writeFileSync(corruptFile, "{corrupt json", { mode: 0o600 });
  let currentFile = corruptFile;
  const notifications = [];

  const ctrl = createAuxWorkspaceSessionController({
    getStateFilePath: () => currentFile,
    getLiveRuntimeWindows: () => [{
      slotId: "aux-1",
      bounds: { x: 100, y: 100, width: 900, height: 680 },
      convOrder: ["conv-a"],
      lastVisibleConvId: "conv-a",
      itemsByConv: {
        "conv-a": [{
          item: { kind: "cobrowser", itemId: "win-a1", ownerConversationId: "conv-a" },
          liveSummary: { id: "win-a1", ownerConversationId: "conv-a", sharedTabId: "stab-a1", sharedGeneration: 1 },
        }],
      },
      activeItemKeyByConv: { "conv-a": "cobrowser:win-a1" },
    }],
    onPersisted: (ev) => notifications.push(ev),
    retryDelaysMs: [60000],
  });

  // Alice hits store_corrupted on read AND persist
  await ctrl.onIdentityReady({ serverBaseUrl: "https://flops.example.com", userId: "alice", deviceId: "mac-1", accessToken: "tok-a" });
  assert.equal(ctrl.getStatus().persistDirty, true);
  assert.equal(ctrl.getStatus().lastPersistError?.code, "store_corrupted");

  // Explicit logout / account transition clears Alice's warning immediately!
  ctrl.beginAccountScopeTransition("logout");
  assert.equal(ctrl.getStatus().persistDirty, false, "beginAccountScopeTransition must clear persistDirty");
  assert.equal(ctrl.getStatus().lastPersistError, null, "beginAccountScopeTransition must clear lastPersistError");
  assert.equal(ctrl.getStatus().secureStorageUnavailable, false, "beginAccountScopeTransition must clear secureStorageUnavailable");
  assert.equal(notifications[notifications.length - 1]?.persistDirty, false);

  // Switch to Bob (clean store) -> Bob sees ZERO stale warning from Alice!
  currentFile = cleanFile;
  await ctrl.onIdentityReady({ serverBaseUrl: "https://flops.example.com", userId: "bob", deviceId: "mac-1", accessToken: "tok-b" });
  assert.equal(ctrl.getStatus().persistDirty, false);
  assert.equal(ctrl.getStatus().lastPersistError, null);
  assert.equal(ctrl.getStatus().secureStorageUnavailable, false);

  // Also test direct implicit account switch (without beginAccountScopeTransition):
  currentFile = corruptFile;
  ctrl.persistNow("bob-hits-corrupt");
  assert.equal(ctrl.getStatus().lastPersistError?.code, "store_corrupted");
  currentFile = cleanFile;
  await ctrl.onIdentityReady({ serverBaseUrl: "https://flops.example.com", userId: "carol", deviceId: "mac-1", accessToken: "tok-c" });
  assert.equal(ctrl.getStatus().persistDirty, false, "implicit scope switch must clear outgoing account warning");
  assert.equal(ctrl.getStatus().lastPersistError, null);
  ctrl.dispose();
});
