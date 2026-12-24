import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  partitionFlowDocDrafts,
  resolveDraftVisibilityApiRoot,
} from "./cowriterFlowDocTreeModel.js";

test("resolveDraftVisibilityApiRoot normalizes desktopApiBase without doubling /api", () => {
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
  assert.equal(resolveDraftVisibilityApiRoot("/api"), "/api");
  assert.equal(resolveDraftVisibilityApiRoot("/api/"), "/api");
  assert.equal(resolveDraftVisibilityApiRoot(""), "");
});

test("partitionFlowDocDrafts honors server readOnly boolean without forcing non-readOnly cross-session grants read-only", () => {
  const flat = [
    { id: "root", type: "folder", parentId: null, name: "Root" },
    { id: "tmp", type: "folder", parentId: "root", name: "tmp", meta: { systemRole: "session_drafts_root" } },
    {
      id: "sf_ro",
      type: "folder",
      parentId: "tmp",
      name: "session-drafts-conv_ro",
      meta: {
        systemRole: "session_draft_area",
        sessionId: "conv_ro",
        _draftSection: { role: "session", sessionId: "conv_ro", isCurrent: false, readOnly: true, conversationTitle: "只读草稿" },
      },
    },
    { id: "doc_ro", type: "document", parentId: "sf_ro", name: "只读稿" },
    {
      id: "sf_rw",
      type: "folder",
      parentId: "tmp",
      name: "session-drafts-conv_rw",
      meta: {
        systemRole: "session_draft_area",
        sessionId: "conv_rw",
        _draftSection: { role: "session", sessionId: "conv_rw", isCurrent: false, conversationTitle: "可读写授权草稿" },
      },
    },
    { id: "doc_rw", type: "document", parentId: "sf_rw", name: "授权稿" },
  ];

  const part = partitionFlowDocDrafts(flat, "root", {
    mode: "session",
    currentConversationId: "conv_cur",
  });
  assert.equal(part.showSection, true);
  assert.equal(part.readOnlyNodeIds.has("doc_ro"), true);
  assert.equal(part.readOnlyNodeIds.has("doc_rw"), false);
});

test("ChatTab mounts ConversationDraftVisibility and component targets /conversations/*/draft-visibility", () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const chatTabSrc = fs.readFileSync(path.join(dir, "ChatTab.jsx"), "utf8");
  const visSrc = fs.readFileSync(path.join(dir, "ConversationDraftVisibility.jsx"), "utf8");

  assert.match(chatTabSrc, /import ConversationDraftVisibility from "\.\/ConversationDraftVisibility\.jsx";/);
  assert.match(
    chatTabSrc,
    /<ConversationDraftVisibility[\s\S]*?conversationId=\{conversationInfoSummary\.id\}[\s\S]*?apiBase=\{desktopApiBase\}[\s\S]*?accessToken=\{desktopAccessToken\}[\s\S]*?conversationTitleById=\{conversationTitleById\}/,
  );
  assert.match(visSrc, /resolveDraftVisibilityApiRoot\(apiBase\)/);
  assert.match(visSrc, /\$\{apiRoot\}\/conversations\/\$\{encodeURIComponent\(cid\)\}\/draft-visibility/);
  assert.doesNotMatch(visSrc, /\/api\/conversations\//, "Must use apiRoot to avoid /api/api/ double prefix");
});
