import assert from "node:assert/strict";
import { test } from "node:test";
import {
  conversationResumeSuggestion, latestConversationInstant,
  prependConversationResumeSuggestion, resolveReplySuggestionOptions,
} from "../src/lib/conversationResumeSuggestion.js";
import { resetResumeInbox, resumeInboxEvidence, updateResumeInbox } from "../src/lib/conversationResumeInbox.js";

const hour = 3_600_000;
const now = Date.parse("2026-11-01T12:00:00Z");

test("uses elapsed hours until 24 hours, then whole elapsed days", () => {
  assert.equal(conversationResumeSuggestion(now - 3 * hour + 1, now), null);
  assert.equal(conversationResumeSuggestion(now + hour, now), null);
  assert.equal(conversationResumeSuggestion(null, now), null);
  assert.deepEqual(conversationResumeSuggestion(now - 3 * hour, now), {
    text: "3 小时过去了，我们之前在聊什么来着？",
    nextChange: now + hour,
  });
  assert.match(conversationResumeSuggestion(now - 24 * hour + 1, now).text, /^23 小时过去了/);
  assert.match(conversationResumeSuggestion(now - 24 * hour, now).text, /^1 天过去了/);
  assert.equal(conversationResumeSuggestion(now - 52 * hour, now).text, "2 天过去了，我们之前在聊什么来着？");
});

test("uses the latest conversation turn, excluding tool and task rows and retaining opaque turns", () => {
  const user = { role: "user", metadata: { timestamp: "2026-11-01T11:00:00+00:00" } };
  const opaque = { role: "assistant", content_ciphertext: "ciphertext", created_at: now / 1000 };
  assert.equal(latestConversationInstant([user, opaque, { role: "tool" },
    { role: "user", kind: "task_event" }, { role: "user", isMeta: true }]), now);
  assert.equal(latestConversationInstant([user]), now - hour);
  assert.equal(latestConversationInstant([user, { role: "assistant" }]), null);
  assert.equal(latestConversationInstant([user, { role: "assistant", created_at: "invalid" }]), null);
});

test("replaces model options with the 3-hour resume suggestion only when resumeText is active", () => {
  const options = ["进展如何", "桌面客户端怎么更新？"];
  assert.deepEqual(
    resolveReplySuggestionOptions("3 小时过去了，我们之前在聊什么来着？", options),
    ["3 小时过去了，我们之前在聊什么来着？"],
  );
  assert.deepEqual(
    resolveReplySuggestionOptions("3 小时过去了，我们之前在聊什么来着？", null),
    ["3 小时过去了，我们之前在聊什么来着？"],
  );
  // When resumeText is null (<3h, running tasks, or unknown background-task status), keep model options intact.
  assert.strictEqual(resolveReplySuggestionOptions(null, options), options);
  assert.deepEqual(options, ["进展如何", "桌面客户端怎么更新？"]);
});

test("prioritizes one local suggestion without mutating or duplicating model options", () => {
  const options = ["一", "续聊", "三"];
  assert.deepEqual(prependConversationResumeSuggestion("续聊", options), ["续聊", "一", "三"]);
  assert.deepEqual(prependConversationResumeSuggestion("四", options), ["四", "一", "续聊"]);
  assert.strictEqual(prependConversationResumeSuggestion(null, options), options);
  assert.deepEqual(options, ["一", "续聊", "三"]);
});

test("requires complete inbox evidence and invalidates only affected conversation histories", () => {
  const account = "account";
  const update = event => updateResumeInbox(event, account);
  const evidence = id => resumeInboxEvidence(account, id);
  resetResumeInbox(account);
  assert.equal(evidence("one"), null);
  update({ type: "inbox_snapshot", running: {}, tasks: {} });
  assert.equal(evidence("one"), null);
  update({ type: "inbox_snapshot", running: {}, tasks: { one: ["task"] }, cloud_tasks: {} });
  assert.equal(evidence("one"), null);
  const two = evidence("two");
  assert.ok(two);
  assert.equal(resumeInboxEvidence("another account", "two"), null);
  update({ type: "task_status", conversation_id: "one", task_id: "task", status: "exited" });
  const one = evidence("one");
  assert.ok(one);
  update({ type: "cloud_background", cloud_revision: "2", cloud_tasks: { one: { cloud: { kind: "flops_conversation" } } } });
  assert.equal(evidence("one"), null);
  update({ type: "cloud_background", cloud_revision: "3", cloud_tasks: {} });
  assert.notEqual(evidence("one"), one);
  update({ type: "conversation_run", conversation_id: "one", running: true });
  assert.equal(evidence("one"), null);
  update({ type: "conversation_run", conversation_id: "one", running: false });
  const afterRun = evidence("one");
  assert.ok(afterRun);
  update({ type: "conversation_history_changed", conversation_id: "one" });
  assert.notEqual(evidence("one"), afterRun);
  assert.equal(evidence("two"), two);
  resetResumeInbox(account);
  assert.equal(evidence("two"), null);
});

test("cloud_background null transitions evidence to unknown and recovers on subsequent healthy cloud_background", () => {
  const account = "account-cloud-recover";
  const update = event => updateResumeInbox(event, account);
  const evidence = id => resumeInboxEvidence(account, id);
  resetResumeInbox(account);

  // 1. Healthy idle snapshot -> evidence valid.
  update({ type: "inbox_snapshot", running: {}, tasks: {}, cloud_tasks: {}, cloud_revision: "10" });
  const initial = evidence("c1");
  assert.ok(initial);

  // 2. Transient cloud_background failure (cloud_tasks: null) -> unknown (null).
  update({ type: "cloud_background", cloud_tasks: null, cloud_revision: "11" });
  assert.equal(evidence("c1"), null);
  assert.equal(evidence("c2"), null);

  // 3. Executor task starts on c2 while cloud is unknown -> base deltas are STILL tracked!
  update({ type: "task_status", conversation_id: "c2", task_id: "exec-1", status: "running" });
  assert.equal(evidence("c2"), null);

  // 4. Stale older healthy cloud_background revision is ignored; stays unknown.
  update({ type: "cloud_background", cloud_tasks: {}, cloud_revision: "10" });
  assert.equal(evidence("c1"), null);

  // 5. Healthy newer cloud_background arrives on the SAME SSE connection -> c1 recovers, c2 stays busy!
  update({ type: "cloud_background", cloud_tasks: {}, cloud_revision: "12" });
  const recovered = evidence("c1");
  assert.ok(recovered);
  assert.notEqual(recovered, initial);
  assert.equal(evidence("c2"), null);

  // 6. Initial snapshot with cloud_tasks: null also recovers once healthy cloud_background arrives.
  update({ type: "inbox_snapshot", running: {}, tasks: {}, cloud_tasks: null, cloud_revision: "20" });
  assert.equal(evidence("c1"), null);
  update({ type: "cloud_background", cloud_tasks: {}, cloud_revision: "21" });
  assert.ok(evidence("c1"));
  // External-wait terminal states & executor disconnected reap clear busy state instead of marking unknown.
  for (const terminalStatus of ["succeeded", "expired", "timed_out", "revoked", "disconnected"]) {
    const tid = `xw_${terminalStatus}`;
    update({ type: "task_status", conversation_id: "c1", task_id: tid, status: "running" });
    assert.equal(evidence("c1"), null);
    update({ type: "task_status", conversation_id: "c1", task_id: tid, status: terminalStatus });
    assert.ok(evidence("c1"), `expected ${terminalStatus} to restore evidence`);
  }
  resetResumeInbox(null);
});
