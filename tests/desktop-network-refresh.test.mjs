import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import { createRequire } from "node:module";

import { installDesktopNetwork } from "../src/lib/desktopNetwork.mjs";

const require = createRequire(import.meta.url);

const TICKET_OLD = "A".repeat(43);
const TICKET_NEW = "B".repeat(43);

function startMockGatewayServer({ expectedTicket, statusOnBadTicket = 403 }) {
  const hits = { http: [], ws: [] };
  const server = http.createServer((req, res) => {
    const ticket = req.headers["x-flops-desktop-gateway"] || "";
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      hits.http.push({ url: req.url, method: req.method, ticket, body });
      if (ticket !== expectedTicket) {
        res.writeHead(statusOnBadTicket, { "Content-Type": "text/plain" });
        res.end("Desktop authorization required");
        return;
      }
      if (req.url === "/api/conversations/forbidden-test") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "upstream_forbidden" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url, body, ticket }));
    });
  });

  server.on("upgrade", (req, socket) => {
    const [, ticket, ...rest] = req.url.split("/");
    const forwardedPath = "/" + rest.join("/");
    hits.ws.push({ url: req.url, ticket, forwardedPath });
    if (ticket !== expectedTicket) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash("sha1")
      .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    // Send a single unmasked server text frame: {"type":"ready"}
    const payload = Buffer.from(JSON.stringify({ type: "ready" }), "utf8");
    const header = Buffer.from([0x81, payload.length]);
    socket.write(Buffer.concat([header, payload]));
    socket.on("data", () => {
      // Close cleanly when client sends cancel/finish
      socket.write(Buffer.from([0x88, 0x02, 0x03, 0xe8]));
      socket.end();
    });
    socket.on("error", () => {});
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, port, hits });
    });
  });
}

async function getDeadLoopbackPort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

function makeFakeWebSocketClass(behaviorByUrl) {
  const attempts = [];
  class FakeWS {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.binaryType = "blob";
      this.bufferedAmount = 0;
      this.extensions = "";
      this.protocol = "";
      this.sent = [];
      attempts.push(this);
      const action = behaviorByUrl(url, this);
      queueMicrotask(() => action(this));
    }
    send(data) {
      this.sent.push(data);
    }
    close(code = 1000, reason = "") {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code, reason, wasClean: true });
    }
  }
  return { FakeWS, attempts };
}

