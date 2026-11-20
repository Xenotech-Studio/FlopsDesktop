const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");

test("runtime bridge preserves compaction capability headers from an isolated HTTP service", async (t) => {
  const server = http.createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.setHeader("X-Flops-Compaction-Modes", "standard,extreme_latest_run");
    response.setHeader("X-Flops-Compaction-Request-Status", "1");
    response.end(JSON.stringify({ status: "idle" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const previous = process.env.FLOPS_RUNTIME_URL;
  process.env.FLOPS_RUNTIME_URL = `http://127.0.0.1:${server.address().port}`;
  const modulePath = path.resolve(__dirname, "../bridge/runtimeClient.js");
  delete require.cache[modulePath];
  try {
    const { requestRuntime } = require(modulePath);
    const payload = await requestRuntime("/core/chat/conversations/fixture/compact?request_id=request-123", {
      responseHeaders: ["X-Flops-Compaction-Modes", "X-Flops-Compaction-Request-Status"],
    });
    assert.equal(payload._response_headers["X-Flops-Compaction-Modes"], "standard,extreme_latest_run");
    assert.equal(payload._response_headers["X-Flops-Compaction-Request-Status"], "1");
  } finally {
    if (previous == null) delete process.env.FLOPS_RUNTIME_URL;
    else process.env.FLOPS_RUNTIME_URL = previous;
    delete require.cache[modulePath];
  }
});
