import assert from "node:assert/strict";
import test from "node:test";

import { EXTREME_COMPACTION_MODE, readManualCompactionCapability } from "./manualCompactionCapability.js";

test("enables extreme only when both additive capability headers confirm it", () => {
  assert.equal(readManualCompactionCapability({}).extreme, false);
  assert.equal(readManualCompactionCapability({ _response_headers: {
    "X-Flops-Compaction-Modes": `standard,${EXTREME_COMPACTION_MODE}`,
  } }).extreme, false);
  assert.equal(readManualCompactionCapability({ _response_headers: {
    "X-Flops-Compaction-Modes": `standard, ${EXTREME_COMPACTION_MODE}`,
    "X-Flops-Compaction-Request-Status": "1",
  } }).extreme, true);
});
