import { test } from "node:test";
import assert from "node:assert/strict";
import { hasConversationAgentMessages as hasMessages } from "../conversationAgentSwitch.js";

test("empty, system, tool and injected events do not require confirmation", () => {
  assert.equal(hasMessages([]), false);
  assert.equal(hasMessages([
    { role: "task_event" },
    { role: "assistant", content: "(empty)", blocks: [{ type: "tool" }, { type: "task_event" }, { type: "user_injection" }] },
  ], [
    { role: "system", content: "system" }, { role: "tool", content: "result" },
    { role: "user", isMeta: true }, { role: "user", metadata: { isMeta: "true" } },
    { role: "user", arrival: "injection" },
  ]), false);
});

test("loaded user/assistant records and optimistic user messages require confirmation", () => {
  assert.equal(hasMessages([{ role: "user", content: "hello" }]), true);
  assert.equal(hasMessages([{ role: "assistant", blocks: [{ type: "text", content: "hello" }] }]), true);
  // assistant 只调用工具、没有正文，仍然是真实 assistant 消息。
  assert.equal(hasMessages([], [{ role: "assistant", tool_calls: [{ id: "t1" }] }]), true);
  assert.equal(hasMessages([], [{ role: "user", content: [{ type: "image_url" }] }]), true);
});
