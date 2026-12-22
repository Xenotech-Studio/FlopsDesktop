import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { loadRawMessagesThroughIndex } from "../src/utils/contextCompressNavigation.mjs";
import {
  formatConversationContextCompressionSummary,
  getConversationContextCompressionStats,
} from "../src/utils/formatUsage.js";
import { rawMessagesToLocal } from "../src/utils/messageTransform.js";
import { resolveContextCompressDividerPlacement } from "../src/flops-chat-ui/utils/resolveContextCompressDividerPlacement.js";

const allMessages = Array.from({ length: 10 }, (_, index) => ({
  id: `m-${index}`,
  role: index % 2 === 0 ? "user" : "assistant",
  content: `fixture-${index}`,
}));

test("counts only a valid active summary in the full raw-message coordinate system", () => {
  const conversation = {
    messages: allMessages.slice(8),
    active_context_summary_id: "summary-1",
    context_summaries: [{ id: "summary-1", covers_exclusive_end: 4 }],
  };
  assert.deepEqual(getConversationContextCompressionStats(conversation, 10), {
    total: 10,
    covered: 4,
    active: true,
    activeSummary: conversation.context_summaries[0],
  });
  assert.deepEqual(getConversationContextCompressionStats({ ...conversation, active_context_summary_id: null }, 10), {
    total: 10, covered: 0, active: false, activeSummary: null,
  });
  assert.equal(getConversationContextCompressionStats(conversation, 3), null);
  assert.equal(getConversationContextCompressionStats(conversation, undefined), null);
});

test("formats covered and active counts only from consistent trusted stats", () => {
  assert.equal(formatConversationContextCompressionSummary({ total: 731, covered: 602, active: true }),
    "已压缩 602 条，活跃 129 条");
  assert.equal(formatConversationContextCompressionSummary({ total: 731, covered: 0, active: false }),
    "已压缩 0 条，活跃 731 条");
  assert.equal(formatConversationContextCompressionSummary(null), "压缩范围未知");
  assert.equal(formatConversationContextCompressionSummary({ total: 10, covered: 11, active: true }), "压缩范围未知");
  assert.equal(formatConversationContextCompressionSummary({ total: 10, covered: 2, active: false }), "压缩范围未知");
});

test("loads isolated HTTP pages through the active boundary and resolves a real visual placement", async (t) => {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://fixture.test");
    const before = Number(url.searchParams.get("before_index"));
    const limit = Number(url.searchParams.get("limit"));
    const start = Math.max(0, before - limit);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({
      messages: allMessages.slice(start, before),
      window: { total: allMessages.length, returned_start: start, has_older: start > 0, user_count_before: 0 },
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const loaded = await loadRawMessagesThroughIndex({
    targetIndex: 4,
    initialMessages: allMessages.slice(8),
    initialWindow: { total: 10, viewStart: 8, hasOlder: true, userCountBefore: 4 },
    pageSize: 2,
    fetchPage: async ({ before_index, limit }) => {
      const response = await fetch(`http://127.0.0.1:${port}/messages?before_index=${before_index}&limit=${limit}`);
      return response.json();
    },
  });

  assert.equal(loaded.window.viewStart, 4);
  assert.deepEqual(loaded.messages.map((message) => message.id), allMessages.slice(4).map((message) => message.id));
  const local = rawMessagesToLocal(loaded.messages);
  const placement = resolveContextCompressDividerPlacement({
    messageCount: local.length,
    rawMessages: loaded.messages,
    contextSummaries: [{ id: "summary-1", covers_exclusive_end: 4 }],
    activeContextSummaryId: "summary-1",
    rawViewOffset: loaded.window.viewStart,
    rawTotal: loaded.window.total,
  });
  assert.equal(placement.kind, "beforeIndex");
  assert.equal(placement.insertBeforeIndex, 0);
  assert.equal(placement.coversExclusiveEndRaw, 4);
});

test("aborts pagination on conversation change instead of applying a stale page", async () => {
  let active = true;
  const loaded = await loadRawMessagesThroughIndex({
    targetIndex: 2,
    initialMessages: allMessages.slice(8),
    initialWindow: { total: 10, viewStart: 8 },
    pageSize: 2,
    fetchPage: async () => {
      active = false;
      return { messages: allMessages.slice(6, 8), window: { total: 10, returned_start: 6 } };
    },
    shouldContinue: () => active,
  });
  assert.equal(loaded, null);
});

test("places the divider while tool results are still arriving", () => {
  const rawMessages = [
    { role: "user", content: "start" },
    { role: "assistant", content: "checking", tool_calls: [
      { id: "a", function: { name: "first" } },
      { id: "b", function: { name: "second" } },
    ] },
  ];
  for (const [end, block] of [[1, 0], [2, 1], [3, 2]]) {
    const placement = resolveContextCompressDividerPlacement({
      messageCount: 2,
      rawMessages,
      contextSummaries: [{ id: "summary", covers_exclusive_end: end }],
      activeContextSummaryId: "summary",
    });
    assert.equal(placement.kind, "insideAssistantBlocks");
    assert.equal(placement.assistantMessageIndex, 1);
    assert.equal(placement.insertBeforeBlockIndex, block);
    if (end < 3) rawMessages.push({ role: "tool", tool_call_id: end === 1 ? "a" : "b", content: "ok" });
  }
});
