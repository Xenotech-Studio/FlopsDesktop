import test from "node:test";
import assert from "node:assert/strict";

import { createAssistantChatStreamSession } from "../src/lib/createAssistantChatStreamSession.js";

test("Desktop stream session shows per-round thinking heartbeat after 1s without overwriting existing blocks", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  globalThis.setTimeout = (cb, ms = 0) => {
    const id = nextId++;
    timers.set(id, { cb, fireAt: now + Math.max(0, ms) });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };
  const advance = (ms) => {
    const target = now + ms;
    while (true) {
      let earliest = null;
      for (const [id, entry] of timers.entries()) {
        if (entry.fireAt <= target && (!earliest || entry.fireAt < earliest.entry.fireAt)) {
          earliest = { id, entry };
        }
      }
      if (!earliest) break;
      now = earliest.entry.fireAt;
      timers.delete(earliest.id);
      earliest.entry.cb();
    }
    now = target;
  };

  try {
    let latestBlocks = [];
    let latestStreamingText = "";
    let latestStatus = "";
    const trailingHistory = [];

    const session = createAssistantChatStreamSession({
      panelId: "conv-test-1",
      coreApi: {},
      setStreamStatus: (s) => {
        latestStatus = s;
      },
      setCurrentAssistantBlocks: (b) => {
        latestBlocks = b;
      },
      setStreamingText: (t) => {
        latestStreamingText = t;
      },
      setTrailingThinkingText: (t) => {
        trailingHistory.push(t);
      },
    });

    const call1 = { run_id: "r1", request_id: "q1", step: 1, attempt: 1 };
    const call2 = { run_id: "r1", request_id: "q2", step: 2, attempt: 1 };

    // Step 1: fast tool call within 400ms -> zero thinking flicker.
    session.onEvent({ type: "v2_run", run_id: "r1" }, { replayed: false });
    session.onEvent({ type: "prefill_progress", phase: 0, text: "Thinking", elapsed_ms: 0 }, { replayed: false });
    session.onEvent({ type: "llm_call_start", llm_call: call1 }, { replayed: false });
    advance(400);
    assert.deepEqual(trailingHistory, []);

    session.onEvent({ content: "Checking time...", done: false, llm_call: call1 }, { replayed: false });
    session.onEvent({ type: "tool_call_start", index: 0, name: "get_current_time", llm_call: call1 }, { replayed: false });
    session.onEvent({ type: "llm_call_end", llm_call: call1 }, { replayed: false });
    session.onEvent({ type: "tool_result", index: 0, tool_name: "get_current_time", result: "12:00", llm_call: call1 }, { replayed: false });
    session.onEvent({ type: "step_complete", step: 1, llm_call: call1 }, { replayed: false });
    advance(50);
    assert.equal(session.getFinalText(), "Checking time...");
    assert.equal(latestBlocks.length, 2);
    assert.deepEqual(trailingHistory, []);

    // Step 2: slow wait > 1s -> shows trailing heartbeat AFTER existing blocks without altering blocks/finalText!
    session.onEvent({ type: "llm_call_start", llm_call: call2 }, { replayed: false });
    session.onEvent({ type: "prefill_progress", phase: 0, text: "Thinking", elapsed_ms: 0, llm_call: call2 }, { replayed: false });
    assert.equal(latestStatus, "thinking");
    advance(500);
    session.onEvent({ type: "prefill_progress", phase: 1, text: "Thinking .", elapsed_ms: 500, llm_call: call2 }, { replayed: false });
    assert.deepEqual(trailingHistory, []);

    advance(500);
    assert.equal(trailingHistory[trailingHistory.length - 1], "Thinking .");
    session.onEvent({ type: "prefill_progress", phase: 2, text: "Thinking ..", elapsed_ms: 1000, llm_call: call2 }, { replayed: false });
    assert.equal(trailingHistory[trailingHistory.length - 1], "Thinking ..");
    // Existing blocks and finalText are completely untouched!
    assert.equal(session.getFinalText(), "Checking time...");
    assert.equal(latestStreamingText, "Checking time...");
    assert.equal(session.getLocalAssistantBlocks().length, 2);

    // First valid output in step 2 immediately clears trailing thinking text.
    session.onEvent({ content: " It is 12:00.", done: false, llm_call: call2 }, { replayed: false });
    assert.equal(trailingHistory[trailingHistory.length - 1], null);
    assert.equal(session.getFinalText(), "Checking time... It is 12:00.");

    // Late heartbeat from step 2 never resurrects indicator.
    session.onEvent({ type: "prefill_progress", phase: 3, text: "Thinking ...", elapsed_ms: 2000, llm_call: call2 }, { replayed: false });
    assert.equal(trailingHistory[trailingHistory.length - 1], null);

    session.cancelPendingSync();
    assert.equal(timers.size, 0);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});
