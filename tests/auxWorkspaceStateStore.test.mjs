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

const { fetchConversationAuthority } = restore;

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

test("classifyRuntimeItemForPersistence separates shared_v2, legacy_v1, local_newtab and rejects private/unsupported/sensitive", () => {
  // 1. shared_v2 website tab — URL & title stripped from persisted payload
  const shared = classifyRuntimeItemForPersistence(
    { kind: "cobrowser", itemId: "inst-1111222233334444", ownerConversationId: "conv-1", url: "https://secret.example.com?token=abc", title: "Private Doc" },
    {
      id: "inst-1111222233334444",
      ownerConversationId: "conv-1",
      sharedTabId: "stab-aaaa1111bbbb2222cccc3333",
      sharedGeneration: 2,
      instanceId: "stab-aaaa1111bbbb2222cccc3333:inst-1111222233334444",
      url: "https://secret.example.com?token=abc",
      title: "Private Doc",
    },
  );
  assert.deepEqual(shared, {
    kind: "cobrowser",
    storageKind: STORAGE_KINDS.SHARED_V2,
    ownerConversationId: "conv-1",
    sharedTabId: "stab-aaaa1111bbbb2222cccc3333",
    sharedGeneration: 2,
    itemId: "inst-1111222233334444",
    instanceId: "stab-aaaa1111bbbb2222cccc3333:inst-1111222233334444",
    isNewtab: false,
  });
  assert.equal("url" in shared, false);
  assert.equal("title" in shared, false);

  // 2. Pure local blank newtab created in aux window -> local_newtab
  const localNewtab = classifyRuntimeItemForPersistence(
    { kind: "cobrowser", itemId: "newtab-1122334455667788", ownerConversationId: "conv-1", url: HOME_URL },
    { id: "newtab-1122334455667788", ownerConversationId: "conv-1", special: "newtab", url: HOME_URL, metaSyncedAt: 0 },
  );
  assert.deepEqual(localNewtab, {
    kind: "cobrowser",
    storageKind: STORAGE_KINDS.LOCAL_NEWTAB,
    ownerConversationId: "conv-1",
    itemId: "newtab-1122334455667788",
    isNewtab: true,
  });

  // 3. Server-synced legacy v1 tab -> legacy_v1
  const legacyV1 = classifyRuntimeItemForPersistence(
    { kind: "cobrowser", itemId: "win-abcdef0123456789", ownerConversationId: "conv-1", url: "https://example.org" },
    { id: "win-abcdef0123456789", ownerConversationId: "conv-1", url: "https://example.org", metaSyncedAt: 1735000000000 },
  );
  assert.deepEqual(legacyV1, {
    kind: "cobrowser",
    storageKind: STORAGE_KINDS.LEGACY_V1,
    ownerConversationId: "conv-1",
    itemId: "win-abcdef0123456789",
    isNewtab: false,
  });

  // 4. Reject private, management, unsupported kinds, __global__, revoked, legacy win-N, localOnly website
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
  assert.equal(
    classifyRuntimeItemForPersistence(
      { kind: "cobrowser", itemId: "win-abcdef0123456789", ownerConversationId: "conv-1" },
      { id: "win-abcdef0123456789", ownerConversationId: "conv-1", url: "flops://settings/proxy" },
    ),
    null,
  );
  assert.equal(classifyRuntimeItemForPersistence({ kind: "cocoder", itemId: "term-1", ownerConversationId: "conv-1" }, null), null);
  assert.equal(classifyRuntimeItemForPersistence({ kind: "cowriter", itemId: "doc-1", ownerConversationId: "conv-1" }, null), null);
  assert.equal(classifyRuntimeItemForPersistence({ kind: "coplanner", itemId: "plan-1", ownerConversationId: "conv-1" }, null), null);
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

test("disk persistence enforces privacy, multi-scope isolation, corrupt JSON fallback, and future schema protection", () => {
  const filePath = makeTempStateFile("disk");
  const scopeA = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "alice", deviceId: "mac-1" });
  const scopeB = buildAuxScopeKey({ serverBaseUrl: "https://flops.example.com", userId: "bob", deviceId: "mac-1" });

  const winA = {
    slotId: "aux-1",
    bounds: { x: 100, y: 120, width: 960, height: 700 },
    isMaximized: false,
    zoomFactor: 1.1,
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
            itemId: "inst-1111111111111111",
            url: "https://should-never-be-written.example/?secret=xyz",
            title: "Should Never Be Written",
          },
        ],
      },
    },
  };

  assert.equal(writeAuxScopeWindows(filePath, scopeA, [winA]), true);
  const rawDisk = fs.readFileSync(filePath, "utf8");
  assert.equal(rawDisk.includes("should-never-be-written"), false);
  assert.equal(rawDisk.includes("Should Never Be Written"), false);

  assert.equal(readAuxScopeWindows(filePath, scopeA).length, 1);
  assert.equal(readAuxScopeWindows(filePath, scopeB).length, 0);

  // Corrupt JSON fails gracefully without throwing
  const corruptPath = makeTempStateFile("corrupt");
  fs.writeFileSync(corruptPath, "{not-valid-json", "utf8");
  const corruptRead = readAuxWorkspaceStore(corruptPath);
  assert.equal(corruptRead.corrupted, true);
  assert.deepEqual(readAuxScopeWindows(corruptPath, scopeA), []);

  // Future schema version is NOT clobbered
  const futurePath = makeTempStateFile("future");
  const futureRaw = JSON.stringify({ version: 99, scopes: { [scopeA]: { windows: [] } } });
  fs.writeFileSync(futurePath, futureRaw, "utf8");
  assert.equal(writeAuxScopeWindows(futurePath, scopeA, [winA]), false);
  assert.equal(fs.readFileSync(futurePath, "utf8"), futureRaw);
});