test("DesktopWebSocket transparently recovers from stale dead wsPort after Core restart (first-click ASR)", async () => {
  const origFetch = globalThis.fetch;
  const origWS = globalThis.WebSocket;
  try {
    const oldPort = 19901;
    const newPort = 19902;
    let refreshCalls = 0;
    const { FakeWS, attempts } = makeFakeWebSocketClass((url) => {
      if (url.includes(`:${oldPort}/`)) {
        return (sock) => {
          sock.readyState = 3;
          sock.onerror?.({ type: "error" });
          sock.onclose?.({ code: 1006, reason: "", wasClean: false });
        };
      }
      if (url.includes(`:${newPort}/${TICKET_NEW}/api/ws/asr`)) {
        return (sock) => {
          sock.readyState = 1;
          sock.onopen?.({ type: "open" });
          sock.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
        };
      }
      if (url === "ws://127.0.0.1:9/non-flops") {
        return () => {};
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    globalThis.WebSocket = FakeWS;

    installDesktopNetwork(
      { enabled: true, httpPort: oldPort, wsPort: oldPort, ticket: TICKET_OLD },
      {
        refreshGateway: async () => {
          refreshCalls += 1;
          return { enabled: true, httpPort: newPort, wsPort: newPort, ticket: TICKET_NEW };
        },
      },
    );

    const events = [];
    const ws = new WebSocket("wss://flops.xenotech.studio/api/ws/asr?access_token=fixture");
    ws.binaryType = "arraybuffer";
    assert.ok(ws instanceof WebSocket);

    await new Promise((resolve, reject) => {
      ws.onopen = () => events.push("open");
      ws.onerror = () => {
        events.push("error");
        reject(new Error("error must not surface when gateway recovers"));
      };
      ws.onmessage = (ev) => {
        events.push(`msg:${ev.data}`);
        resolve();
      };
    });

    assert.equal(refreshCalls, 1);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].binaryType, "arraybuffer");
    assert.deepEqual(events, ["open", 'msg:{"type":"ready"}']);
    ws.send(JSON.stringify({ type: "cancel" }));
    assert.deepEqual(attempts[1].sent, ['{"type":"cancel"}']);
    ws.close();

    // Non-Flops WebSocket bypasses gateway and retains instanceof WebSocket + original url
    const other = new WebSocket("ws://127.0.0.1:9/non-flops");
    assert.ok(other instanceof WebSocket);
    assert.equal(other.url, "ws://127.0.0.1:9/non-flops");
  } finally {
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWS;
  }
});

test("DesktopWebSocket surfaces error cleanly without infinite retry when gateway did not change", async () => {
  const origFetch = globalThis.fetch;
  const origWS = globalThis.WebSocket;
  try {
    const samePort = 19903;
    let refreshCalls = 0;
    const { FakeWS, attempts } = makeFakeWebSocketClass(() => (sock) => {
      sock.readyState = 3;
      sock.onerror?.({ type: "error" });
      sock.onclose?.({ code: 1006, reason: "", wasClean: false });
    });
    globalThis.WebSocket = FakeWS;

    installDesktopNetwork(
      { enabled: true, httpPort: samePort, wsPort: samePort, ticket: TICKET_OLD },
      {
        refreshGateway: async () => {
          refreshCalls += 1;
          return { enabled: true, httpPort: samePort, wsPort: samePort, ticket: TICKET_OLD };
        },
      },
    );

    const events = [];
    const ws = new WebSocket("wss://flops.xenotech.studio/api/ws/asr?access_token=fixture");
    await new Promise((resolve) => {
      ws.onerror = () => events.push("error");
      ws.onclose = (ev) => {
        events.push(`close:${ev.code}`);
        resolve();
      };
    });

    assert.equal(refreshCalls, 1);
    assert.equal(attempts.length, 1);
    assert.deepEqual(events, ["error", "close:1006"]);
  } finally {
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWS;
  }
});

test("DesktopWebSocket close() during in-flight refresh aborts retry cleanly without leaking a zombie socket", async () => {
  const origFetch = globalThis.fetch;
  const origWS = globalThis.WebSocket;
  try {
    const oldPort = 19904;
    const newPort = 19905;
    let resolveRefresh;
    const { FakeWS, attempts } = makeFakeWebSocketClass(() => (sock) => {
      sock.readyState = 3;
      sock.onerror?.({ type: "error" });
      sock.onclose?.({ code: 1006, reason: "", wasClean: false });
    });
    globalThis.WebSocket = FakeWS;

    installDesktopNetwork(
      { enabled: true, httpPort: oldPort, wsPort: oldPort, ticket: TICKET_OLD },
      {
        refreshGateway: () =>
          new Promise((resolve) => {
            resolveRefresh = () => resolve({ enabled: true, httpPort: newPort, wsPort: newPort, ticket: TICKET_NEW });
          }),
      },
    );

    const closed = [];
    const ws = new WebSocket("wss://flops.xenotech.studio/api/ws/asr?access_token=fixture");
    ws.onclose = (ev) => closed.push(ev.code);

    // Wait until refresh is in flight
    for (let i = 0; i < 10 && !resolveRefresh; i++) {
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(resolveRefresh, "refresh should have started");
    ws.close(1000, "user_cancel");
    resolveRefresh();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(attempts.length, 1, "must not spawn a second socket after caller closed");
    assert.deepEqual(closed, [1000]);
  } finally {
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWS;
  }
});

test("Renderer fetch recovers once on dead httpPort or stale 403 ticket, preserves POST body, and keeps genuine upstream 403", async () => {
  const origFetch = globalThis.fetch;
  const origWS = globalThis.WebSocket;
  const deadPort = await getDeadLoopbackPort();
  const live = await startMockGatewayServer({ expectedTicket: TICKET_NEW });
  try {
    let refreshCalls = 0;
    installDesktopNetwork(
      { enabled: true, httpPort: deadPort, wsPort: deadPort, ticket: TICKET_OLD },
      {
        refreshGateway: async () => {
          refreshCalls += 1;
          return { enabled: true, httpPort: live.port, wsPort: live.port, ticket: TICKET_NEW };
        },
      },
    );

    // 1) Dead old port -> refreshes once and replays POST body
    const r1 = await fetch("https://flops.xenotech.studio/api/conversations/c1/realtime/calls/k1/end", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer fixture" },
      body: JSON.stringify({ reason: "hangup" }),
    });
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.ok, true);
    assert.equal(j1.body, '{"reason":"hangup"}');
    assert.equal(refreshCalls, 1);

    // 2) Genuine upstream 403 on SAME gateway -> refreshes once, sees same key, returns 403 without second upstream hit
    const beforeHits = live.hits.http.length;
    const r2 = await fetch("https://flops.xenotech.studio/api/conversations/forbidden-test", {
      headers: { Authorization: "Bearer fixture" },
    });
    assert.equal(r2.status, 403);
    assert.equal(live.hits.http.length - beforeHits, 1);
    assert.equal(refreshCalls, 2);
  } finally {
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWS;
    await new Promise((r) => live.server.close(r));
  }
});

