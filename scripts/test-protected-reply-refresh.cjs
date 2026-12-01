const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const babel = require("@babel/core");

function fixture() {
  const mod = { exports: {} };
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const timers = new Map();
  let clock = 0;
  let serial = 0;
  let foreground;
  const source = fs.readFileSync(path.join(__dirname, "../src/lib/watchProtectedReplies.js"), "utf8");
  const code = babel.transformSync(source, { babelrc: false, configFile: false,
    presets: [["@babel/preset-env", { targets: { node: "current" } }]] }).code;
  vm.runInNewContext(code, {
    exports: mod.exports, window, document, navigator: { onLine: true },
    require: () => ({ subscribeAppForeground: callback => { foreground = callback; return () => {}; } }),
    setTimeout: (callback, delay) => { timers.set(++serial, [clock + delay, callback]); return serial; },
    clearTimeout: id => timers.delete(id),
  });
  async function advance(ms) {
    const until = clock + ms;
    await new Promise(resolve => setImmediate(resolve));
    for (;;) {
      const next = [...timers].sort((left, right) => left[1][0] - right[1][0])[0];
      if (!next || next[1][0] > until) break;
      timers.delete(next[0]);
      clock = next[1][0];
      next[1][1]();
      await new Promise(resolve => setImmediate(resolve));
    }
    clock = until;
  }
  const dispatch = (type, detail) => window.dispatchEvent(new CustomEvent(type, { detail }));
  return { ...mod.exports, document, advance, dispatch, foreground: () => foreground() };
}

test("multiple visible conversations make one snapshot each and zero idle/background reads", async () => {
  const app = fixture();
  const counts = { first: 0, second: 0 };
  const shown = {};
  const monitors = Object.keys(counts).map(conversationId => app.watchProtectedReplies({
    conversationId,
    load: async () => { counts[conversationId] += 1; return { messages: [conversationId] }; },
    update: snapshot => { shown[conversationId] = snapshot; },
    invalidate: offerOnly => { if (!offerOnly) delete shown[conversationId]; },
  }));
  await app.advance(60_000);
  assert.deepEqual(counts, { first: 1, second: 1 });
  app.dispatch("flopsReplyUpdate", { conversationId: "first" });
  app.dispatch("flopsInboxConversationHistoryChanged", { conversationId: "first" });
  await app.advance(40);
  assert.deepEqual(counts, { first: 2, second: 1 });
  app.document.visibilityState = "hidden";
  app.document.dispatchEvent(new Event("visibilitychange"));
  app.dispatch("flopsReplyUpdate", { conversationId: "second" });
  await app.advance(60_000);
  assert.deepEqual(counts, { first: 2, second: 1 });
  assert.deepEqual(shown, {});
  app.document.visibilityState = "visible";
  app.document.dispatchEvent(new Event("visibilitychange"));
  await app.advance(40);
  assert.deepEqual(counts, { first: 3, second: 2 });
  monitors.forEach(monitor => monitor.stop());
  app.dispatch("flopsReplyUpdate", { conversationId: "first" });
  await app.advance(60_000);
  assert.deepEqual(counts, { first: 3, second: 2 });
});

test("measure old renderer at two open conversations over 60 idle seconds",
  { skip: !process.env.FLOPS_MEASURE_REPLY_BASELINE }, () => {
    const source = execFileSync("git", ["show", "ddc5a3a:src/components/ProtectedReplyThread.jsx"], {
      cwd: path.join(__dirname, ".."), encoding: "utf8",
    });
    const code = babel.transformSync(source, { babelrc: false, configFile: false,
      presets: [["@babel/preset-env", { targets: { node: "current" } }], "@babel/preset-react"] }).code;
    const exports = {};
    const timers = [];
    const operations = [];
    const react = { useEffect: effect => effect(), useRef: initial => ({ current: initial }),
      useState: initial => [initial, () => {}], useImperativeHandle() {} };
    let now = 0;
    vm.runInNewContext(code, { exports, AbortController, window: new EventTarget(),
      require: name => name === "react" ? react : {},
      setTimeout: (callback, delay) => timers.push({ callback, at: now + delay }) });
    for (const conversationId of ["first", "second"]) {
      exports.default({ conversationId, enabled: true, onEditing() {},
        nativeReply: async input => { operations.push(input.operation); return {}; } });
    }
    while (timers[0].at < 60_000) {
      const timer = timers.shift();
      now = timer.at;
      timer.callback();
    }
    assert.equal(operations.filter(operation => operation === "options").length, 60);
    assert.equal(operations.filter(operation => operation === "history").length, 60);
  });

test("disconnect and revocation discard in-flight history and reconcile after reconnect", async () => {
  const app = fixture();
  let resolveOld;
  let reads = 0;
  const shown = [];
  const watcher = app.watchProtectedReplies({
    conversationId: "first",
    load: async () => ++reads === 1 ? new Promise(resolve => { resolveOld = resolve; }) : {},
    update: value => shown.push(value),
    invalidate: () => shown.push(null),
  });
  await app.advance(40);
  app.dispatch("flopsInboxDisconnected");
  app.dispatch("flopsReplyAuthorizationChanged", { conversationId: "first" });
  resolveOld({ messages: ["old binding"] });
  await app.advance(60_000);
  assert.equal(reads, 1);
  assert.deepEqual(shown, [null, null]);
  app.dispatch("flopsInboxReconnected");
  await app.advance(40);
  assert.equal(reads, 2);
  assert.deepEqual(shown.at(-1), {});
  watcher.stop();
});

test("legacy servers only retry after a terminal run and errors have bounded backoff", async () => {
  const app = fixture();
  let reads = 0;
  let failing = false;
  const watcher = app.watchProtectedReplies({
    conversationId: "first",
    load: async () => { reads += 1; return failing ? { retry: true } : { legacy: true }; },
    update() {}, invalidate() {},
  });
  await app.advance(60_000);
  assert.equal(reads, 1);
  app.dispatch("flopsInboxConversationRun", { conversationId: "first", running: false });
  await app.advance(60_000);
  assert.equal(reads, 5);
  failing = true;
  app.foreground();
  await app.advance(60_000);
  assert.equal(reads, 9);
  watcher.stop();
});
