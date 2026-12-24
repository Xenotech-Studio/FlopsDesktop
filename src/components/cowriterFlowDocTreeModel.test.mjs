import assert from "node:assert/strict";
import test from "node:test";

import {
  FLOPS_DRAFTS_SECTION_TITLE,
  buildFlowDocTreeIndex,
  getVisibleChildren,
  partitionFlowDocDrafts,
  stripDraftNodesFromCachedFlat,
} from "./cowriterFlowDocTreeModel.js";
import { resolveDraftVisibilityApiRoot } from "./draftVisibilityApiRoot.js";

test("FlopsDesktop dual-perspective draft partitioning and cache sanitization", () => {
  assert.equal(FLOPS_DRAFTS_SECTION_TITLE, "Flops草稿区");
  const flat = [
    { id: "root", type: "folder", parentId: null, name: "Root" },
    { id: "formal_1", type: "document", parentId: "root", name: "正式文档", createdAt: 1 },
    {
      id: "tmp",
      type: "folder",
      parentId: "root",
      name: "tmp",
      meta: { systemRole: "session_drafts_root", _draftSection: { role: "root", hasLegacyFormalChildren: false } },
    },
    {
      id: "sf_a",
      type: "folder",
      parentId: "tmp",
      name: "session-drafts-conv_a",
      createdAt: 10,
      meta: {
        systemRole: "session_draft_area",
        sessionId: "conv_a",
        _draftSection: { role: "session", sessionId: "conv_a", isCurrent: true, readOnly: false, conversationTitle: "会话A" },
      },
    },
    { id: "draft_a", type: "document", parentId: "sf_a", name: "草稿A", createdAt: 11 },
    {
      id: "sf_b",
      type: "folder",
      parentId: "tmp",
      name: "session-drafts-conv_b",
      createdAt: 20,
      meta: {
        systemRole: "session_draft_area",
        sessionId: "conv_b",
        _draftSection: { role: "session", sessionId: "conv_b", isCurrent: false, readOnly: true, conversationTitle: "会话B" },
      },
    },
    { id: "draft_b", type: "document", parentId: "sf_b", name: "草稿B", createdAt: 21 },
  ];

  const idx = buildFlowDocTreeIndex(flat);
  // Docs mode (Perspective B)
  const docsPart = partitionFlowDocDrafts(idx, "root", { mode: "all" });
  assert.equal(docsPart.showSection, true);
  assert.equal(docsPart.groups.length, 2);
  assert.equal(docsPart.groups.every((g) => !g.readOnly && !g.isCurrent), true);
  assert.deepEqual(
    getVisibleChildren(idx, "root", null, docsPart.hiddenInMainTreeIds).map((n) => n.id),
    ["formal_1"],
  );

  // Chat mode (Perspective A)
  const chatPart = partitionFlowDocDrafts(idx, "root", { mode: "session", currentConversationId: "conv_a" });
  assert.equal(chatPart.showSection, true);
  assert.equal(chatPart.groups[0].sessionId, "conv_a");
  assert.equal(chatPart.groups[0].isCurrent, true);
  assert.equal(chatPart.groups[0].readOnly, false);
  assert.equal(chatPart.groups[1].sessionId, "conv_b");
  assert.equal(chatPart.groups[1].readOnly, true);
  assert.equal(chatPart.readOnlyNodeIds.has("draft_b"), true);
  assert.equal(chatPart.readOnlyNodeIds.has("draft_a"), false);
  assert.equal(docsPart.readOnlyNodeIds.size, 0);

  // Empty ordinary user /tmp (without systemRole or session-drafts-* children) must NOT be hidden or protected!
  const plainTmpFlat = [
    { id: "root", type: "folder", parentId: null, name: "Root" },
    { id: "plain_tmp", type: "folder", parentId: "root", name: "tmp" },
  ];
  const plainTmpPart = partitionFlowDocDrafts(plainTmpFlat, "root", { mode: "all" });
  assert.equal(plainTmpPart.hiddenInMainTreeIds.has("plain_tmp"), false);
  assert.equal(plainTmpPart.protectedContainerIds.has("plain_tmp"), false);

  // Chat mode with missing/empty conversationId -> fail-closed, hide ALL drafts (never fall back to all!)
  const noCtxPart = partitionFlowDocDrafts(idx, "root", { mode: "session", currentConversationId: "" });
  assert.equal(noCtxPart.showSection, false);
  assert.equal(noCtxPart.totalItems, 0);
  assert.equal(noCtxPart.groups.length, 0);
  assert.deepEqual(
    getVisibleChildren(idx, "root", null, noCtxPart.hiddenInMainTreeIds).map((n) => n.id),
    ["formal_1"],
  );

  // Empty chat hides section; empty Docs mode keeps section (collapsed by default in UI)
  const emptyFlat = [
    { id: "root", type: "folder", parentId: null, name: "Root" },
    { id: "formal_1", type: "document", parentId: "root", name: "正式文档" },
  ];
  assert.equal(partitionFlowDocDrafts(emptyFlat, "root", { mode: "session", currentConversationId: "conv_a" }).showSection, false);
  assert.equal(partitionFlowDocDrafts(emptyFlat, "root", { mode: "all" }).showSection, true);

  // Cache sanitization strips all draft nodes before server response in chat mode
  const sanitized = stripDraftNodesFromCachedFlat(flat, "root");
  assert.deepEqual(sanitized.map((n) => n.id), ["root", "formal_1"]);

  // Docs mode resolves unlocked client titles, replaces encrypted sentinels with 未命名对话, and disambiguates duplicates without leaking IDs
  const titleFlat = [
    { id: "root", type: "folder", parentId: null, name: "Root" },
    { id: "tmp", type: "folder", parentId: "root", name: "tmp", meta: { systemRole: "session_drafts_root" } },
    { id: "sf_1", type: "folder", parentId: "tmp", name: "session-drafts-deadbeef0001", meta: { systemRole: "session_draft_area", sessionId: "deadbeef0001" } },
    { id: "d_1", type: "document", parentId: "sf_1", name: "稿1", updatedAt: 400 },
    { id: "sf_2", type: "folder", parentId: "tmp", name: "session-drafts-deadbeef0002", meta: { systemRole: "session_draft_area", sessionId: "deadbeef0002", _draftSection: { role: "session", sessionId: "deadbeef0002", conversationTitle: "[encrypted title]" } } },
    { id: "d_2", type: "document", parentId: "sf_2", name: "稿2", updatedAt: 300 },
    { id: "sf_3", type: "folder", parentId: "tmp", name: "session-drafts-deadbeef0003", meta: { systemRole: "session_draft_area", sessionId: "deadbeef0003" } },
    { id: "d_3", type: "document", parentId: "sf_3", name: "稿3", updatedAt: 200 },
    { id: "sf_4", type: "folder", parentId: "tmp", name: "session-drafts-deadbeef0004", meta: { systemRole: "session_draft_area", sessionId: "deadbeef0004" } },
    { id: "d_4", type: "document", parentId: "sf_4", name: "稿4", updatedAt: 100 },
  ];
  const titleRes = partitionFlowDocDrafts(titleFlat, "root", {
    mode: "all",
    conversationTitleById: new Map([
      ["deadbeef0001", "加密项目复盘"],
      ["deadbeef0003", "加密项目复盘"],
    ]),
  });
  assert.deepEqual(
    titleRes.groups.map((g) => g.label),
    ["加密项目复盘", "未命名对话", "加密项目复盘 (2)", "未命名对话 (2)"],
  );
  for (const g of titleRes.groups) {
    assert.doesNotMatch(g.label, /deadbeef|session-drafts|encrypted/i);
  }

  // Collision-free duplicate disambiguation (literal "周报 (2)" exists) + short-ID legacy sanitization
  const collisionFlat = [
    { id: "root", type: "folder", parentId: null, name: "Root" },
    { id: "tmp", type: "folder", parentId: "root", name: "tmp", meta: { systemRole: "session_drafts_root" } },
    { id: "sf_1", type: "folder", parentId: "tmp", name: "session-drafts-s1", meta: { systemRole: "session_draft_area", sessionId: "s1" } },
    { id: "d_1", type: "document", parentId: "sf_1", name: "稿1", updatedAt: 400 },
    { id: "sf_2", type: "folder", parentId: "tmp", name: "session-drafts-s2", meta: { systemRole: "session_draft_area", sessionId: "s2" } },
    { id: "d_2", type: "document", parentId: "sf_2", name: "稿2", updatedAt: 300 },
    { id: "sf_3", type: "folder", parentId: "tmp", name: "session-drafts-s3", meta: { systemRole: "session_draft_area", sessionId: "s3" } },
    { id: "d_3", type: "document", parentId: "sf_3", name: "稿3", updatedAt: 200 },
    { id: "sf_short", type: "folder", parentId: "tmp", name: "session-drafts-abc", meta: { systemRole: "session_draft_area", sessionId: "abc", _draftSection: { role: "session", sessionId: "abc", conversationTitle: "对话 · abc" } } },
    { id: "d_4", type: "document", parentId: "sf_short", name: "稿4", updatedAt: 100 },
  ];
  const colRes = partitionFlowDocDrafts(collisionFlat, "root", {
    mode: "all",
    conversationTitleById: new Map([
      ["s1", "周报"],
      ["s2", "周报"],
      ["s3", "周报 (2)"],
    ]),
  });
  assert.deepEqual(colRes.groups.map((g) => g.label), ["周报", "周报 (3)", "周报 (2)", "未命名对话"]);
  assert.equal(new Set(colRes.groups.map((g) => g.label)).size, colRes.groups.length);
});

