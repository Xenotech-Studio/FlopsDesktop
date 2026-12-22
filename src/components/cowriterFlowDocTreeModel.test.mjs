import assert from "node:assert/strict";
import test from "node:test";

import {
  FLOPS_DRAFTS_SECTION_TITLE,
  buildFlowDocTreeIndex,
  getVisibleChildren,
  partitionFlowDocDrafts,
  stripDraftNodesFromCachedFlat,
} from "./cowriterFlowDocTreeModel.js";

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
});