test("Real loopback WebSocket handshake + frame flow through DesktopWebSocket after stale port recovery", async () => {
  if (typeof globalThis.WebSocket !== "function") return;
  const origFetch = globalThis.fetch;
  const origWS = globalThis.WebSocket;
  const deadPort = await getDeadLoopbackPort();
  const live = await startMockGatewayServer({ expectedTicket: TICKET_NEW });
  try {
    let refreshCalls = 0;
    installDesktopNetwork(
      { enabled: true, httpPort: deadPort, wsPort: deadPort, ticket: TICKET_OLD },
      {
        refreshGateway: async () => {
          refreshCalls += 1;
          return { enabled: true, httpPort: live.port, wsPort: live.port, ticket: TICKET_NEW };
        },
      },
    );

    const msg = await new Promise((resolve, reject) => {
      const ws = new WebSocket("wss://flops.xenotech.studio/api/ws/asr?access_token=fixture");
      const timer = setTimeout(() => reject(new Error("timeout")), 5000);
      ws.onmessage = (ev) => {
        clearTimeout(timer);
        ws.send(JSON.stringify({ type: "cancel" }));
        ws.close();
        resolve(JSON.parse(ev.data));
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("unexpected ws error"));
      };
    });

    assert.deepEqual(msg, { type: "ready" });
    assert.equal(refreshCalls, 1);
    assert.equal(live.hits.ws.length, 1);
    assert.equal(live.hits.ws[0].forwardedPath, "/api/ws/asr?access_token=fixture");
  } finally {
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWS;
    await new Promise((r) => live.server.close(r));
  }
});

test("main/businessNetwork.js desktopGateway({ refresh: true }) and invalidateGateway() clear stale cache cleanly", async () => {
  const Module = require("node:module");
  const origLoad = Module._load;
  const fakeDirectFetchCalls = [];
  const fakeDirectSession = {
    async setProxy() {},
    webRequest: { onBeforeRequest() {} },
    async fetch(url, opts) {
      fakeDirectFetchCalls.push({ url, ticket: opts?.headers?.get?.("X-Flops-Desktop-Gateway") });
      if (url.includes(":19910/")) {
        const err = new Error("ECONNREFUSED");
        err.code = "ECONNREFUSED";
        throw err;
      }
      return { status: 200, async json() { return { ok: true }; } };
    },
  };
  const fakeDefaultSession = {
    async setProxy() {},
    webRequest: { onBeforeRequest() {} },
  };
  const runtimeServer = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ version: 1, saved: true, core_effective: true, restart_required: false }));
  });
  await new Promise((r) => runtimeServer.listen(0, "127.0.0.1", r));
  const runtimePort = runtimeServer.address().port;
  const prevUrl = process.env.FLOPS_RUNTIME_URL;
  process.env.FLOPS_RUNTIME_URL = `http://127.0.0.1:${runtimePort}`;

  const bnPath = require.resolve("../main/businessNetwork.js");
  const rcPath = require.resolve("../bridge/runtimeClient.js");
  delete require.cache[bnPath];
  delete require.cache[rcPath];

  Module._load = function (request, parent, isMain) {
    if (request === "electron") {
      return {
        session: {
          defaultSession: fakeDefaultSession,
          fromPartition: () => fakeDirectSession,
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const bn = require("../main/businessNetwork.js");
    await bn.initialize();

    let generation = 1;
    let loadCount = 0;
    bn.configureGateway(async () => {
      loadCount += 1;
      return generation === 1
        ? { enabled: true, httpPort: 19910, wsPort: 19911, ticket: TICKET_OLD }
        : { enabled: true, httpPort: 19920, wsPort: 19921, ticket: TICKET_NEW };
    });

    const g1 = await bn.desktopGateway();
    assert.equal(g1.httpPort, 19910);
    assert.equal(loadCount, 1);

    // Cached read does not reload
    const g1Again = await bn.desktopGateway();
    assert.equal(g1Again.httpPort, 19910);
    assert.equal(loadCount, 1);

    // Core restarts -> generation 2 -> businessFetch fails on 19910, refreshes once, succeeds on 19920
    generation = 2;
    const res = await bn.businessFetch("https://flops.xenotech.studio/api/conversations/c1/meta", {
      headers: { Authorization: "Bearer fixture" },
    });
    assert.equal(res.status, 200);
    assert.equal(loadCount, 2);
    assert.equal(fakeDirectFetchCalls.length, 2);
    assert.ok(fakeDirectFetchCalls[0].url.includes(":19910/"));
    assert.ok(fakeDirectFetchCalls[1].url.includes(":19920/"));

    // Explicit invalidateGateway() forces next desktopGateway() to reload
    bn.invalidateGateway();
    await bn.desktopGateway();
    assert.equal(loadCount, 3);
  } finally {
    Module._load = origLoad;
    delete require.cache[bnPath];
    delete require.cache[rcPath];
    if (prevUrl === undefined) delete process.env.FLOPS_RUNTIME_URL;
    else process.env.FLOPS_RUNTIME_URL = prevUrl;
    await new Promise((r) => runtimeServer.close(r));
  }
});