test("DesktopChatComposerPill and ChatConversationPanel forward conversationTitleById to ComposerAttachWithFlowdoc", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const pillSrc = fs.readFileSync(path.join(dir, "DesktopChatComposerPill.jsx"), "utf8");
  const panelSrc = fs.readFileSync(path.join(dir, "ChatConversationPanel.jsx"), "utf8");

  assert.match(pillSrc, /conversationTitleById\s*=\s*null/);
  assert.match(pillSrc, /<ComposerAttachWithFlowdoc[\s\S]*?conversationTitleById=\{conversationTitleById\}/);

  const pillMounts = panelSrc.match(/<DesktopChatComposerPill[\s\S]*?\/>/g) || [];
  assert.equal(pillMounts.length, 2, "Expected 2 DesktopChatComposerPill mount sites in ChatConversationPanel.jsx");
  for (const m of pillMounts) {
    assert.match(m, /conversationTitleById=\{conversationTitleById\}/);
  }

  const chatTabSrc = fs.readFileSync(path.join(dir, "ChatTab.jsx"), "utf8");
  assert.match(chatTabSrc, /ConversationDraftVisibility/);
  const visSrc = fs.readFileSync(path.join(dir, "ConversationDraftVisibility.jsx"), "utf8");
  assert.match(visSrc, /resolveDraftVisibilityApiRoot/);
  assert.match(visSrc, /\$\{apiRoot\}\/conversations\/.*\/draft-visibility/);
  assert.doesNotMatch(visSrc, /\$\{base\}\/api\/conversations/);
});

test("resolveDraftVisibilityApiRoot avoids /api/api double prefix across Desktop apiBase forms", () => {
  assert.equal(resolveDraftVisibilityApiRoot("/api"), "/api");
  assert.equal(resolveDraftVisibilityApiRoot("/api/"), "/api");
  assert.equal(
    resolveDraftVisibilityApiRoot("https://flops.xenotech.studio/api"),
    "https://flops.xenotech.studio/api",
  );
  assert.equal(
    resolveDraftVisibilityApiRoot("https://flops.xenotech.studio/api/"),
    "https://flops.xenotech.studio/api",
  );
  assert.equal(
    resolveDraftVisibilityApiRoot("https://flops.xenotech.studio"),
    "https://flops.xenotech.studio/api",
  );
  assert.equal(
    resolveDraftVisibilityApiRoot("https://flops.xenotech.studio/"),
    "https://flops.xenotech.studio/api",
  );
  assert.equal(resolveDraftVisibilityApiRoot(""), "");
  assert.equal(resolveDraftVisibilityApiRoot(null), "");
});