test("reconcilePersistedAuxWindows: all synced tabs closed -> drop entire window; partial closed -> restore remaining in order + left-neighbor active fallback", () => {
  const persisted = [
    {
      slotId: "aux-all-closed",
      bounds: { x: 100, y: 100, width: 900, height: 680 },
      isMaximized: false,
      zoomFactor: 1,
      convOrder: ["conv-1"],
      lastVisibleConvId: "conv-1",
      conversations: {
        "conv-1": {
          activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-dead-1" },
          items: [
            { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-1", sharedTabId: "stab-dead-1", sharedGeneration: 1 },
            { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-1", sharedTabId: "stab-dead-2", sharedGeneration: 1 },
          ],
        },
      },
    },
    {
      slotId: "aux-partial",
      bounds: { x: 220, y: 140, width: 1020, height: 740 },
      isMaximized: true,
      displayWorkArea: { x: 0, y: 25, width: 1728, height: 1080 },
      zoomFactor: 1.25,
      convOrder: ["conv-1", "conv-2"],
      lastVisibleConvId: "conv-1",
      conversations: {
        "conv-1": {
          // Active tab is the middle one (`stab-closed-mid`) -> should fall back to left neighbor `stab-keep-1`!
          activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-closed-mid" },
          items: [
            { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-1", sharedTabId: "stab-keep-1", sharedGeneration: 1 },
            { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-1", sharedTabId: "stab-closed-mid", sharedGeneration: 1 },
            { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-1", sharedTabId: "stab-keep-3", sharedGeneration: 1 },
          ],
        },
        "conv-2": {
          activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-c2-dead" },
          items: [
            { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-2", sharedTabId: "stab-c2-dead", sharedGeneration: 1 },
          ],
        },
      },
    },
  ];

  const convChecksById = new Map([
    [
      "conv-1",
      {
        meta: { status: "alive" },
        sharedTabs: {
          status: "ok",
          rows: [
            {
              shared_tab_id: "stab-keep-1",
              generation: 1,
              canonical_url: "https://updated-1.example.com",
              canonical_revision: 4,
              title: "Updated One",
              instances: [{ device_id: "mac-local", instance_id: "stab-keep-1:inst-11111111" }],
            },
            {
              shared_tab_id: "stab-keep-3",
              generation: 1,
              canonical_url: "https://updated-3.example.com",
              canonical_revision: 2,
              title: "Updated Three",
              instances: [{ device_id: "mac-local", instance_id: "stab-keep-3:inst-33333333" }],
            },
          ],
        },
      },
    ],
    [
      "conv-2",
      {
        meta: { status: "alive" },
        sharedTabs: { status: "ok", rows: [] },
      },
    ],
  ]);

  const res = reconcilePersistedAuxWindows({
    persistedWindows: persisted,
    deviceId: "mac-local",
    convChecksById,
  });

  assert.deepEqual(res.prunedWindowSlotIds, ["aux-all-closed"]);
  assert.equal(res.windowsToRestore.length, 1);
  assert.equal(res.pendingWindows.length, 0);

  const w = res.windowsToRestore[0];
  assert.equal(w.slotId, "aux-partial");
  assert.deepEqual(w.convOrder, ["conv-1"]);
  assert.equal(w.lastVisibleConvId, "conv-1");
  assert.equal(w.zoomFactor, 1.25);
  assert.equal(w.isMaximized, true);
  assert.deepEqual(
    w.conversations["conv-1"].items.map((i) => [i.sharedTabId, i.url, i.ownerConversationId]),
    [
      ["stab-keep-1", "https://updated-1.example.com", "conv-1"],
      ["stab-keep-3", "https://updated-3.example.com", "conv-1"],
    ],
  );
  // Active fell back to left neighbor `stab-keep-1`
  assert.equal(w.conversations["conv-1"].activeItemRef.sharedTabId, "stab-keep-1");
});

test("server semantics: device instance closed, stale generation, shared neutral newtab, and local_newtab separation", () => {
  const convCheck = {
    meta: { status: "alive" },
    sharedTabs: {
      status: "ok",
      rows: [
        // Exists globally on dev-other, NOT on mac-local (closed via /instances/close)
        {
          shared_tab_id: "stab-remote-only",
          generation: 1,
          canonical_url: "https://remote.example.com",
          canonical_revision: 1,
          instances: [{ device_id: "dev-other", instance_id: "stab-remote-only:inst-aaaaaaaa" }],
        },
        // Generation mismatch (saved gen=1, server gen=2)
        {
          shared_tab_id: "stab-gen-mismatch",
          generation: 2,
          canonical_url: "https://gen2.example.com",
          canonical_revision: 1,
          instances: [{ device_id: "mac-local", instance_id: "stab-gen-mismatch:inst-bbbbbbbb" }],
        },
        // Device-neutral shared newtab (server legitimately has instances: [])
        {
          shared_tab_id: "stab-shared-newtab",
          generation: 1,
          canonical_url: HOME_URL,
          canonical_revision: 1,
          instances: [],
        },
      ],
    },
    windows: { status: "ok", rows: [] },
  };

  // 1. Instance closed on this device -> CONFIRMED_CLOSED (must NOT auto-reopen)
  const rRemote = evaluatePersistedItemAuthority(
    { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "c1", sharedTabId: "stab-remote-only", sharedGeneration: 1 },
    { deviceId: "mac-local", convCheck },
  );
  assert.equal(rRemote.verdict, ITEM_VERDICT.CONFIRMED_CLOSED);
  assert.equal(rRemote.reason, "shared_tab_instance_closed_on_device");

  // 2. Stale generation -> CONFIRMED_CLOSED
  const rGen = evaluatePersistedItemAuthority(
    { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "c1", sharedTabId: "stab-gen-mismatch", sharedGeneration: 1 },
    { deviceId: "mac-local", convCheck },
  );
  assert.equal(rGen.verdict, ITEM_VERDICT.CONFIRMED_CLOSED);
  assert.equal(rGen.reason, "shared_tab_stale_generation");

  // 3. Shared neutral newtab with instances: [] -> CONFIRMED_ALIVE
  const rSharedNewtab = evaluatePersistedItemAuthority(
    { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "c1", sharedTabId: "stab-shared-newtab", sharedGeneration: 1, isNewtab: true },
    { deviceId: "mac-local", convCheck },
  );
  assert.equal(rSharedNewtab.verdict, ITEM_VERDICT.CONFIRMED_ALIVE);
  assert.equal(rSharedNewtab.resolvedItem.url, HOME_URL);

  // 4. Pure local blank tab (`local_newtab`) with ZERO records in shared_tabs or windows -> STILL CONFIRMED_ALIVE!
  const rLocalNewtab = evaluatePersistedItemAuthority(
    { kind: "cobrowser", storageKind: STORAGE_KINDS.LOCAL_NEWTAB, ownerConversationId: "c1", itemId: "newtab-1122334455667788", isNewtab: true },
    { deviceId: "mac-local", convCheck },
  );
  assert.equal(rLocalNewtab.verdict, ITEM_VERDICT.CONFIRMED_ALIVE);
  assert.equal(rLocalNewtab.resolvedItem.storageKind, STORAGE_KINDS.LOCAL_NEWTAB);
  assert.equal(rLocalNewtab.resolvedItem.url, HOME_URL);

  // 5. Same local_newtab when conversation is CONFIRMED_DELETED -> CONFIRMED_CLOSED
  const rLocalDeletedConv = evaluatePersistedItemAuthority(
    { kind: "cobrowser", storageKind: STORAGE_KINDS.LOCAL_NEWTAB, ownerConversationId: "c1", itemId: "newtab-1122334455667788", isNewtab: true },
    { deviceId: "mac-local", convCheck: { meta: { status: "deleted" } } },
  );
  assert.equal(rLocalDeletedConv.verdict, ITEM_VERDICT.CONFIRMED_CLOSED);
});

test("legacy v1 -> v2 deterministic migration upgrades seamlessly without false close", () => {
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
        windows: { status: "ok", rows: [] }, // old v1 record removed by server migration!
        sharedTabs: {
          status: "ok",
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
  assert.equal(res.resolvedItem.sharedTabId, migratedTabId);
  assert.equal(res.resolvedItem.url, "https://migrated.example.com");
});

test("fail-safe UNKNOWN_RETRYABLE: offline, 401, 403, 500, proxy 404 NEVER delete persisted records", async () => {
  const cases = [
    { name: "network-throw", fetchFn: async () => { throw new Error("ECONNREFUSED"); } },
    { name: "http-401", fetchFn: async () => ({ status: 401, ok: false, json: async () => ({ detail: "Unauthorized" }) }) },
    { name: "http-403", fetchFn: async () => ({ status: 403, ok: false, json: async () => ({ detail: "Forbidden" }) }) },
    { name: "http-503", fetchFn: async () => ({ status: 503, ok: false, json: async () => ({ detail: "Service Unavailable" }) }) },
    // Generic proxy / wrong route 404 ("Not Found" or HTML) MUST NOT be guessed as conversation deleted!
    { name: "proxy-404-not-found", fetchFn: async () => ({ status: 404, ok: false, json: async () => ({ detail: "Not Found" }) }) },
    { name: "proxy-404-html", fetchFn: async () => ({ status: 404, ok: false, json: async () => { throw new SyntaxError("Unexpected token <"); } }) },
  ];

  for (const c of cases) {
    const check = await fetchConversationAuthority({
      fetchFn: c.fetchFn,
      serverBaseUrl: "http://127.0.0.1:9999",
      accessToken: "tok",
      conversationId: "conv-x",
    });
    assert.equal(check.meta.status, "unknown", `${c.name} must yield meta.status === unknown`);

    const reconciled = reconcilePersistedAuxWindows({
      persistedWindows: [
        {
          slotId: "aux-1",
          bounds: { x: 100, y: 100, width: 900, height: 700 },
          convOrder: ["conv-x"],
          lastVisibleConvId: "conv-x",
          conversations: {
            "conv-x": {
              activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-1" },
              items: [
                { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-x", sharedTabId: "stab-1", sharedGeneration: 1 },
              ],
            },
          },
        },
      ],
      deviceId: "mac-local",
      convChecksById: new Map([["conv-x", check]]),
    });
    assert.equal(reconciled.windowsToRestore.length, 0, `${c.name} must not open fake window`);
    assert.equal(reconciled.prunedWindowSlotIds.length, 0, `${c.name} must not prune window`);
    assert.equal(reconciled.pendingWindows.length, 1, `${c.name} must retain pending window`);
    assert.equal(reconciled.nextPersistedWindows.length, 1, `${c.name} must retain persisted record`);
  }

  // Only authoritative server.py 404 {"detail": "Conversation not found"} marks deleted!
  const deletedCheck = await fetchConversationAuthority({
    fetchFn: async () => ({ status: 404, ok: false, json: async () => ({ detail: "Conversation not found" }) }),
    serverBaseUrl: "http://127.0.0.1:9999",
    accessToken: "tok",
    conversationId: "conv-gone",
  });
  assert.equal(deletedCheck.meta.status, "deleted");
});

test("buildScopeSnapshotFromRuntime orders windows by Z-order and merges unresolved pending windows without clobbering", () => {
  const snapshot = buildScopeSnapshotFromRuntime({
    liveAuxWindows: [
      {
        slotId: "aux-top",
        zOrder: 10,
        bounds: { x: 300, y: 200, width: 900, height: 700 },
        isMaximized: false,
        zoomFactor: 1.2,
        convOrder: ["conv-new"],
        lastVisibleConvId: "conv-new",
        itemsByConv: {
          "conv-new": [
            {
              item: { kind: "cobrowser", itemKey: "cobrowser:inst-top", itemId: "inst-top", ownerConversationId: "conv-new" },
              liveSummary: { id: "inst-top", ownerConversationId: "conv-new", sharedTabId: "stab-top", sharedGeneration: 1 },
            },
          ],
        },
        activeItemKeyByConv: { "conv-new": "cobrowser:inst-top" },
      },
      {
        slotId: "aux-bottom",
        zOrder: 3,
        bounds: { x: 80, y: 80, width: 880, height: 660 },
        isMaximized: false,
        zoomFactor: 1,
        convOrder: ["conv-old"],
        lastVisibleConvId: "conv-old",
        itemsByConv: {
          "conv-old": [
            {
              item: { kind: "cobrowser", itemKey: "cobrowser:inst-bot", itemId: "inst-bot", ownerConversationId: "conv-old" },
              liveSummary: { id: "inst-bot", ownerConversationId: "conv-old", sharedTabId: "stab-bot", sharedGeneration: 1 },
            },
          ],
        },
        activeItemKeyByConv: { "conv-old": "cobrowser:inst-bot" },
      },
    ],
    unresolvedPendingWindows: [
      {
        slotId: "aux-offline-pending",
        bounds: { x: 500, y: 120, width: 920, height: 700 },
        convOrder: ["conv-offline"],
        lastVisibleConvId: "conv-offline",
        conversations: {
          "conv-offline": {
            activeItemRef: { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-offline" },
            items: [
              { kind: "cobrowser", storageKind: STORAGE_KINDS.SHARED_V2, ownerConversationId: "conv-offline", sharedTabId: "stab-offline", sharedGeneration: 1 },
            ],
          },
        },
      },
    ],
  });

  // Live windows ordered bottom-to-top by zOrder, plus unresolved pending window preserved!
  assert.deepEqual(snapshot.map((w) => w.slotId), ["aux-bottom", "aux-top", "aux-offline-pending"]);
});

test("multi-monitor, unplugged display fallback, maximized displayWorkArea, and Windows/Wayland geometry resolution", () => {
  const primary = { workArea: { x: 0, y: 25, width: 1728, height: 1080 } };
  const external = { workArea: { x: 1728, y: 0, width: 2560, height: 1440 } };

  // 1. Saved on external monitor while external is connected -> stays on external
  const onExternal = resolveAuxWindowCreationGeometry({
    savedWindow: {
      bounds: { x: 2000, y: 120, width: 1100, height: 800 },
      isMaximized: false,
      displayWorkArea: external.workArea,
    },
    displays: [primary, external],
    primaryDisplay: primary,
    platform: "darwin",
  });
  assert.deepEqual(onExternal.browserWindowBounds, { x: 2000, y: 120, width: 1100, height: 800 });

  // 2. External monitor unplugged -> safely centered & clamped on primary display
  const unplugged = resolveAuxWindowCreationGeometry({
    savedWindow: {
      bounds: { x: 2000, y: 120, width: 1100, height: 800 },
      isMaximized: false,
      displayWorkArea: external.workArea,
    },
    displays: [primary],
    primaryDisplay: primary,
    platform: "win32",
  });
  assert.ok(unplugged.browserWindowBounds.x >= primary.workArea.x);
  assert.ok(unplugged.browserWindowBounds.x + unplugged.browserWindowBounds.width <= primary.workArea.x + primary.workArea.width);
  assert.equal(unplugged.browserWindowBounds.width, 1100);
  assert.equal(unplugged.browserWindowBounds.height, 800);

  // 3. Runtime display-removed pulls stranded off-screen aux window back onto primary display
  const runtimeAdj = computeDisplayChangeAdjustment({
    currentBounds: { x: 2200, y: 200, width: 980, height: 720 },
    displays: [primary],
    primaryDisplay: primary,
    minWidth: 460,
    minHeight: 360,
    platform: "win32",
  });
  assert.ok(runtimeAdj);
  assert.ok(runtimeAdj.x >= primary.workArea.x);
  assert.ok(runtimeAdj.y >= primary.workArea.y);

  // 4. Wayland restores size & maximized only (no global x/y coordinates)
  const wayland = resolveAuxWindowCreationGeometry({
    savedWindow: {
      bounds: { x: 200, y: 150, width: 1000, height: 760 },
      isMaximized: true,
    },
    displays: [primary],
    primaryDisplay: primary,
    platform: "linux",
    env: { XDG_SESSION_TYPE: "wayland" },
  });
  assert.equal(wayland.browserWindowBounds.width, 1000);
  assert.equal(wayland.browserWindowBounds.height, 760);
  assert.equal("x" in wayland.browserWindowBounds, false);
  assert.equal(wayland.isMaximized, true);
});
