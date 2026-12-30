/**
 * Isolated real-disk + real-coordinator regression suite for 78bb7b04 review findings on e7637ff0:
 *   - R1 (P1): Unpersisted conflict draft after a disk write failure MUST survive disk recovery
 *              and atomic partial `remove` (both new main with `upsertItems`, un-restarted e7637ff0
 *              main ignoring `upsertItems`, follow-up stash failure retention, and old-main fallback
 *              without resurrecting another renderer's deleted entries).
 *   - R2 (IPC defense): Main-process `mutateComposerDraftConflictBackups` MUST enforce strict
 *              `diskKey === "__conflict_backup__:" + accountScope + ":" + conversationId` binding
 *              and fail closed on any on-disk scope mismatch without mutating `composer-drafts.json`.
 *
 * Uses a fresh unique tmp directory under `os.tmpdir()` and fake accounts — never touches real user drafts.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const babel = require("@babel/core");

const repoRoot = process.cwd();

function loadRealSettings(userDataDir) {
  const settingsFile = path.join(repoRoot, "main/settings.js");
  const settingsSrc = fs.readFileSync(settingsFile, "utf8");
  const settingsMod = new Module(settingsFile, null);
  settingsMod.filename = settingsFile;
  settingsMod.paths = Module._nodeModulePaths(path.dirname(settingsFile));
  const origLoad = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === "electron") return { app: { getPath: () => userDataDir } };
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    settingsMod._compile(settingsSrc, settingsFile);
  } finally {
    Module._load = origLoad;
  }
  return settingsMod.exports;
}

function loadFreshBridgeModule() {
  const abs = path.join(repoRoot, "src/lib/cobrowserShowDocBridge.js");
  const code = babel.transformSync(fs.readFileSync(abs, "utf8"), {
    filename: abs,
    plugins: ["@babel/plugin-transform-modules-commonjs"],
    babelrc: false,
    configFile: false,
  }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)((id) => require(id), mod, mod.exports);
  mod.exports.resetComposerDraftCoordinatorForTests();
  return mod.exports;
}

function makeDraftObj(text) {
  return {
    version: 2,
    document: [{ type: "paragraph", children: [{ text }] }],
    refs: [],
    attachments: [],
  };
}

function extractText(v) {
  return Array.isArray(v?.document)
    ? v.document.map((p) => (p.children || []).map((c) => c.text || "").join("")).join("\n")
    : "";
}

test("R1 (P1): unpersisted conflict draft survives disk recovery + atomic partial remove (new main, e7637ff0 main, follow-up failure, and old-main fallback)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-probe-r1r2-"));
  const realSettings = loadRealSettings(tmpDir);
  const bridge = loadFreshBridgeModule();
  const scopeA = JSON.stringify(["https://isolated.test", "fake-user-A"]);

  const makeCoreApi = ({
    failWrites = false,
    ignoreUpsertOnRemove = false,
    failStashOnly = false,
    disableAtomic = false,
  } = {}) => ({
    getComposerDraft: async (key) => realSettings.readComposerDraft(key),
    getComposerDraftMeta: async (key) => realSettings.readComposerDraftMeta(key),
    setComposerDraft: async (key, draft, updatedAt) => {
      if (failWrites) return false;
      return realSettings.writeComposerDraft(key, draft, updatedAt);
    },
    setComposerDraftDetailed: async (key, draft, updatedAt) => {
      if (failWrites) return { ok: false, reason: "io-error" };
      return realSettings.writeComposerDraftDetailed(key, draft, updatedAt);
    },
    mutateComposerDraftConflictBackups: async (payload) => {
      if (disableAtomic) {
        throw new Error("No handler registered for 'core:composerDraft:mutateConflictBackups'");
      }
      if (failWrites) return { ok: false, reason: "io-error" };
      if (failStashOnly && payload?.op === "stash") return { ok: false, reason: "io-error" };
      if (ignoreUpsertOnRemove && payload?.op === "remove") {
        const { upsertItems: _stripped, ...rest } = payload;
        return realSettings.mutateComposerDraftConflictBackups(rest);
      }
      return realSettings.mutateComposerDraftConflictBackups(payload);
    },
  });

  // Track host notifications (what ChatConversationPanel UI receives)
  const hostEvents = [];
  const registerHost = (cid) =>
    bridge.registerComposerDraftHost({
      token: Symbol("host"),
      getConversationId: () => cid,
      getAccountScope: () => scopeA,
      onConflictBackupsChanged: (entries) => {
        hostEvents.push({ cid, texts: entries.map((e) => extractText(e.value)) });
      },
    });

  // ── Case A: New main process supporting `upsertItems` on atomic partial `remove` ──
  const unregA = registerHost("conv-r1-atomic");
  const healthyCore = makeCoreApi();
  const brokenCore = makeCoreApi({ failWrites: true });

  const seedA = await bridge.stashComposerDraftConflictBackups({
    conversationId: "conv-r1-atomic",
    accountScope: scopeA,
    items: [{ value: makeDraftObj("DISK_D1"), updatedAt: 100, sourceLabel: "主对话窗口" }],
    coreApi: healthyCore,
  });
  assert.equal(seedA.ok, true);

  // Disk write fails while stashing U1 -> U1 enters unpersistedBackupsByConv & UI shows [U1, D1]
  const failStashA = await bridge.stashComposerDraftConflictBackups({
    conversationId: "conv-r1-atomic",
    accountScope: scopeA,
    items: [{ value: makeDraftObj("UNPERSISTED_U1"), updatedAt: 200, sourceLabel: "项目侧边对话" }],
    coreApi: brokenCore,
  });
  assert.equal(failStashA.ok, false);
  assert.deepEqual(
    realSettings.readComposerDraft(bridge.getConflictBackupDiskKey("conv-r1-atomic", scopeA))?.entries?.map((e) => extractText(e.value)),
    ["DISK_D1"],
  );

  // Disk recovers! User sends D1 -> atomic partial remove([D1]) MUST atomically remove D1 AND persist U1!
  const remA = await bridge.removeComposerDraftConflictBackups({
    conversationId: "conv-r1-atomic",
    accountScope: scopeA,
    snapshotKeys: [JSON.stringify(makeDraftObj("DISK_D1"))],
    coreApi: healthyCore,
  });
  assert.equal(remA.ok, true);
  assert.deepEqual(remA.entries.map((e) => extractText(e.value)), ["UNPERSISTED_U1"]);
  assert.deepEqual(
    realSettings.readComposerDraft(bridge.getConflictBackupDiskKey("conv-r1-atomic", scopeA))?.entries?.map((e) => extractText(e.value)),
    ["UNPERSISTED_U1"],
    "R1 Case A: U1 MUST be durably persisted on real disk after atomic partial remove!",
  );
  assert.deepEqual(
    bridge.getComposerDraftConflictBackups("conv-r1-atomic", scopeA).map((e) => extractText(e.value)),
    ["UNPERSISTED_U1"],
  );
  assert.deepEqual(hostEvents[hostEvents.length - 1], { cid: "conv-r1-atomic", texts: ["UNPERSISTED_U1"] });
  unregA();

  // ── Case B: Un-restarted e7637ff0-era main process (ignores `upsertItems` on `op: "remove"`) ──
  const unregB = registerHost("conv-r1-e7637-main");
  const e7637MainCore = makeCoreApi({ ignoreUpsertOnRemove: true });
  await bridge.stashComposerDraftConflictBackups({
    conversationId: "conv-r1-e7637-main",
    accountScope: scopeA,
    items: [{ value: makeDraftObj("E7637_D1"), updatedAt: 100 }],
    coreApi: e7637MainCore,
  });
  const failStashB = await bridge.stashComposerDraftConflictBackups({
    conversationId: "conv-r1-e7637-main",
    accountScope: scopeA,
    items: [{ value: makeDraftObj("E7637_U1"), updatedAt: 200 }],
    coreApi: brokenCore,
  });
  assert.equal(failStashB.ok, false);
  const remB = await bridge.removeComposerDraftConflictBackups({
    conversationId: "conv-r1-e7637-main",
    accountScope: scopeA,
    snapshotKeys: [JSON.stringify(makeDraftObj("E7637_D1"))],
    coreApi: e7637MainCore,
  });
  assert.equal(remB.ok, true);
  assert.deepEqual(
    realSettings.readComposerDraft(bridge.getConflictBackupDiskKey("conv-r1-e7637-main", scopeA))?.entries?.map((e) => extractText(e.value)),
    ["E7637_U1"],
    "R1 Case B: follow-up stash persists U1 even against an un-restarted e7637ff0 main process!",
  );
  assert.deepEqual(hostEvents[hostEvents.length - 1], { cid: "conv-r1-e7637-main", texts: ["E7637_U1"] });
  unregB();

  // ── Case C: Follow-up stash ALSO fails on un-restarted main -> U1 stays in memory & UI, never silently lost! ──
  const unregC = registerHost("conv-r1-followup-fail");
  const failFollowUpCore = makeCoreApi({ ignoreUpsertOnRemove: true, failStashOnly: true });
  await bridge.stashComposerDraftConflictBackups({
    conversationId: "conv-r1-followup-fail",
    accountScope: scopeA,
    items: [{ value: makeDraftObj("FF_D1"), updatedAt: 100 }],
    coreApi: healthyCore,
  });
  await bridge.stashComposerDraftConflictBackups({
    conversationId: "conv-r1-followup-fail",
    accountScope: scopeA,
    items: [{ value: makeDraftObj("FF_U1"), updatedAt: 200 }],
    coreApi: brokenCore,
  });
  const remC = await bridge.removeComposerDraftConflictBackups({
    conversationId: "conv-r1-followup-fail",
    accountScope: scopeA,
    snapshotKeys: [JSON.stringify(makeDraftObj("FF_D1"))],
    coreApi: failFollowUpCore,
  });
  assert.equal(remC.ok, false, "R1 Case C: failed follow-up stash MUST report ok:false");
  assert.deepEqual(
    bridge.getComposerDraftConflictBackups("conv-r1-followup-fail", scopeA).map((e) => extractText(e.value)),
    ["FF_U1"],
    "R1 Case C: U1 stays in memory coordinator when follow-up stash fails!",
  );
  assert.deepEqual(hostEvents[hostEvents.length - 1], { cid: "conv-r1-followup-fail", texts: ["FF_U1"] });
  // Once disk fully recovers, next stash persists FF_U1 durably
  const recoverC = await bridge.stashComposerDraftConflictBackups({
    conversationId: "conv-r1-followup-fail",
    accountScope: scopeA,
    items: [{ value: makeDraftObj("FF_U2"), updatedAt: 300 }],
    coreApi: healthyCore,
  });
  assert.equal(recoverC.ok, true);
  assert.deepEqual(
    realSettings
      .readComposerDraft(bridge.getConflictBackupDiskKey("conv-r1-followup-fail", scopeA))
      ?.entries?.map((e) => extractText(e.value))
      .sort(),
    ["FF_U1", "FF_U2"],
  );
  unregC();

  // ── Case D: Old pre-e7637ff0 main fallback (no mutateConflictBackups) preserves U1 AND does NOT resurrect remote deletion ──
  const peerBridge = loadFreshBridgeModule();
  const oldMainCore = makeCoreApi({ disableAtomic: true });
  const oldMainBrokenCore = makeCoreApi({ disableAtomic: true, failWrites: true });
  await bridge.stashComposerDraftConflictBackups({
    conversationId: "conv-r1-oldmain",
    accountScope: scopeA,
    items: [
      { value: makeDraftObj("OLD_D1"), updatedAt: 100 },
      { value: makeDraftObj("OLD_REMOTE_DELETED"), updatedAt: 150 },
    ],
    coreApi: oldMainCore,
  });
  // Peer renderer deletes OLD_REMOTE_DELETED on disk
  await peerBridge.removeComposerDraftConflictBackups({
    conversationId: "conv-r1-oldmain",
    accountScope: scopeA,
    snapshotKeys: [JSON.stringify(makeDraftObj("OLD_REMOTE_DELETED"))],
    coreApi: oldMainCore,
  });
  // Local renderer fails stashing OLD_U1
  const oldFail = await bridge.stashComposerDraftConflictBackups({
    conversationId: "conv-r1-oldmain",
    accountScope: scopeA,
    items: [{ value: makeDraftObj("OLD_U1"), updatedAt: 200 }],
    coreApi: oldMainBrokenCore,
  });
  assert.equal(oldFail.ok, false);
  // Disk recovers -> local partial remove([OLD_D1]) persists OLD_U1 WITHOUT resurrecting OLD_REMOTE_DELETED!
  const oldRem = await bridge.removeComposerDraftConflictBackups({
    conversationId: "conv-r1-oldmain",
    accountScope: scopeA,
    snapshotKeys: [JSON.stringify(makeDraftObj("OLD_D1"))],
    coreApi: oldMainCore,
  });
  assert.equal(oldRem.ok, true);
  assert.deepEqual(
    realSettings.readComposerDraft(bridge.getConflictBackupDiskKey("conv-r1-oldmain", scopeA))?.entries?.map((e) => extractText(e.value)),
    ["OLD_U1"],
    "R1 Case D: old-main fallback persists unpersisted OLD_U1 AND never resurrects peer-deleted OLD_REMOTE_DELETED!",
  );
});

test("R2 (IPC defense): main-process mutateComposerDraftConflictBackups enforces strict diskKey<->accountScope<->cid binding and fails closed on scope mismatch", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-probe-r2ipc-"));
  const realSettings = loadRealSettings(tmpDir);
  const scopeA = JSON.stringify(["https://isolated.test", "fake-user-A"]);
  const scopeB = JSON.stringify(["https://isolated.test", "fake-user-B"]);
  const diskKeyA = `__conflict_backup__:${scopeA}:conv-shared`;

  const seed = realSettings.mutateComposerDraftConflictBackups({
    diskKey: diskKeyA,
    conversationId: "conv-shared",
    accountScope: scopeA,
    op: "stash",
    items: [{ value: makeDraftObj("USER_A_SECRET"), updatedAt: 100 }],
    updatedAt: 101,
  });
  assert.equal(seed.ok, true);

  // Valid op + mismatched accountScope MUST fail closed
  const badStash = realSettings.mutateComposerDraftConflictBackups({
    diskKey: diskKeyA,
    conversationId: "conv-shared",
    accountScope: scopeB,
    op: "stash",
    items: [{ value: makeDraftObj("USER_B_INJECT"), updatedAt: 200 }],
  });
  assert.equal(badStash.ok, false);
  assert.equal(badStash.reason, "key-scope-mismatch");

  const badRemove = realSettings.mutateComposerDraftConflictBackups({
    diskKey: diskKeyA,
    conversationId: "conv-shared",
    accountScope: scopeB,
    op: "remove",
    snapshotKeys: null,
  });
  assert.equal(badRemove.ok, false);
  assert.equal(badRemove.reason, "key-scope-mismatch");

  // Unscoped legacy disk key & primary conversation key MUST fail closed
  const badLegacy = realSettings.mutateComposerDraftConflictBackups({
    diskKey: "__conflict_backup__:conv-shared",
    conversationId: "conv-shared",
    accountScope: scopeA,
    op: "remove",
    snapshotKeys: null,
  });
  assert.equal(badLegacy.ok, false);
  assert.equal(badLegacy.reason, "key-scope-mismatch");

  const badPrimary = realSettings.mutateComposerDraftConflictBackups({
    diskKey: "conv-shared",
    conversationId: "conv-shared",
    accountScope: scopeA,
    op: "remove",
    snapshotKeys: null,
  });
  assert.equal(badPrimary.ok, false);
  assert.equal(badPrimary.reason, "key-scope-mismatch");

  // Verify User A's disk record is completely untouched
  assert.deepEqual(
    realSettings.readComposerDraft(diskKeyA)?.entries?.map((e) => extractText(e.value)),
    ["USER_A_SECRET"],
  );

  // Tampered on-disk record with mismatched or missing accountScope MUST fail closed without overwrite
  const unscopedOnDiskKey = `__conflict_backup__:${scopeA}:conv-unscoped-tamper`;
  realSettings.writeComposerDraftDetailed(
    unscopedOnDiskKey,
    { version: 2, conflictBackups: true, entries: [{ value: makeDraftObj("UNKNOWN_OWNER"), snapshotKey: '"u"', updatedAt: 50 }] },
    300,
  );
  const failUnscoped = realSettings.mutateComposerDraftConflictBackups({
    diskKey: unscopedOnDiskKey,
    conversationId: "conv-unscoped-tamper",
    accountScope: scopeA,
    op: "stash",
    items: [{ value: makeDraftObj("SHOULD_NOT_OVERWRITE"), updatedAt: 301 }],
  });
  assert.equal(failUnscoped.ok, false);
  assert.equal(failUnscoped.reason, "scope-mismatch");
  assert.equal(realSettings.readComposerDraft(unscopedOnDiskKey).entries[0].snapshotKey, '"u"');
});

test("B-3 / B-4 / Sec #3a / Sec #4: cross-renderer load never resurrects peer-deleted entry, single-conv lock scrub isolates sibling convs, unpersisted retry & cross-renderer send prune", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-probe-b3b4-"));
  const realSettings = loadRealSettings(tmpDir);
  const bridgeR1 = loadFreshBridgeModule();
  const bridgeR2 = loadFreshBridgeModule();
  const scopeA = JSON.stringify(["https://isolated.test", "fake-user-A"]);

  let writeCalls = 0;
  const makeCore = ({ failWrites = false } = {}) => ({
    getComposerDraft: async (key) => realSettings.readComposerDraft(key),
    getComposerDraftMeta: async (key) => realSettings.readComposerDraftMeta(key),
    setComposerDraft: async (key, draft, updatedAt) => {
      writeCalls += 1;
      if (failWrites) return false;
      return realSettings.writeComposerDraft(key, draft, updatedAt);
    },
    setComposerDraftDetailed: async (key, draft, updatedAt) => {
      writeCalls += 1;
      if (failWrites) return { ok: false, reason: "io-error" };
      return realSettings.writeComposerDraftDetailed(key, draft, updatedAt);
    },
    mutateComposerDraftConflictBackups: async (payload) => {
      writeCalls += 1;
      if (failWrites) return { ok: false, reason: "io-error" };
      return realSettings.mutateComposerDraftConflictBackups(payload);
    },
  });
  const okCore = makeCore();
  const failCore = makeCore({ failWrites: true });

  // ── B-3: Cross-renderer `load` MUST NOT resurrect entry deleted by peer renderer! ──
  await bridgeR1.stashComposerDraftConflictBackups({
    conversationId: "conv-b3-load",
    accountScope: scopeA,
    items: [
      { value: makeDraftObj("LOAD_A"), updatedAt: 100 },
      { value: makeDraftObj("LOAD_B_DELETED_BY_R1"), updatedAt: 200 },
      { value: makeDraftObj("LOAD_C"), updatedAt: 300 },
    ],
    coreApi: okCore,
  });
  const r2InitLoad = await bridgeR2.loadComposerDraftConflictBackups("conv-b3-load", okCore, scopeA);
  assert.equal(r2InitLoad.entries.length, 3);
  // Renderer 1 removes B on disk
  await bridgeR1.removeComposerDraftConflictBackups({
    conversationId: "conv-b3-load",
    accountScope: scopeA,
    snapshotKeys: [JSON.stringify(makeDraftObj("LOAD_B_DELETED_BY_R1"))],
    coreApi: okCore,
  });
  // Renderer 2 reloads -> MUST see ONLY [A, C], NEVER resurrecting B from stale conflictBackupsByConv!
  const r2Reload = await bridgeR2.loadComposerDraftConflictBackups("conv-b3-load", okCore, scopeA);
  assert.deepEqual(
    r2Reload.entries.map((e) => extractText(e.value)).sort(),
    ["LOAD_A", "LOAD_C"],
    "B-3: loadComposerDraftConflictBackups MUST NOT resurrect peer-deleted entry from stale memory!",
  );

  // ── B-4: Single-conversation scrub MUST NOT wipe other unlocked conversations of the same account! ──
  await bridgeR1.stashComposerDraftConflictBackups({
    conversationId: "conv-unlocked-A",
    accountScope: scopeA,
    items: [{ value: makeDraftObj("UNLOCKED_A_UNPERSISTED"), updatedAt: 100 }],
    coreApi: failCore,
  });
  await bridgeR1.stashComposerDraftConflictBackups({
    conversationId: "conv-locked-B",
    accountScope: scopeA,
    items: [{ value: makeDraftObj("LOCKED_B_SECRET"), updatedAt: 200 }],
    coreApi: okCore,
  });
  assert.equal(bridgeR1.hasUnpersistedConflictBackups("conv-unlocked-A", scopeA), true);
  // Lock ONLY conv-locked-B!
  bridgeR1.scrubComposerDraftCoordinatorMemory(scopeA, "conv-locked-B");
  assert.equal(bridgeR1.getComposerDraftConflictBackups("conv-locked-B", scopeA).length, 0, "B-4: locked conv B scrubbed");
  assert.deepEqual(
    bridgeR1.getComposerDraftConflictBackups("conv-unlocked-A", scopeA).map((e) => extractText(e.value)),
    ["UNLOCKED_A_UNPERSISTED"],
    "B-4: unlocked conv A memory backup MUST survive single-conv lock on conv B!",
  );
  assert.equal(
    bridgeR1.hasUnpersistedConflictBackups("conv-unlocked-A", scopeA),
    true,
    "B-4: unlocked conv A unpersisted backup MUST survive single-conv lock on conv B!",
  );

  // ── Sec #3a: retryUnpersistedConflictBackups flushes pending unpersisted draft once disk recovers ──
  const retryRes = await bridgeR1.retryUnpersistedConflictBackups("conv-unlocked-A", okCore, scopeA);
  assert.equal(retryRes.ok, true);
  assert.equal(bridgeR1.hasUnpersistedConflictBackups("conv-unlocked-A", scopeA), false);
  assert.deepEqual(
    realSettings
      .readComposerDraft(bridgeR1.getConflictBackupDiskKey("conv-unlocked-A", scopeA))
      ?.entries?.map((e) => extractText(e.value)),
    ["UNLOCKED_A_UNPERSISTED"],
  );

  // ── Sec #4: Cross-renderer `onlyIfPresentOnDisk: true` prunes remote backup AND does 0 writes when no backup exists ──
  await bridgeR2.stashComposerDraftConflictBackups({
    conversationId: "conv-sec4-xsend",
    accountScope: scopeA,
    items: [
      { value: makeDraftObj("CROSS_SENT_A"), updatedAt: 100 },
      { value: makeDraftObj("CROSS_KEEP_B"), updatedAt: 200 },
    ],
    coreApi: okCore,
  });
  // Renderer 1 has NEVER loaded backups for conv-sec4-xsend
  assert.equal(bridgeR1.getComposerDraftConflictBackups("conv-sec4-xsend", scopeA).length, 0);
  const pruneX = await bridgeR1.removeComposerDraftConflictBackups({
    conversationId: "conv-sec4-xsend",
    accountScope: scopeA,
    snapshotKeys: [JSON.stringify(makeDraftObj("CROSS_SENT_A"))],
    coreApi: okCore,
    onlyIfPresentOnDisk: true,
  });
  assert.equal(pruneX.ok, true);
  assert.deepEqual(
    realSettings
      .readComposerDraft(bridgeR1.getConflictBackupDiskKey("conv-sec4-xsend", scopeA))
      ?.entries?.map((e) => extractText(e.value)),
    ["CROSS_KEEP_B"],
    "Sec #4: Window A sending draft written by Window B prunes sent A and keeps unsent B!",
  );
  // Ordinary conversation with ZERO backups -> onlyIfPresentOnDisk performs 0 disk writes!
  const writesBefore = writeCalls;
  const noopPrune = await bridgeR1.removeComposerDraftConflictBackups({
    conversationId: "conv-no-backups-ever",
    accountScope: scopeA,
    snapshotKeys: [JSON.stringify(makeDraftObj("NORMAL_MSG"))],
    coreApi: okCore,
    onlyIfPresentOnDisk: true,
  });
  assert.equal(noopPrune.ok, true);
  assert.equal(noopPrune.skipped, true);
  assert.equal(writeCalls, writesBefore, "Sec #4: ordinary send without disk backups performs ZERO disk writes!");
});

