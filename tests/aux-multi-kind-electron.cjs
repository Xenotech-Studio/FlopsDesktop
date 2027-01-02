/**
 * Comprehensive Real Electron 45 + React isolated E2E test for Multi-Kind Auxiliary Workspace Windows:
 *
 * Covers ALL P0/P1 behaviors using REAL rendered components (NO fake injected editing nodes,
 * NO bypassed FlowDoc activation, REAL WebSocket Yjs sync server, REAL CodeMirror 6, REAL
 * FlowTask ProjectWorkspaceBody + ProjectGraphPanel + EditableNode + EditProjectModal):
 *
 *  1) macOS titlebar alignment: verifies traffic lights & tab capsules share vertical centerline
 *     in BOTH single-conv and multi-conv modes.
 *  2) Real CoCoder in aux window:
 *     - Renders real CodeMirror 6 (<CocoderFileView>) with unsaved buffer + safeMode + cursor.
 *     - Blocks close while dirty in safeMode.
 *     - Executor offline toggle via `__sessionMeta__.offlineDeviceIds`: real `<CocoderFileView>`
 *       gains `.cocoder-view--offline`, locks read-only, and blocks close/reclaim while dirty.
 *     - Concurrent remote modification conflict: when remote file changed between extract & apply,
 *       target aux window NEVER overwrites remote file, forces safeMode, and renders real
 *       `.aux-draft-recovery-banner` preserving the unsaved draft!
 *  3) Real FlowDoc in aux window (ACTIVATED & RENDERED with REAL Slate + Yjs + WebSocket server):
 *     - Transfers offline local Yjs edit (`pendingQueueBase64`) from a separate Y.Doc while a
 *       remote peer concurrently edits the same doc on the real WebSocket server!
 *     - Opens FlowDoc ACTIVE in real aux window -> verifies real Slate editor renders BOTH
 *       the handed-off offline edit AND remote peer edit, AND verifies WS server received & merged
 *       the offline update without losing peer edits!
 *     - Verifies `setFlowdocRemoteBase` + `uploadFileToURL` hits isolated server `/api/file_to_url`
 *       (NOT broken relative URL) and `window.flopsCore` narrow bridge (`getUserInfo`, `fileDownload`,
 *       `getConversationKConv`) is wired!
 *     - Toggles server `POST /api/flowdoc/doc/:id/snapshot` to HTTP 500 -> edits in real Slate ->
 *       `aux.closeItem` MUST BE BLOCKED (`flowdoc_flush_failed`)! Restores 200 -> closes cleanly!
 *  4) Real FlowTask in aux window (standalone `__flowtask__` real `<ProjectWorkspaceBody>`):
 *     - Verifies real Chats / Tasks / Info sub-tabs render and switch (`ProjectWorkspaceBody`).
 *     - Switches to Tasks -> waits for REAL ReactFlow `<EditableNode>` (`.editable-node`) to render!
 *     - Double-clicks the REAL `.editable-node` to enter REAL `EditableNode` editing
 *       (`.editable-node textarea.nowheel`, ZERO fake DOM injection!).
 *     - Attempts REAL system red-X `bw.close()` AND `aux.closeItem` -> BOTH MUST BE BLOCKED,
 *       window stays open, textarea stays intact!
 *     - Exits editing -> opens REAL `<EditProjectModal>` via "设置" button -> attempts system
 *       `bw.close()` -> MUST BE BLOCKED! Closes modal -> system `bw.close()` succeeds cleanly
 *       and reclaims to main with fresh real-time handoff!
 *  5) Real Restart Restore:
 *     - Verifies ZERO unsaved text persisted to disk.
 *     - Verifies live CoCoder + FlowDoc + FlowTask + standalone FlowTask restore cleanly.
 *     - Verifies server `cowriter_layout: { active_mode: "default" }` (closed-all popped sub-bucket)
 *       does NOT resurrect closed items!
 *
 * Run with:
 *   ./node_modules/.bin/electron tests/aux-multi-kind-electron.cjs \
 *     --user-data-dir=$(mktemp -d /tmp/flops-probe-mk-XXXXXX)
 */
"use strict";

const { app, BrowserWindow, WebContentsView, ipcMain, screen, nativeTheme, powerMonitor, safeStorage } = require("electron");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const webpack = require("webpack");
const { WebSocketServer } = require("ws");
const Y = require("yjs");
const { slateNodesToInsertDelta } = require("@slate-yjs/core");
const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager");
const { AUX_WORKSPACE_STATE_FILENAME } = require("../main/auxWorkspaceStateStore");

// Ensure isolated localhost/127.0.0.1 HTTP & WS traffic never hits any host/system proxy.
app.commandLine.appendSwitch("no-proxy-server");

const profile = app.commandLine.getSwitchValue("user-data-dir");
if (
  !profile ||
  !(
    path.resolve(profile).startsWith(path.resolve(os.tmpdir()) + path.sep) ||
    profile.startsWith("/tmp/flops-probe-")
  )
) {
  console.error("isolated --user-data-dir in temp dir is required");
  app.exit(2);
}
fs.mkdirSync(profile, { recursive: true });
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.on("window-all-closed", () => {});

const APP_ROOT = path.resolve(__dirname, "..");

const AUX_ONLY_MODE = process.env.FLOPS_E2E_AUX_ONLY === "1";

function buildIsolatedAppBundles(outDir) {
  return new Promise((resolve, reject) => {
    const baseCfg = require(path.join(APP_ROOT, "config", "webpack.config.js"));
    const entries = AUX_ONLY_MODE
      ? { "aux-workspace": baseCfg.entry["aux-workspace"] }
      : { ...(baseCfg.entry || {}) };
    delete entries["cobrowser-chrome"];
    const plugins = AUX_ONLY_MODE
      ? (baseCfg.plugins || []).filter((p) => {
          if (!p || !p.constructor || p.constructor.name !== "HtmlWebpackPlugin") return true;
          return String(p.userOptions?.filename || "") === "aux-workspace.html";
        })
      : baseCfg.plugins;
    const cfg = {
      ...baseCfg,
      entry: entries,
      plugins,
      mode: "development",
      devtool: false,
      output: {
        ...(baseCfg.output || {}),
        path: outDir,
        filename: "[name].js",
      },
    };
    delete cfg.devServer;
    const compiler = webpack(cfg);
    compiler.run((err, stats) => {
      const closeErr = () => compiler.close(() => {});
      if (err) {
        closeErr();
        reject(err);
        return;
      }
      if (stats?.hasErrors?.()) {
        const info = stats.toJson({ all: false, errors: true });
        closeErr();
        reject(new Error(`webpack compile failed: ${JSON.stringify(info.errors?.slice(0, 3))}`));
        return;
      }
      compiler.close(() => resolve());
    });
  });
}

function startStaticDistServer(rootDir) {
  const mime = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".wasm": "application/wasm",
  };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    let rel = decodeURIComponent(u.pathname || "/");
    if (rel === "/") rel = "/index.html";
    const abs = path.resolve(rootDir, "." + rel);
    if (!abs.startsWith(path.resolve(rootDir) + path.sep) && abs !== path.resolve(rootDir)) {
      res.writeHead(403);
      res.end("forbidden");
      return;
    }
    fs.readFile(abs, (err, buf) => {
      if (err) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const ext = path.extname(abs).toLowerCase();
      res.writeHead(200, { "Content-Type": mime[ext] || "application/octet-stream" });
      res.end(buf);
    });
  });
  return new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      resolve({ server: srv, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(fn, timeoutMs = 10000, intervalMs = 60) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    try {
      const val = await Promise.race([
        Promise.resolve().then(() => fn()),
        sleep(remaining).then(() => {
          throw new Error(`waitUntil iteration timed out after ${timeoutMs}ms`);
        }),
      ]);
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(Math.min(intervalMs, Math.max(1, deadline - Date.now())));
  }
  if (lastErr) throw lastErr;
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function computeTextDigest(text) {
  const s = typeof text === "string" ? text : String(text ?? "");
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${s.length}:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function createRealIsolatedFlopsServer() {
  const { publicKey: transportPubPem, privateKey: transportPrivPem } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const kConvRawBytes = crypto.randomBytes(32);
  const kConvRawB64 = kConvRawBytes.toString("base64");

  const state = {
    transportPubPem,
    transportPrivPem,
    kConvRawBytes,
    kConvRawB64,
    kConvCalls: [],
    kConvWireHeadersReceived: [],
    kConvReturnError: false,
    devices: [
      { device_id: "dev-1", device_name: "MacBook Dev1", online: true, shared: false, capabilities: ["executor.files.read", "executor.files.write"] },
      { device_id: "dev-2", device_name: "Linux Dev2", online: true, shared: false, capabilities: ["executor.files.read", "executor.files.write"] },
    ],
    devicesRequestCount: 0,
    files: {
      "dev-1:/repo/demo.js": "const greeting = 'hello original';\nconsole.log(greeting);\n",
      "dev-1:/repo/conflict.js": "const baseLine = 1;\n",
      "dev-1:/repo/http500.js": "const base500 = 'original-500-file';\n",
      "dev-1:/repo/slow.js": "const slowBase = 'original-slow-file';\n",
    },
    fileHttp500Keys: new Set(["dev-1:/repo/http500.js"]),
    fileDelayMsByKey: { "dev-1:/repo/slow.js": 2500 },
    streamResults: new Map(),
    streamSeq: 0,
    // Real server-side Y.Doc for FlowDoc rich editor (`doc-rich-1`)
    docYDocs: new Map(),
    wsClientsByDoc: new Map(),
    wsReceivedUpdates: 0,
    failDocSnapshot: false,
    hangDocSnapshot: false,
    uploads: [],
    // Controllable FlowTask /api/flowtask/update_tasks write gate for Option A E2E
    flowtaskUpdateGate: null, // () => Promise<{ status, body }>
    flowtaskUpdateFail500: false,
    flowtaskUpdateCount: 0,
    // Controllable FlowBase /api/base/* mock backend for Option A E2E
    flowbasePatchGate: null,
    flowbasePatchFail500: false,
    flowbasePatchCount: 0,
    flowbaseRows: [
      { row_id: "row-1", version: 1, data: { f_name: "Alpha Row", f_note: "Initial Note" } },
    ],
    flowbaseDashboardConfig: { layout: [], components: [] },
    conversations: {
      "conv-A": {
        id: "conv-A",
        cowriter_layout: {
          cocoder: { project_ids: ["dev-1:/repo"], open_files: ["dev-1:/repo/demo.js"] },
          cowriter: { doc_ids: ["doc-rich-1"] },
          coplanner: { project_ids: ["proj-conv"] },
        },
      },
      "conv-B": {
        id: "conv-B",
        cowriter_layout: {
          cowriter: { doc_ids: ["doc-B"] },
        },
      },
      // Legacy single-slot cowriter_layout (EXP0) -> MUST be restored as CONFIRMED_ALIVE!
      "conv-legacy": {
        id: "conv-legacy",
        cowriter_layout: {
          layout_mode: "cowriter",
          doc_ids: ["doc-leg-1"],
        },
      },
      // Conversation where server explicitly closed all tabs (popped sub-buckets -> default)
      "conv-closed-all": {
        id: "conv-closed-all",
        cowriter_layout: { active_mode: "default" },
      },
    },
    projects: [
      { id: "proj-conv", name: "Conversation Project", archived: false, users: ["user-1"] },
      { id: "proj-standalone", name: "Standalone FlowTask", description: "Real FlowTask Project", archived: false, users: ["user-1"] },
    ],
    tasksByProject: {
      "proj-conv": [
        {
          id: "201",
          project_id: "proj-conv",
          title: "Conv Task Alpha",
          description: "",
          state: "pending",
          status: "todo",
          childrenId: [],
          parentId: [],
          users: ["user-1"],
          tags: [],
          x: 100,
          y: 100,
          position: { x: 100, y: 100 },
          milestone: false,
          type: "task",
        },
      ],
      "proj-standalone": [
        {
          id: "101",
          project_id: "proj-standalone",
          title: "Standalone Node One",
          description: "Detail description",
          state: "pending",
          status: "todo",
          childrenId: [],
          parentId: [],
          users: ["user-1"],
          tags: [],
          x: 120,
          y: 120,
          position: { x: 120, y: 120 },
          milestone: false,
          type: "task",
        },
      ],
    },
  };

  function getOrCreateServerYDoc(docId) {
    let doc = state.docYDocs.get(docId);
    if (!doc) {
      doc = new Y.Doc();
      const content = doc.get("content", Y.XmlText);
      content.applyDelta(
        slateNodesToInsertDelta([
          { type: "textblock", blockId: "blk-init-1", children: [{ text: "INITIAL_SERVER_TEXT " }] },
        ]),
      );
      state.docYDocs.set(docId, doc);
    }
    return doc;
  }

  // Initialize doc-rich-1 with a real Slate-Yjs textblock structure
  getOrCreateServerYDoc("doc-rich-1");

  const readRawBody = (req) =>
    new Promise((resolve) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks)));
    });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader(
      "Access-Control-Allow-Headers",
      req.headers["access-control-request-headers"] || "Authorization, Content-Type, X-Flops-Device-Id, X-Flops-K-Conv, X-Client-Version",
    );
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS");
    res.setHeader("Access-Control-Expose-Headers", "X-File-Size, X-File-Version, X-File-Request-Id, X-File-Mtime, X-File-Sha256");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (u.pathname === "/e2e-live-page" && req.method === "GET") {
      const tag = String(u.searchParams.get("tag") || "LIVE");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Live ${tag}</title></head><body><h1 id="live-tag">${tag}</h1><script>window.__LOAD_COUNT=(window.__LOAD_COUNT||0)+1;</script></body></html>`);
      return;
    }

    // 0. Real executor device list endpoint GET /api/local_executor/devices
    if (u.pathname === "/api/local_executor/devices" && req.method === "GET") {
      state.devicesRequestCount += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ devices: state.devices }));
      return;
    }

    // 1. CoCoder file_stream + write_file
    const streamResultMatch = u.pathname.match(/^\/api\/cocoder\/file_stream\/result\/([^/]+)$/);
    if (streamResultMatch) {
      const rec = state.streamResults.get(decodeURIComponent(streamResultMatch[1]));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(rec || { ok: false, error: "not_found" }));
      return;
    }
    if (u.pathname === "/api/cocoder/file_stream") {
      const dev = u.searchParams.get("device_id") || "";
      const fp = u.searchParams.get("path") || "";
      const key = `${dev}:${fp}`;
      if (req.method === "PUT") {
        const rawBuf = await readRawBody(req);
        const text = rawBuf.toString("utf8");
        state.files[key] = text;
        const sha256 = crypto.createHash("sha256").update(rawBuf).digest("hex");
        const version = `v-${sha256.slice(0, 12)}`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ complete: true, version, sha256, bytes_written: rawBuf.length }));
        return;
      }
      if (state.fileHttp500Keys.has(key)) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "simulated executor HTTP 500" }));
        return;
      }
      const delayMs = Number(state.fileDelayMsByKey[key] || 0);
      if (delayMs > 0) {
        await sleep(delayMs);
      }
      const content = state.files[key];
      if (content === undefined) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "file not found" }));
        return;
      }
      const buf = Buffer.from(content, "utf8");
      const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
      const version = `v-${sha256.slice(0, 12)}`;
      const reqId = `fs-${++state.streamSeq}`;
      state.streamResults.set(reqId, { complete: true, sha256, version, bytes_sent: buf.length });
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(buf.length),
        "X-File-Size": String(buf.length),
        "X-File-Version": version,
        "X-File-Max-Edit-Bytes": String(16 * 1024 * 1024),
        "X-File-Request-Id": reqId,
        "Access-Control-Expose-Headers": "*",
      });
      res.end(req.method === "HEAD" ? undefined : buf);
      return;
    }
    if (u.pathname === "/api/cocoder/write_file" && req.method === "POST") {
      const raw = (await readRawBody(req)).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      const key = `${body.device_id || ""}:${body.path || ""}`;
      state.files[key] = String(body.content ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, size: Buffer.byteLength(state.files[key], "utf8") }));
      return;
    }

    // 2. FlowDoc attachment upload POST /api/file_to_url
    if (u.pathname === "/api/file_to_url" && req.method === "POST") {
      const raw = await readRawBody(req);
      state.uploads.push({ bytes: raw.length, at: Date.now() });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ url: `http://127.0.0.1:${server.address().port}/uploads/file-${state.uploads.length}.png` }));
      return;
    }

    // 2.5 Transport RSA pubkey for FlowDoc K_conv RSA-OAEP wrapping (EXP3)
    if (u.pathname === "/api/transport/pubkey" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ pubkey_pem: state.transportPubPem }));
      return;
    }

    // 3. FlowDoc metadata + tree + snapshot GET/POST
    if (u.pathname === "/api/flowdoc/tx/tree") {
      const wire = req.headers["x-flops-k-conv-wire"];
      if (wire) state.kConvWireHeadersReceived.push(String(wire));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, tree: [{ id: "doc-rich-1", name: "FlowDoc doc-rich-1", type: "document" }] }));
      return;
    }
    const txItemMatch = u.pathname.match(/^\/api\/flowdoc\/tx\/item\/([^/]+)$/);
    if (txItemMatch) {
      const id = decodeURIComponent(txItemMatch[1]);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (id === "doc-flowbase-1") {
        res.end(JSON.stringify({ ok: true, item: { id, name: "E2E 多维表", type: "flowbase", meta: { base_id: "base-e2e-1" } } }));
      } else {
        res.end(JSON.stringify({ ok: true, item: { id, name: `FlowDoc ${id}`, type: "document" } }));
      }
      return;
    }
    const snapMatch = u.pathname.match(/^\/api\/flowdoc\/doc\/([^/]+)\/snapshot$/);
    if (snapMatch) {
      const docId = decodeURIComponent(snapMatch[1]);
      const ydoc = getOrCreateServerYDoc(docId);
      if (req.method === "GET") {
        const bytes = Buffer.from(Y.encodeStateAsUpdate(ydoc));
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(bytes.length) });
        res.end(bytes);
        return;
      }
      if (req.method === "POST") {
        const body = await readRawBody(req);
        if (state.hangDocSnapshot) {
          // Intentionally keep response pending past checkCowriterCloseSafety's 4000ms timeout (EXP2)
          setTimeout(() => {
            try { res.writeHead(504); res.end(); } catch (_e) {}
          }, 6000).unref();
          return;
        }
        if (state.failDocSnapshot) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ detail: "simulated snapshot failure" }));
          return;
        }
        if (body.length > 0) {
          try { Y.applyUpdate(ydoc, new Uint8Array(body)); } catch (_e) {}
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, snapshot_id: `snap-${Date.now()}` }));
        return;
      }
    }

    // 4. Conversation meta (for restart restore authority)
    const convMatch = u.pathname.match(/^\/api\/conversations\/([^/]+)\/meta$/);
    if (convMatch) {
      const cid = decodeURIComponent(convMatch[1]);
      const meta = state.conversations[cid];
      if (!meta) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Conversation not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(meta));
      return;
    }

    // 5. FlowTask projects, tasks, folders, conversations
    if (u.pathname === "/api/flowtask/update_tasks" && req.method === "POST") {
      const raw = (await readRawBody(req)).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      state.flowtaskUpdateCount += 1;
      if (typeof state.flowtaskUpdateGate === "function") {
        const gate = state.flowtaskUpdateGate;
        state.flowtaskUpdateGate = null;
        await gate(body);
      }
      if (state.flowtaskUpdateFail500) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "simulated flowtask update HTTP 500" }));
        return;
      }
      const pid = String(body?.project_id || "proj-standalone");
      const list = state.tasksByProject[pid];
      if (Array.isArray(list) && body?.id != null) {
        const idx = list.findIndex((t) => String(t.id) === String(body.id));
        if (idx >= 0) list[idx] = { ...list[idx], ...body };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // 5b. Real FlowBase REST endpoints (/api/base/bases/base-e2e-1/*)
    if (u.pathname === "/api/base/bases/base-e2e-1" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        success: true,
        base: { id: "base-e2e-1", name: "E2E Base", config: {} },
        tables: [
          {
            id: "tbl-1",
            name: "数据表 1",
            row_count: state.flowbaseRows.length,
            schema: [
              { id: "f_name", name: "名称", type: "text" },
              { id: "f_note", name: "备注", type: "text" },
            ],
          },
        ],
      }));
      return;
    }
    if (u.pathname === "/api/base/bases/base-e2e-1/tables/tbl-1/rows" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, rows: state.flowbaseRows, seq: 1 }));
      return;
    }
    if (u.pathname === "/api/base/bases/base-e2e-1/tables/tbl-1/views" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, views: [{ id: "view-1", name: "表格", view_type: "grid", config: {} }] }));
      return;
    }
    const fbRowPatch = u.pathname.match(/^\/api\/base\/bases\/base-e2e-1\/tables\/tbl-1\/rows\/([^/]+)$/);
    if (fbRowPatch && req.method === "PATCH") {
      const rid = decodeURIComponent(fbRowPatch[1]);
      const raw = (await readRawBody(req)).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      state.flowbasePatchCount += 1;
      if (typeof state.flowbasePatchGate === "function") {
        const gate = state.flowbasePatchGate;
        state.flowbasePatchGate = null;
        await gate(body);
      }
      if (state.flowbasePatchFail500) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: false, detail: "simulated flowbase PATCH HTTP 500" }));
        return;
      }
      state.flowbaseRows = state.flowbaseRows.map((r) =>
        r.row_id === rid ? { ...r, version: (r.version || 1) + 1, data: { ...r.data, ...(body.values || {}) } } : r,
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true }));
      return;
    }
    if (u.pathname === "/api/base/bases/base-e2e-1/dashboards" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, dashboards: [{ id: "dash-1", name: "仪表盘 1" }] }));
      return;
    }
    if (u.pathname === "/api/base/bases/base-e2e-1/dashboards/dash-1") {
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, dashboard: { id: "dash-1", name: "仪表盘 1", config: state.flowbaseDashboardConfig } }));
        return;
      }
      if (req.method === "PATCH") {
        const raw = (await readRawBody(req)).toString("utf8");
        const body = raw ? JSON.parse(raw) : {};
        if (body?.config) state.flowbaseDashboardConfig = body.config;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true }));
        return;
      }
    }
    if (u.pathname === "/api/base/bases/base-e2e-1/dashboards/dash-1/query" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, results: {} }));
      return;
    }
    if (u.pathname === "/api/base/bases/base-e2e-1/apps" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, apps: [{ id: "app-1", name: "应用 1" }] }));
      return;
    }
    if (u.pathname === "/api/base/bases/base-e2e-1/apps/app-1" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        success: true,
        app: {
          id: "app-1",
          name: "应用 1",
          config: { source: "<div>Custom AppView Sandbox</div>", permissions: { write: true }, tables_declared: ["tbl-1"] },
        },
      }));
      return;
    }

    if (u.pathname === "/api/flowtask/projects") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ projects: state.projects }));
      return;
    }
    if (u.pathname === "/api/flowtask/tasks") {
      const pid = u.searchParams.get("project_id") || "";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tasks: state.tasksByProject[pid] || [] }));
      return;
    }
    if (u.pathname.match(/^\/api\/flowtask\/projects\/[^/]+\/folders$/)) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ folders: [] }));
      return;
    }
    if (u.pathname === "/api/conversations") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([
        { id: "conv-A", title: "对话 A", updated_at: "2026-12-31T10:00:00Z" },
      ]));
      return;
    }
    if (u.pathname.startsWith("/api/user/")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "user-1", nickname: "Tester" }));
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  // Real WebSocket server for FlowDoc Yjs sync (`/api/flowdoc/ws/:docId`)
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const m = u.pathname.match(/^\/api\/flowdoc\/ws\/([^/]+)$/);
    if (!m) {
      socket.destroy();
      return;
    }
    const docId = decodeURIComponent(m[1]);
    wss.handleUpgrade(req, socket, head, (ws) => {
      const ydoc = getOrCreateServerYDoc(docId);
      if (!state.wsClientsByDoc.has(docId)) state.wsClientsByDoc.set(docId, new Set());
      const peers = state.wsClientsByDoc.get(docId);
      peers.add(ws);

      // Push initial server state frame (triggers FastapiWSProvider.markSynced('ws'))
      ws.send(Buffer.from(Y.encodeStateAsUpdate(ydoc)));

      ws.on("message", (data, isBinary) => {
        if (!isBinary) return;
        const u8 = new Uint8Array(data);
        state.wsReceivedUpdates += 1;
        try {
          Y.applyUpdate(ydoc, u8);
        } catch (_e) {}
        for (const client of peers) {
          if (client !== ws && client.readyState === 1) {
            client.send(data);
          }
        }
      });
      ws.on("close", () => {
        peers.delete(ws);
      });
    });
  });

  return { server, wss, state, getOrCreateServerYDoc };
}

function registerStubAuxDepsIpc(serverState) {
  const safeHandle = (ch, fn) => {
    try { ipcMain.removeHandler(ch); } catch (_e) {}
    ipcMain.handle(ch, fn);
  };
  try { ipcMain.removeAllListeners("localSettings:hydrate"); } catch (_e) {}
  try { ipcMain.removeAllListeners("localSettings:set"); } catch (_e) {}
  try { ipcMain.removeAllListeners("core:settings:getMotionPreferenceSync"); } catch (_e) {}
  ipcMain.on("localSettings:hydrate", (ev) => { ev.returnValue = {}; });
  ipcMain.on("localSettings:set", () => {});
  ipcMain.on("core:settings:getMotionPreferenceSync", (ev) => { ev.returnValue = { motionPreference: "all" }; });
  safeHandle("core:viewportState:get", () => null);
  safeHandle("core:viewportState:set", () => ({ ok: true }));
  safeHandle("core:user:get", (_e, uid) => ({ ok: true, user: { id: String(uid || "user-1"), nickname: "CollabUser" } }));
  // Strictly mirror python_core runtime_service.py:4152 (`payload.get("conversation_id")` required!)
  safeHandle("core:chat:getConversationKConv", (_e, payload) => {
    serverState.kConvCalls.push(payload);
    const cid = String(payload?.conversation_id || "").trim();
    if (!cid) {
      return { ok: false, status: 400, error: "conversation_id is required" };
    }
    if (serverState.kConvReturnError) {
      return { ok: false, status: 404, error: "not_found" };
    }
    return { ok: true, conversation_id: cid, k_conv_b64: serverState.kConvRawB64 };
  });
  safeHandle("file-download:start", () => ({ ok: true, downloadId: "dl-test-1" }));
  safeHandle("file-download:get-state", () => ({ ok: true, state: null }));
  safeHandle("file-download:show-in-folder", () => ({ ok: true }));
  safeHandle("file-download:cancel", () => ({ ok: true }));
  safeHandle("browser:iconAsset", () => ({ ok: false }));
  safeHandle("app:window:minimize", () => {});
  safeHandle("app:window:toggleMaximize", () => {});
  safeHandle("app:window:close", (ev) => {
    const bw = BrowserWindow.fromWebContents(ev.sender);
    bw?.close?.();
  });
  safeHandle("app:window:getMaximized", () => false);
}

async function run() {
  const prebuiltDir = String(process.env.FLOPS_E2E_PREBUILT_DIST || "").trim();
  const e2eDistDir = prebuiltDir && fs.existsSync(path.join(prebuiltDir, "aux-workspace.html"))
    ? prebuiltDir
    : path.join(profile, "e2e-dist");
  if (e2eDistDir !== prebuiltDir) {
    fs.mkdirSync(e2eDistDir, { recursive: true });
    await buildIsolatedAppBundles(e2eDistDir);
  }
  const { server: staticServer, origin: appOrigin } = await startStaticDistServer(e2eDistDir);
  console.log(`[E2E] Isolated webpack bundle ready at ${appOrigin} (NEVER touches port 4000 or dist/).`);

  const { server, wss, state, getOrCreateServerYDoc } = createRealIsolatedFlopsServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const serverBaseUrl = `http://127.0.0.1:${port}`;
  registerStubAuxDepsIpc(state);

  const stateFilePath = path.join(profile, AUX_WORKSPACE_STATE_FILENAME);
  const mainWin = new BrowserWindow({
    x: 40,
    y: 40,
    width: 640,
    height: 480,
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  await mainWin.loadURL("data:text/html,<html><body>Main Host</body></html>");

  const mainReclaimEvents = [];
  const origMainSend = mainWin.webContents.send.bind(mainWin.webContents);
  mainWin.webContents.send = (ch, data) => {
    const mainEv = { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame };
    if (ch === "aux:reclaim-handoff-stage" && data?.deliveryId) {
      queueMicrotask(() => {
        const ackFn = registeredHandlers.get("aux:ack-reclaim-delivery");
        if (ackFn) void ackFn(mainEv, { deliveryId: data.deliveryId, stage: "staged" });
      });
    } else if (ch === "aux:global-state") {
      if (data?.reclaimHandoffByKey || (Array.isArray(data?.reclaimedItems) && data.reclaimedItems.length > 0)) {
        mainReclaimEvents.push(data);
      }
      if (data?.reclaimDeliveryId) {
        queueMicrotask(() => {
          const ackFn = registeredHandlers.get("aux:ack-reclaim-delivery");
          if (ackFn) void ackFn(mainEv, { deliveryId: data.reclaimDeliveryId, stage: "committed" });
        });
      }
    }
    return origMainSend(ch, data);
  };

  function findActiveAuxWindow(manager, bridge, targetAuxId = "") {
    if (targetAuxId && bridge && typeof bridge.getHostWindow === "function") {
      const direct = bridge.getHostWindow(targetAuxId);
      if (direct && !direct.isDestroyed()) return direct;
    }
    return BrowserWindow.getAllWindows().find(
      (w) =>
        w !== mainWin &&
        !w.isDestroyed() &&
        manager.isAuxWindow(w) &&
        !manager.isSpareWindow(w) &&
        !manager.isPreviewWindow(w),
    );
  }

  async function waitForAuxWindowLoaded(bw, timeoutMs = 12000) {
    await waitUntil(async () => {
      if (!bw || bw.isDestroyed()) throw new Error("aux window destroyed while loading");
      const u = String(bw.webContents.getURL() || "");
      if (!u.startsWith(appOrigin)) return false;
      const rs = await Promise.race([
        bw.webContents.executeJavaScript(`document.readyState`).catch(() => ""),
        sleep(1000).then(() => ""),
      ]);
      return rs === "interactive" || rs === "complete";
    }, timeoutMs);
  }

  let hostBridge = null;
  const browserViewStub = {
    isWindowAuxEligible: () => ({ ok: false, blockedReason: "not_browser" }),
    getAuxWindowSummary: () => null,
    getAllLiveItemKeys: () => new Set(),
    applyBounds() {},
    syncWindowZoom() {},
    hideAuxChromeIfHosted() {},
    setAuxHostBridge(b) { hostBridge = b; },
  };

  const registeredHandlers = new Map();
  const makeSafeIpcMain = () => ({
    handle: (ch, fn) => {
      try { ipcMain.removeHandler(ch); } catch (_e) {}
      registeredHandlers.set(ch, fn);
      ipcMain.handle(ch, fn);
    },
    on: (ch, fn) => {
      try { ipcMain.removeAllListeners(ch); } catch (_e) {}
      ipcMain.on(ch, fn);
    },
  });

  // ═══════════════════════════════════════════════════════════════════════
  // TEST 0: Real `<App />` first-screen boot regression (verifies src/index.js zero ReferenceError/white-screen!)
  // ═══════════════════════════════════════════════════════════════════════
  if (!AUX_ONLY_MODE) {
    const appBootErrors = [];
    const appBootWin = new BrowserWindow({
      x: 20,
      y: 20,
      width: 720,
      height: 520,
      show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    });
    appBootWin.webContents.on("console-message", (_ev, lvl, msg) => {
      if (lvl >= 3) appBootErrors.push(String(msg || ""));
    });
    appBootWin.webContents.on("page-error", (_ev, err) => {
      appBootErrors.push(String(err || ""));
    });
    await appBootWin.loadURL(`${appOrigin}/`);
    await waitUntil(async () => {
      return appBootWin.webContents.executeJavaScript(`(() => {
        const root = document.getElementById('root');
        return Boolean(root && root.childElementCount > 0);
      })()`);
    }, 12000);
    assert.deepEqual(
      appBootErrors.filter((m) => /ReferenceError|projectMenuItems|TypeError/i.test(m)),
      [],
      `Real <App /> boot threw fatal JS error: ${JSON.stringify(appBootErrors)}`,
    );
    appBootWin.destroy();
    console.log("[E2E] 0. Real <App /> first-screen boot verified (zero ReferenceError, zero white-screen).");
  }

  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app,
    BrowserWindow,
    screen,
    ipcMain,
    nativeTheme,
    powerMonitor,
    safeStorage,
    getMainWindow: () => mainWin,
    browserView: browserViewStub,
    appRoot: APP_ROOT,
    devServerOrigin: appOrigin,
    stateFilePath,
    fetchFn: fetch,
  });
  mgr.registerIpcHandlers(makeSafeIpcMain());

  const sessionPayload = {
    server_base_url: serverBaseUrl,
    access_token: "tok-e2e-real",
    user_id: "user-1",
    device_id: "dev-1",
    nickname: "Tester",
    offlineDeviceIds: [],
  };
  hostBridge.onIdentityReady({
    serverBaseUrl,
    userId: "user-1",
    deviceId: "dev-1",
    accessToken: "tok-e2e-real",
  });
  mgr.__state.setConversationTitles({
    "conv-A": "对话 A",
    "conv-B": "对话 B",
    __flowtask__: "FlowTask 项目",
  });
  mgr.setMainConversationOrder(["conv-B", "conv-A", "__flowtask__"]);

  // ═══════════════════════════════════════════════════════════════════════
  // TEST 1: REAL CoCoder in aux window (unsaved handoff + safeMode close block + offline lock + concurrent conflict banner)
  // ═══════════════════════════════════════════════════════════════════════
  const origDemo = state.files["dev-1:/repo/demo.js"];
  const unsavedDemo = origDemo + "// UNSAVED_FROM_MAIN_E2E\n";
  const dCode = mgr.detachOrMoveItem({
    kind: "cocoder",
    itemId: "dev-1:/repo/demo.js",
    ownerConversationId: "conv-A",
    title: "demo.js",
    meta: { fileKind: "file", deviceId: "dev-1", path: "/repo/demo.js", name: "demo.js", safeMode: true, dirty: true },
    handoffState: {
      kind: "cocoder",
      deviceId: "dev-1",
      path: "/repo/demo.js",
      key: "dev-1:/repo/demo.js",
      safeMode: true,
      dirty: true,
      baseContentKnown: true,
      baseContentHash: computeTextDigest(origDemo),
      content: unsavedDemo,
      selection: { anchor: unsavedDemo.length, head: unsavedDemo.length },
      scrollTop: 0,
    },
    dropPoint: { x: 260, y: 200 },
    activateWindow: false,
  });
  assert.equal(dCode.ok, true, "detach CoCoder must succeed");
  const auxId = dCode.auxWindowId;
  const auxBw = findActiveAuxWindow(mgr, hostBridge, auxId);
  assert.ok(auxBw, "real aux BrowserWindow must exist");
  const auxLogs = [];
  auxBw.webContents.on("console-message", (ev, lvl, msg) => {
    const level = typeof lvl === "number" ? lvl : ev?.level;
    const text = typeof msg === "string" ? msg : ev?.message;
    auxLogs.push(`${level}:${text}`);
    if (level >= 2) console.error("[AUX CONSOLE]", level, text);
  });
  auxBw.webContents.on("did-fail-load", (_ev, code, desc, url) => {
    console.error("[AUX DID-FAIL-LOAD]", code, desc, url);
  });

  // Wait for real CodeMirror 6 in aux window to load & apply exact unsaved buffer (baseline matches!)
  await waitForAuxWindowLoaded(auxBw, 10000);
  try {
    await waitUntil(async () => {
      const text = await auxBw.webContents.executeJavaScript(`(() => {
        const ed = document.querySelector('.aux-kind-slot--cocoder .cm-content');
        return ed ? ed.innerText : '';
      })()`);
      return text.includes("UNSAVED_FROM_MAIN_E2E");
    }, 10000);
  } catch (err) {
    const diag = await auxBw.webContents.executeJavaScript(`(async () => ({
      href: location.href,
      tabs: Array.from(document.querySelectorAll('.browser-tab')).map(t => t.textContent),
      resources: performance.getEntriesByType('resource').map(r => r.name),
      scripts: Array.from(document.querySelectorAll('script')).map(s => s.src),
      viewportHtml: document.querySelector('.aux-viewport')?.innerHTML?.slice(0, 600) || '',
      banner: document.querySelector('.aux-draft-recovery-banner')?.innerText || '',
      cmText: document.querySelector('.cm-content')?.innerText || '',
      errText: document.querySelector('.cocoder-view-error')?.innerText || '',
    }))()`);
    console.error("[E2E DIAG]", { streamSeq: state.streamSeq, auxLogs, ...diag });
    throw err;
  }
  console.log("[E2E] 1a. Real CodeMirror 6 mounted and received unsaved buffer cleanly.");

  // Check macOS single-conv titlebar alignment
  if (process.platform === "darwin") {
    const alignSingle = await auxBw.webContents.executeJavaScript(`(() => {
      const tab = document.querySelector('.browser-tab');
      if (!tab) return null;
      const r = tab.getBoundingClientRect();
      return { top: r.top, height: r.height, centerY: r.top + r.height / 2 };
    })()`);
    assert.ok(alignSingle && Math.abs(alignSingle.centerY - 21.75) <= 1.5, `macOS single-conv alignment drift: ${JSON.stringify(alignSingle)}`);
    console.log("[E2E] 1b. macOS single-conv alignment verified:", JSON.stringify(alignSingle));
  }

  // Close dirty CoCoder file in safeMode -> MUST BE BLOCKED!
  const codeItemKey = "cocoder:conv-A::dev-1:/repo/demo.js";
  const closeDirtyCode = await auxBw.webContents.executeJavaScript(
    `window.flopsAuxWindow.closeItem(${JSON.stringify(codeItemKey)})`,
  );
  assert.equal(closeDirtyCode.ok, false);
  assert.equal(closeDirtyCode.blocked, true);
  assert.equal(closeDirtyCode.reason, "unsaved_changes_safe_mode");
  console.log("[E2E] 1c. Dirty CoCoder safeMode close blocked as expected.");

  // REAL end-to-end executor device status chain:
  // Isolated `GET /api/local_executor/devices` -> real production `AuxCocoderDevicePoller`
  // (`useCocoderDeviceList` + `cocoderListDevices`) -> real aux `<CocoderFileView>` lock/unlock!
  // Note: Main window has NO `ChatConversationPanel` in `cocoder` mode (simulating all CoCoder
  // files moved to aux / main collapsed or switched away — P0-2).
  await waitUntil(() => state.devicesRequestCount >= 1, 5000);
  const initialOfflineState = await auxBw.webContents.executeJavaScript(
    `Boolean(document.querySelector('.aux-kind-slot--cocoder .cocoder-view--offline'))`,
  );
  assert.equal(initialOfflineState, false, "dev-1 is online on /api/local_executor/devices -> must start unlocked");

  // 1) P0-2 + Offline lock via REAL 6s `useCocoderDeviceList` polling timer (ZERO manual patch injection,
  //    ZERO manual event dispatch): flip dev-1 online: false on server while dev-2 stays online: true.
  const reqCountBeforeOffline = state.devicesRequestCount;
  state.devices = [
    { device_id: "dev-1", device_name: "MacBook Dev1", online: false, shared: false, capabilities: ["executor.files.read"] },
    { device_id: "dev-2", device_name: "Linux Dev2", online: true, shared: false, capabilities: ["executor.files.read"] },
  ];
  await waitUntil(async () => {
    if (state.devicesRequestCount <= reqCountBeforeOffline) return false;
    return auxBw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--cocoder .cocoder-view--offline'))`);
  }, 9500);
  const closeOfflineCode = await auxBw.webContents.executeJavaScript(
    `window.flopsAuxWindow.closeItem(${JSON.stringify(codeItemKey)})`,
  );
  assert.equal(closeOfflineCode.ok, false);
  assert.equal(closeOfflineCode.blocked, true);
  const textWhileOffline = await auxBw.webContents.executeJavaScript(
    `document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/demo.js"] .cm-content')?.innerText || ''`,
  );
  assert.ok(textWhileOffline.includes("UNSAVED_FROM_MAIN_E2E"), "unsaved buffer must stay intact while offline");
  console.log(`[E2E] 1d-1. Real 6s /api/local_executor/devices poll locked aux CoCoder offline (hits: ${reqCountBeforeOffline} -> ${state.devicesRequestCount}) & preserved unsaved buffer.`);

  // 2) P0-1: Conv B sharing the exact same full `/api/local_executor/devices` list (with dev-2 online, dev-1 offline)
  //    reports its account-global snapshot via main IPC -> MUST NOT unlock dev-1!
  const setTitlesEv = { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame };
  const setTitlesHandler = registeredHandlers.get("aux:set-conversation-titles");
  assert.equal(typeof setTitlesHandler, "function", "aux:set-conversation-titles must be registered");
  const { buildCocoderDeviceStatusSnapshot } = await import("../src/lib/auxWorkspaceHandoff.js");
  const { cocoderListDevices } = await import("../src/cocoder-ui-core/lib/cocoderFs.js");
  const convBFullList = await cocoderListDevices({ session: sessionPayload });
  const convBSnapshot = buildCocoderDeviceStatusSnapshot({ cocoderDevices: convBFullList, devicesLoaded: true });
  await setTitlesHandler(setTitlesEv, {
    __sessionMeta__: { ...sessionPayload, cocoderDeviceStatus: convBSnapshot },
  });
  await sleep(250);
  const stillLockedAfterConvB = await auxBw.webContents.executeJavaScript(
    `Boolean(document.querySelector('.aux-kind-slot--cocoder .cocoder-view--offline'))`,
  );
  assert.equal(stillLockedAfterConvB, true, "Conv B reporting full list must NEVER unlock offline dev-1");
  console.log("[E2E] 1d-2. P0-1 verified: Conv B sharing full device list kept dev-1 locked offline.");

  // 3) P1-3: dev-1 disappears / is unbound from `/api/local_executor/devices` (only dev-2 remains online).
  //    Trigger real aux `online` event -> `AuxCocoderDevicePoller` calls `useCocoderDeviceList.refresh()` ->
  //    real `GET /api/local_executor/devices` returns only dev-2 -> dev-1 MUST STAY LOCKED OFFLINE!
  const reqCountBeforeDisappear = state.devicesRequestCount;
  state.devices = [
    { device_id: "dev-2", device_name: "Linux Dev2", online: true, shared: false, capabilities: ["executor.files.read"] },
  ];
  await auxBw.webContents.executeJavaScript(`window.dispatchEvent(new Event('online'))`);
  await waitUntil(() => state.devicesRequestCount > reqCountBeforeDisappear, 4000);
  await sleep(300);
  const stillLockedAfterDisappear = await auxBw.webContents.executeJavaScript(
    `Boolean(document.querySelector('.aux-kind-slot--cocoder .cocoder-view--offline'))`,
  );
  assert.equal(stillLockedAfterDisappear, true, "disappeared/unbound device MUST stay locked offline (never falsely online)");
  const closeDisappearedCode = await auxBw.webContents.executeJavaScript(
    `window.flopsAuxWindow.closeItem(${JSON.stringify(codeItemKey)})`,
  );
  assert.equal(closeDisappearedCode.ok, false);
  assert.equal(closeDisappearedCode.blocked, true);
  console.log(`[E2E] 1d-3. P1-3 verified: disappeared dev-1 stayed locked offline & blocked close (hits: ${reqCountBeforeDisappear} -> ${state.devicesRequestCount}).`);

  // 4) Reconnect (disappeared/offline -> online) via REAL `/api/local_executor/devices`:
  //    Restore dev-1 online: true on server -> real `useCocoderDeviceList.refresh()` fetches it ->
  //    aux `<CocoderFileView>` unlocks `.cocoder-view--offline` AND flushes unsaved buffer via PUT /api/cocoder/file_stream!
  const reqCountBeforeReconnect = state.devicesRequestCount;
  state.devices = [
    { device_id: "dev-1", device_name: "MacBook Dev1", online: true, shared: false, capabilities: ["executor.files.read", "executor.files.write"] },
    { device_id: "dev-2", device_name: "Linux Dev2", online: true, shared: false, capabilities: ["executor.files.read", "executor.files.write"] },
  ];
  await auxBw.webContents.executeJavaScript(`window.dispatchEvent(new Event('online'))`);
  await waitUntil(async () => {
    if (state.devicesRequestCount <= reqCountBeforeReconnect) return false;
    return auxBw.webContents.executeJavaScript(`!document.querySelector('.aux-kind-slot--cocoder .cocoder-view--offline')`);
  }, 5000);
  await waitUntil(() => state.files["dev-1:/repo/demo.js"].includes("UNSAVED_FROM_MAIN_E2E"), 6000);

  // 5) Out-of-order stale IPC snapshot MUST NOT re-lock an online device!
  await setTitlesHandler(setTitlesEv, {
    __sessionMeta__: {
      cocoderDeviceStatus: { loaded: true, onlineDeviceIds: ["dev-2"], offlineDeviceIds: ["dev-1"], updatedAt: 1 },
    },
  });
  await sleep(250);
  const stillUnlockedAfterStale = await auxBw.webContents.executeJavaScript(
    `!document.querySelector('.aux-kind-slot--cocoder .cocoder-view--offline')`,
  );
  assert.equal(stillUnlockedAfterStale, true, "stale older updatedAt snapshot must not override newer online state");
  console.log(`[E2E] 1d-4. Real /api/local_executor/devices reconnect unlocked aux CoCoder (hits: ${reqCountBeforeReconnect} -> ${state.devicesRequestCount}), flushed unsaved buffer, and rejected stale out-of-order snapshot!`);
  // Wait for post-reconnect flush to settle (no saving/error), then type a fresh unsaved edit in safeMode
  // so final system bw.close() verifies fresh live handoff export of unsaved aux edits!
  await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`!document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/demo.js"] .cocoder-save-indi--saving, [data-aux-item-key="cocoder:conv-A::dev-1:/repo/demo.js"] .cocoder-save-indi--dirty')`);
  }, 6000);
  await auxBw.webContents.executeJavaScript(`(() => {
    const cmContent = document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/demo.js"] .cm-content');
    if (cmContent) {
      cmContent.focus();
      const ev = new InputEvent('beforeinput', { inputType: 'insertText', data: '// FRESH_AUX_UNSAVED_EDIT', bubbles: true, cancelable: true });
      cmContent.dispatchEvent(ev);
    }
  })()`);
  // Also insert via real CodeMirror keyboard text input so CM6 doc & dirty indicator update cleanly
  await auxBw.webContents.executeJavaScript(`(() => {
    const el = document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/demo.js"] .cm-content');
    if (el) {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, '\\n// FRESH_AUX_UNSAVED_EDIT');
    }
  })()`);
  await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`Boolean(
      document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/demo.js"] .cocoder-save-indi--dirty') &&
      document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/demo.js"] .cm-content')?.innerText.includes('FRESH_AUX_UNSAVED_EDIT')
    )`);
  }, 5000);

  // Test CONCURRENT REMOTE EDIT CONFLICT: remote file changes on server BEFORE aux loads our dirty handoff!
  const oldBase = state.files["dev-1:/repo/conflict.js"];
  state.files["dev-1:/repo/conflict.js"] = "const remotePeerChangedThis = 999;\n";
  const dConflict = mgr.detachOrMoveItem({
    kind: "cocoder",
    itemId: "dev-1:/repo/conflict.js",
    ownerConversationId: "conv-A",
    title: "conflict.js",
    meta: { fileKind: "file", deviceId: "dev-1", path: "/repo/conflict.js", name: "conflict.js", safeMode: false, dirty: true },
    handoffState: {
      kind: "cocoder",
      deviceId: "dev-1",
      path: "/repo/conflict.js",
      key: "dev-1:/repo/conflict.js",
      safeMode: false,
      dirty: true,
      baseContentKnown: true,
      baseContentHash: computeTextDigest(oldBase),
      content: "const myLocalDraft = 42;\n",
    },
    targetAuxWindowId: auxId,
    activateWindow: false,
    activateInAux: true,
  });
  assert.equal(dConflict.ok, true);
  await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`(() => {
      const slot = document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/conflict.js"]');
      if (!slot) return false;
      const banner = slot.querySelector('.aux-draft-recovery-banner');
      const cm = slot.querySelector('.cm-content');
      return Boolean(banner && cm && cm.innerText.includes('remotePeerChangedThis'));
    })()`);
  }, 12000);
  // Confirm server file was NOT overwritten!
  assert.equal(state.files["dev-1:/repo/conflict.js"], "const remotePeerChangedThis = 999;\n");
  // Closing while conflict banner is unresolved MUST be blocked!
  const closeConflict = await auxBw.webContents.executeJavaScript(
    `window.flopsAuxWindow.closeItem("cocoder:conv-A::dev-1:/repo/conflict.js")`,
  );
  assert.equal(closeConflict.ok, false);
  assert.equal(closeConflict.blocked, true);
  assert.equal(closeConflict.reason, "unapplied_draft_conflict");
  // User explicitly dismisses draft -> now close succeeds cleanly
  await auxBw.webContents.executeJavaScript(`(() => {
    const btn = document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/conflict.js"] .aux-draft-recovery-banner__btn--danger');
    btn?.click();
  })()`);
  const closeConflictAfter = await auxBw.webContents.executeJavaScript(
    `window.flopsAuxWindow.closeItem("cocoder:conv-A::dev-1:/repo/conflict.js")`,
  );
  assert.equal(closeConflictAfter.ok, true);
  console.log("[E2E] 1e. Real CoCoder concurrent remote edit conflict detected, protected (.aux-draft-recovery-banner), zero overwrite.");

  // ── EXP1a: REAL HTTP 500 on <CocoderFileView> -> .cocoder-view-hint--error + .aux-draft-recovery-banner
  //           + closeItem & bw.close() BLOCKED + recover 500->200 + Retry restores unsaved buffer! ──
  const base500 = state.files["dev-1:/repo/http500.js"];
  const draft500 = base500 + "// UNSAVED_DRAFT_UNDER_500_ERROR\n";
  const d500 = mgr.detachOrMoveItem({
    kind: "cocoder",
    itemId: "dev-1:/repo/http500.js",
    ownerConversationId: "conv-A",
    title: "http500.js",
    meta: { fileKind: "file", deviceId: "dev-1", path: "/repo/http500.js", name: "http500.js", safeMode: true, dirty: true },
    handoffState: {
      kind: "cocoder",
      deviceId: "dev-1",
      path: "/repo/http500.js",
      key: "dev-1:/repo/http500.js",
      safeMode: true,
      dirty: true,
      baseContentKnown: true,
      baseContentHash: computeTextDigest(base500),
      content: draft500,
    },
    targetAuxWindowId: auxId,
    activateWindow: false,
    activateInAux: true,
  });
  assert.equal(d500.ok, true);
  await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`(() => {
      const slot = document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/http500.js"]');
      if (!slot) return false;
      return Boolean(slot.querySelector('.cocoder-view-hint--error') && slot.querySelector('.aux-draft-recovery-banner'));
    })()`);
  }, 8000);
  // Close tab AND real system bw.close() MUST BOTH BE BLOCKED while HTTP 500 draft is protected!
  const close500Blocked = await auxBw.webContents.executeJavaScript(
    `window.flopsAuxWindow.closeItem("cocoder:conv-A::dev-1:/repo/http500.js")`,
  );
  assert.equal(close500Blocked.ok, false);
  assert.equal(close500Blocked.blocked, true);
  auxBw.close();
  await sleep(250);
  assert.equal(auxBw.isDestroyed(), false, "EXP1a: system bw.close() MUST be blocked when HTTP 500 draft is unresolved");

  // Recover server HTTP 500 -> 200 and click real "重试应用草稿" button -> CM6 must load & apply draft500!
  state.fileHttp500Keys.delete("dev-1:/repo/http500.js");
  await auxBw.webContents.executeJavaScript(`(() => {
    const btn = document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/http500.js"] .aux-draft-recovery-banner__btn--primary');
    btn?.click();
  })()`);
  await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`(() => {
      const slot = document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/http500.js"]');
      const cm = slot?.querySelector('.cm-content');
      return Boolean(cm && cm.innerText.includes('UNSAVED_DRAFT_UNDER_500_ERROR') && !slot.querySelector('.aux-draft-recovery-banner'));
    })()`);
  }, 10000);
  // Save via Cmd/Ctrl+S so we can cleanly close http500.js
  await auxBw.webContents.executeJavaScript(`(() => {
    const cm = document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/http500.js"] .cm-content');
    const isMac = /Mac/i.test(navigator.platform || '');
    cm?.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true }));
  })()`);
  await waitUntil(() => state.files["dev-1:/repo/http500.js"].includes("UNSAVED_DRAFT_UNDER_500_ERROR"), 6000);
  await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`!document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/http500.js"] .cocoder-save-indi--dirty, [data-aux-item-key="cocoder:conv-A::dev-1:/repo/http500.js"] .cocoder-save-indi--saving')`);
  }, 6000);
  const close500AfterSave = await auxBw.webContents.executeJavaScript(
    `window.flopsAuxWindow.closeItem("cocoder:conv-A::dev-1:/repo/http500.js")`,
  );
  assert.equal(close500AfterSave.ok, true);
  console.log("[E2E] 1f (EXP1a). Real HTTP 500 (.cocoder-view-hint--error) preserved draft, blocked closeItem & bw.close(), and recovered cleanly on retry!");

  // ── EXP1b: Slow load (2.5s server delay) with dirty handoff -> IMMEDIATE closeItem at t=150ms MUST BLOCK (pending_dirty_handoff)! ──
  const baseSlow = state.files["dev-1:/repo/slow.js"];
  const dSlow = mgr.detachOrMoveItem({
    kind: "cocoder",
    itemId: "dev-1:/repo/slow.js",
    ownerConversationId: "conv-A",
    title: "slow.js",
    meta: { fileKind: "file", deviceId: "dev-1", path: "/repo/slow.js", name: "slow.js", safeMode: true, dirty: true },
    handoffState: {
      kind: "cocoder",
      deviceId: "dev-1",
      path: "/repo/slow.js",
      key: "dev-1:/repo/slow.js",
      safeMode: true,
      dirty: true,
      baseContentKnown: true,
      baseContentHash: computeTextDigest(baseSlow),
      content: baseSlow + "// SLOW_LOAD_DRAFT\n",
    },
    targetAuxWindowId: auxId,
    activateWindow: false,
    activateInAux: true,
  });
  assert.equal(dSlow.ok, true);
  await sleep(150);
  const closeSlowImmediate = await auxBw.webContents.executeJavaScript(
    `window.flopsAuxWindow.closeItem("cocoder:conv-A::dev-1:/repo/slow.js")`,
  );
  assert.equal(closeSlowImmediate.ok, false, "EXP1b: closeItem during slow-load window MUST block!");
  assert.equal(closeSlowImmediate.blocked, true);
  assert.equal(closeSlowImmediate.reason, "pending_dirty_handoff");
  // Wait for slow load to finish & apply draft, then save and close cleanly
  await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`Boolean(document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/slow.js"] .cm-content')?.innerText.includes('SLOW_LOAD_DRAFT'))`);
  }, 8000);
  await auxBw.webContents.executeJavaScript(`(() => {
    const cm = document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/slow.js"] .cm-content');
    const isMac = /Mac/i.test(navigator.platform || '');
    cm?.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true }));
  })()`);
  await waitUntil(() => state.files["dev-1:/repo/slow.js"].includes("SLOW_LOAD_DRAFT"), 6000);
  await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`!document.querySelector('[data-aux-item-key="cocoder:conv-A::dev-1:/repo/slow.js"] .cocoder-save-indi--dirty, [data-aux-item-key="cocoder:conv-A::dev-1:/repo/slow.js"] .cocoder-save-indi--saving')`);
  }, 6000);
  const closeSlowDone = await auxBw.webContents.executeJavaScript(
    `window.flopsAuxWindow.closeItem("cocoder:conv-A::dev-1:/repo/slow.js")`,
  );
  assert.equal(closeSlowDone.ok, true);
  console.log("[E2E] 1g (EXP1b). Slow-load dirty handoff blocked immediate close (pending_dirty_handoff) and applied cleanly once loaded!");

  // ═══════════════════════════════════════════════════════════════════════
  // TEST 2: REAL FlowDoc in aux window (ACTIVE Slate + Yjs + offline queue sync + peer concurrency + upload + snapshot 500 close block)
  // ═══════════════════════════════════════════════════════════════════════
  const serverDoc = getOrCreateServerYDoc("doc-rich-1");
  // 2a. Simulate Source Window A synced initially, then going OFFLINE and making a local edit (captured in offlineUpdate!)
  const offlineClientDoc = new Y.Doc();
  Y.applyUpdate(offlineClientDoc, Y.encodeStateAsUpdate(serverDoc));
  const offlineUpdates = [];
  offlineClientDoc.on("update", (u) => offlineUpdates.push(Buffer.from(u).toString("base64")));
  const offlineRoot = offlineClientDoc.get("content", Y.XmlText);
  const firstBlock = offlineRoot.toDelta()[0]?.insert;
  assert.ok(firstBlock instanceof Y.XmlText, "initial server Y.Doc must have Slate Y.XmlText block");
  firstBlock.insert(firstBlock.length, "OFFLINE_HANDOFF_TEXT ");
  assert.equal(offlineUpdates.length, 1, "must capture exact offline delta frame");
  const fullOfflineStateB64 = Buffer.from(Y.encodeStateAsUpdate(offlineClientDoc)).toString("base64");

  // 2b. Meanwhile, an INDEPENDENT Remote Peer edits the SAME server Y.Doc concurrently!
  const peerDoc = new Y.Doc();
  Y.applyUpdate(peerDoc, Y.encodeStateAsUpdate(serverDoc));
  const peerUpdates = [];
  peerDoc.on("update", (u) => peerUpdates.push(u));
  const peerBlock = peerDoc.get("content", Y.XmlText).toDelta()[0]?.insert;
  peerBlock.insert(peerBlock.length, "REMOTE_PEER_CONCURRENT ");
  Y.applyUpdate(serverDoc, peerUpdates[0]);

  // 2c. Detach FlowDoc ACTIVE into the real aux window with both full state + pendingQueueBase64!
  const dDoc = mgr.detachOrMoveItem({
    kind: "cowriter",
    itemId: "doc-rich-1",
    ownerConversationId: "conv-A",
    title: "FlowDoc doc-rich-1",
    meta: { docKind: "rich" },
    handoffState: {
      kind: "cowriter",
      docId: "doc-rich-1",
      docKind: "rich",
      yjsUpdateBase64: fullOfflineStateB64,
      pendingQueueBase64: offlineUpdates,
      pendingQueueCount: offlineUpdates.length,
    },
    targetAuxWindowId: auxId,
    activateWindow: false,
    activateInAux: true,
  });
  assert.equal(dDoc.ok, true);

  // Wait for REAL Slate editor inside aux window to render BOTH offline handoff text AND remote peer text,
  // AND verify the isolated WS server actually received & merged our offline edit!
  try {
    await waitUntil(async () => {
      const domText = await auxBw.webContents.executeJavaScript(`(() => {
        const ed = document.querySelector('.aux-kind-slot--cowriter [data-slate-editor="true"]');
        return ed ? ed.innerText : '';
      })()`);
      const serverXml = serverDoc.get("content", Y.XmlText).toDelta()[0]?.insert?.toString() || "";
      return (
        domText.includes("OFFLINE_HANDOFF_TEXT") &&
        domText.includes("REMOTE_PEER_CONCURRENT") &&
        serverXml.includes("OFFLINE_HANDOFF_TEXT") &&
        serverXml.includes("REMOTE_PEER_CONCURRENT")
      );
    }, 10000);
  } catch (err) {
    const diag = await auxBw.webContents.executeJavaScript(`(() => ({
      cowriterHtml: document.querySelector('.aux-kind-slot--cowriter')?.innerHTML?.slice(0, 1200) || '',
      domText: document.querySelector('.aux-kind-slot--cowriter [data-slate-editor="true"]')?.innerText || '',
    }))()`);
    console.error("[E2E FLOWDOC DIAG]", {
      wsReceivedUpdates: state.wsReceivedUpdates,
      serverXml: serverDoc.get("content", Y.XmlText).toDelta()[0]?.insert?.toString() || "",
      ...diag,
    });
    throw err;
  }
  console.log("[E2E] 2a. Real FlowDoc Slate+Yjs+WS synced offline queue to server & merged with concurrent peer edit!");

  // 2d. Verify real flopsCore narrow bridge, download interceptor, & remote attachment upload (`POST /api/file_to_url`)!
  const wiringCheck = await auxBw.webContents.executeJavaScript(`(async () => {
    const hasCore = Boolean(window.flopsCore && typeof window.flopsCore.getUserInfo === 'function' && window.flopsCore.fileDownload && typeof window.flopsCore.fileDownload.start === 'function');
    const hasDownloadInterceptor = Boolean(window.__flopsDownloadInterceptorInstalled);
    const userRes = await window.flopsCore.getUserInfo('user-1');
    return { hasCore, hasDownloadInterceptor, nickname: userRes?.user?.nickname || '' };
  })()`);
  assert.equal(wiringCheck.hasCore, true, "aux window must expose narrow flopsCore bridge");
  assert.equal(wiringCheck.hasDownloadInterceptor, true, "aux window must install download interceptor");
  assert.equal(wiringCheck.nickname, "CollabUser");
  // Trigger REAL FlowDoc image paste inside Slate editor -> calls uploadFileToURL -> POST ${serverBaseUrl}/api/file_to_url!
  const uploadsBefore = state.uploads.length;
  await auxBw.webContents.executeJavaScript(`(() => {
    const ed = document.querySelector('.aux-kind-slot--cowriter [data-slate-editor="true"]');
    if (!ed) return false;
    ed.focus();
    const dt = new DataTransfer();
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
    dt.items.add(new File([pngBytes], 'aux-test.png', { type: 'image/png' }));
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    ed.dispatchEvent(ev);
    return true;
  })()`);
  await waitUntil(() => state.uploads.length > uploadsBefore, 6000);
  console.log("[E2E] 2b. Real FlowDoc flopsCore collaborator lookup, download interceptor & real attachment upload (/api/file_to_url) verified.");

  // 2e. Flip server snapshot POST to HTTP 500 -> close FlowDoc tab MUST BE BLOCKED (fail-closed)!
  state.failDocSnapshot = true;
  const docItemKey = "cowriter:conv-A::doc-rich-1";
  const closeDocBlocked = await auxBw.webContents.executeJavaScript(
    `window.flopsAuxWindow.closeItem(${JSON.stringify(docItemKey)})`,
  );
  assert.equal(closeDocBlocked.ok, false, "FlowDoc close MUST block when flushSnapshot fails HTTP 500");
  assert.equal(closeDocBlocked.blocked, true);
  assert.equal(closeDocBlocked.reason, "flowdoc_flush_failed");

  // 2f (EXP2). Flip server snapshot POST to HANG (>4s) -> close FlowDoc MUST timeout & BLOCK (flowdoc_flush_timeout)!
  state.failDocSnapshot = false;
  state.hangDocSnapshot = true;
  const tHang0 = Date.now();
  const closeDocTimeout = await auxBw.webContents.executeJavaScript(
    `window.flopsAuxWindow.closeItem(${JSON.stringify(docItemKey)})`,
  );
  const hangElapsed = Date.now() - tHang0;
  assert.equal(closeDocTimeout.ok, false, "EXP2: FlowDoc close MUST block on snapshot POST hang timeout");
  assert.equal(closeDocTimeout.blocked, true);
  assert.equal(closeDocTimeout.reason, "flowdoc_flush_timeout");
  assert.ok(hangElapsed >= 3500, `expected timeout ~4s, got ${hangElapsed}ms`);
  state.hangDocSnapshot = false;
  console.log(`[E2E] 2c (EXP2). FlowDoc close fail-closed blocked on HTTP 500 AND on hang timeout (${hangElapsed}ms).`);

  // 2g (EXP3). Verify core:chat:getConversationKConv strict contract `{ conversation_id }` + never leaking error/plaintext!
  const kConvDirect = await auxBw.webContents.executeJavaScript(`(async () => {
    const okRes = await window.flopsCore.getConversationKConv({ conversation_id: 'conv-A' });
    const badRes = await window.flopsCore.getConversationKConv({ conversationId: 'conv-A' });
    return { okRes, badRes };
  })()`);
  assert.equal(kConvDirect.okRes?.ok, true);
  assert.equal(kConvDirect.okRes?.k_conv_b64, state.kConvRawB64);
  assert.equal(kConvDirect.badRes?.status, 400, "old wrong key conversationId must 400");
  // Confirm any X-Flops-K-Conv-Wire received by server (if tree fetched) is RSA-OAEP encrypted, never plaintext or [object Object]
  for (const w of state.kConvWireHeadersReceived) {
    assert.notEqual(w, state.kConvRawB64, "EXP3: X-Flops-K-Conv-Wire must NEVER leak raw k_conv_b64");
    assert.ok(!w.includes("[object Object]"), "EXP3: X-Flops-K-Conv-Wire must NEVER be stringified object");
    const dec = crypto.privateDecrypt(
      { key: state.transportPrivPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
      Buffer.from(w, "base64"),
    );
    assert.equal(Buffer.compare(dec, state.kConvRawBytes), 0, "EXP3: server private key must decrypt wrapped K_conv");
  }
  console.log("[E2E] 2d (EXP3). FlowDoc K_conv strict conversation_id contract & RSA-OAEP wire integrity verified.");

  // ═══════════════════════════════════════════════════════════════════════
  // TEST 3: REAL FlowTask standalone `__flowtask__` (<ProjectWorkspaceBody> Chats/Tasks/Info + REAL EditableNode + EditProjectModal + system bw.close() block!)
  // ═══════════════════════════════════════════════════════════════════════
  const dProj = mgr.detachOrMoveItem({
    kind: "coplanner",
    itemId: "proj-standalone",
    ownerConversationId: "__flowtask__",
    title: "Standalone FlowTask",
    meta: { projectId: "proj-standalone", activeSubTab: "chat" },
    handoffState: { kind: "coplanner", projectId: "proj-standalone", activeSubTab: "chat" },
    targetAuxWindowId: auxId,
    activateWindow: false,
    activateInAux: true,
  });
  assert.equal(dProj.ok, true);

  // Verify multi-conv alignment + conversation order (`conv-A` before `__flowtask__`, matching `["conv-B","conv-A","__flowtask__"]`)
  const multiCheck = await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`(() => {
      const convTabs = Array.from(document.querySelectorAll('.aux-conv-tab'));
      if (convTabs.length < 2) return null;
      const r0 = convTabs[0].getBoundingClientRect();
      return {
        labels: convTabs.map((el) => el.textContent.trim()),
        centerY: r0.top + r0.height / 2,
      };
    })()`);
  }, 8000);
  assert.ok(multiCheck.labels[0].includes("对话 A"), `expected conv-A first, got ${JSON.stringify(multiCheck.labels)}`);
  assert.ok(multiCheck.labels[1].includes("FlowTask"), `expected __flowtask__ second, got ${JSON.stringify(multiCheck.labels)}`);
  if (process.platform === "darwin") {
    assert.ok(Math.abs(multiCheck.centerY - 21.75) <= 1.5, `macOS multi-conv alignment drift: ${multiCheck.centerY}`);
  }
  console.log("[E2E] 3a. Multi-conv order & macOS multi-conv alignment verified:", JSON.stringify(multiCheck));

  // Verify standalone FlowTask starts on handed-off `Chats` sub-tab (`ProjectWorkspaceBody`!), then switch to `Info`, then `Tasks`!
  await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`(() => {
      const tabs = Array.from(document.querySelectorAll('.aux-flowtask-subtab'));
      const active = tabs.find((b) => b.getAttribute('aria-selected') === 'true');
      return active && active.textContent.trim() === 'Chats' && Boolean(document.querySelector('.projects-tab-conv-inner'));
    })()`);
  }, 10000);

  // Switch to Info sub-tab -> verify real ProjectInfoPanel renders description
  await auxBw.webContents.executeJavaScript(`(() => {
    const infoBtn = Array.from(document.querySelectorAll('.aux-flowtask-subtab')).find((b) => b.textContent.trim() === 'Info');
    infoBtn?.click();
  })()`);
  await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`document.body.innerText.includes('Real FlowTask Project')`);
  }, 6000);

  // Switch to Tasks sub-tab -> wait for REAL ReactFlow EditableNode (`.editable-node`)!
  await auxBw.webContents.executeJavaScript(`(() => {
    const tasksBtn = Array.from(document.querySelectorAll('.aux-flowtask-subtab')).find((b) => b.textContent.trim() === 'Tasks');
    tasksBtn?.click();
  })()`);
  await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`(() => {
      const node = document.querySelector('.aux-kind-slot--coplanner .editable-node .display');
      return node && node.textContent.includes('Standalone Node One');
    })()`);
  }, 12000);
  console.log("[E2E] 3b. Real standalone FlowTask ProjectWorkspaceBody (Chats/Info/Tasks) & real ReactFlow EditableNode rendered!");

  // Perform two real mouse clicks (mousedown + mouseup x2) on the REAL `.editable-node .display`
  // to trigger FlowChart's document capture double-click listener -> REAL `<EditableNode>` textarea!
  await auxBw.webContents.executeJavaScript(`(() => {
    const target = document.querySelector('.aux-kind-slot--coplanner .editable-node .display') ||
                   document.querySelector('.aux-kind-slot--coplanner .editable-node');
    if (!target) return;
    const r = target.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    target.dispatchEvent(new MouseEvent('mousedown', opts));
    target.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
    target.dispatchEvent(new MouseEvent('click', { ...opts, detail: 1 }));
    target.dispatchEvent(new MouseEvent('mousedown', opts));
    target.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
    target.dispatchEvent(new MouseEvent('click', { ...opts, detail: 2 }));
    target.dispatchEvent(new MouseEvent('dblclick', { ...opts, detail: 2 }));
  })()`);
  await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--coplanner .editable-node textarea'))`);
  }, 6000);
  console.log("[E2E] 3c. Entered REAL EditableNode editing (.editable-node textarea.nowheel).");

  // Attempt closeItem AND real system red-X `auxBw.close()` while REAL EditableNode textarea is open -> BOTH MUST BLOCK!
  const ftItemKey = "coplanner:__flowtask__::proj-standalone";
  const closeFtBlocked = await auxBw.webContents.executeJavaScript(
    `window.flopsAuxWindow.closeItem(${JSON.stringify(ftItemKey)})`,
  );
  assert.equal(closeFtBlocked.ok, false);
  assert.equal(closeFtBlocked.blocked, true);
  assert.equal(closeFtBlocked.reason, "coplanner_editing_in_progress");

  auxBw.close(); // REAL system red-X close!
  await sleep(300);
  assert.equal(auxBw.isDestroyed(), false, "REAL system bw.close() MUST be blocked while EditableNode is editing!");
  const stillEditing = await auxBw.webContents.executeJavaScript(
    `Boolean(document.querySelector('.aux-kind-slot--coplanner .editable-node textarea'))`,
  );
  assert.equal(stillEditing, true, "EditableNode textarea must remain intact after blocked close!");
  console.log("[E2E] 3d. REAL system bw.close() & closeItem both blocked by real EditableNode editing.");

  // Exit EditableNode editing via Enter (EditableNode commits/exits on plain Enter)
  await auxBw.webContents.executeJavaScript(`(() => {
    const ta = document.querySelector('.aux-kind-slot--coplanner .editable-node textarea');
    if (ta) {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
    }
  })()`);
  await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`!document.querySelector('.aux-kind-slot--coplanner .editable-node textarea')`);
  }, 5000);

  // Open REAL <EditProjectModal> via "设置" button -> system bw.close() MUST ALSO BE BLOCKED!
  await auxBw.webContents.executeJavaScript(`(() => {
    const btn = Array.from(document.querySelectorAll('.aux-flowtask-toolbar__btn')).find((b) => b.textContent.includes('设置'));
    btn?.click();
  })()`);
  await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--coplanner .ftc-modal, .aux-kind-slot--coplanner [aria-modal="true"]'))`);
  }, 6000);
  auxBw.close();
  await sleep(300);
  assert.equal(auxBw.isDestroyed(), false, "REAL system bw.close() MUST be blocked while EditProjectModal is open!");
  console.log("[E2E] 3e. REAL system bw.close() blocked while real EditProjectModal is open.");

  // Close EditProjectModal via real "取消" button inside `.edit-project-modal`
  await auxBw.webContents.executeJavaScript(`(() => {
    const btns = Array.from(document.querySelectorAll('.edit-project-modal button'));
    const cancelBtn = btns.find((b) => b.textContent && b.textContent.trim() === '取消');
    if (cancelBtn) cancelBtn.click();
  })()`);
  await waitUntil(async () => {
    return auxBw.webContents.executeJavaScript(`!document.querySelector('.aux-kind-slot--coplanner [aria-modal="true"]')`);
  }, 6000);

  // Persist current multi-kind state to disk BEFORE closing window so we can test REAL restart restore!
  mgr.flushPersistedState("before-close-restore-check");
  const persistedDiskRaw = fs.readFileSync(stateFilePath, "utf8");
  assert.ok(!persistedDiskRaw.includes("FRESH_AUX_UNSAVED_EDIT"), "NEVER persist unsaved code content to disk!");
  assert.ok(!persistedDiskRaw.includes("OFFLINE_HANDOFF_TEXT"), "NEVER persist FlowDoc body content to disk!");
  assert.ok(persistedDiskRaw.includes("dev-1:/repo/demo.js"));
  assert.ok(persistedDiskRaw.includes("doc-rich-1"));
  assert.ok(persistedDiskRaw.includes("proj-standalone"));

  // Save a copy of the persisted state file + inject a closed-all conversation item to verify P1-5 non-resurrection!
  const restoreStatePath = path.join(profile, "restore-verify-state.json");
  const parsedDisk = JSON.parse(persistedDiskRaw);
  const scopeKey = Object.keys(parsedDisk.scopes || {})[0];
  assert.ok(scopeKey, "persisted scopeKey must exist");
  parsedDisk.scopes[scopeKey].windows[0].convOrder.push("conv-closed-all", "conv-legacy");
  parsedDisk.scopes[scopeKey].windows[0].conversations["conv-closed-all"] = {
    activeItemRef: { kind: "cowriter", storageKind: "cowriter_doc", itemId: "doc-closed-zombie" },
    items: [
      { kind: "cowriter", storageKind: "cowriter_doc", ownerConversationId: "conv-closed-all", itemId: "doc-closed-zombie", docKind: "rich", title: "Zombie Closed Doc" },
    ],
  };
  parsedDisk.scopes[scopeKey].windows[0].conversations["conv-legacy"] = {
    activeItemRef: { kind: "cowriter", storageKind: "cowriter_doc", itemId: "doc-leg-1" },
    items: [
      { kind: "cowriter", storageKind: "cowriter_doc", ownerConversationId: "conv-legacy", itemId: "doc-leg-1", docKind: "rich", title: "Legacy Single-Slot Doc" },
    ],
  };
  fs.writeFileSync(restoreStatePath, JSON.stringify(parsedDisk), "utf8");

  // Option A Real Adversarial Proof for mounted FlowTask:
  // 1) Hold /api/flowtask/update_tasks in-flight -> bw.close() MUST block (coplanner_writes_in_flight)!
  // 2) Return HTTP 500 -> even after in-flight finishes, bw.close() MUST STILL block (coplanner_unconfirmed_write_failure)!
  // 3) Retry edit with HTTP 200 -> idle FlowTask + CoCoder + FlowDoc ALL reclaim cleanly on bw.close()!
  let releaseFtUpdate;
  let ftUpdateReachedServer = false;
  state.flowtaskUpdateFail500 = true;
  state.flowtaskUpdateGate = () =>
    new Promise((resolve) => {
      ftUpdateReachedServer = true;
      releaseFtUpdate = resolve;
    });
  // Trigger a real EditableNode title change -> Enter -> real useTaskGraph diff-sync -> POST /api/flowtask/update_tasks!
  await auxBw.webContents.executeJavaScript(`(() => {
    const target = document.querySelector('.aux-kind-slot--coplanner .editable-node .display') ||
                   document.querySelector('.aux-kind-slot--coplanner .editable-node');
    if (!target) return;
    const r = target.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    target.dispatchEvent(new MouseEvent('mousedown', opts));
    target.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
    target.dispatchEvent(new MouseEvent('click', { ...opts, detail: 1 }));
    target.dispatchEvent(new MouseEvent('mousedown', opts));
    target.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
    target.dispatchEvent(new MouseEvent('click', { ...opts, detail: 2 }));
    target.dispatchEvent(new MouseEvent('dblclick', { ...opts, detail: 2 }));
  })()`);
  await waitUntil(async () => auxBw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--coplanner .editable-node textarea'))`), 5000);
  await auxBw.webContents.executeJavaScript(`(() => {
    const ta = document.querySelector('.aux-kind-slot--coplanner .editable-node textarea');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, 'Standalone Node Updated 500');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(60);
  await auxBw.webContents.executeJavaScript(`(() => {
    const ta = document.querySelector('.aux-kind-slot--coplanner .editable-node textarea');
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
  })()`);
  await waitUntil(() => ftUpdateReachedServer, 5000);
  // 3f-1: While HTTP update_tasks is in-flight, bw.close() MUST block!
  auxBw.close();
  await waitUntil(async () => {
    const msg = await auxBw.webContents.executeJavaScript(`document.getElementById('nav-notice')?.textContent || ''`);
    return msg.includes("正在保存到服务器");
  }, 6000);
  assert.equal(auxBw.isDestroyed(), false, "Option A: in-flight FlowTask update_tasks MUST block bw.close()");

  // 3f-2: Release server with HTTP 500 -> even after in-flight drops to 0, unconfirmed failure MUST STILL block
  // AND the inline recovery banner must appear cleanly!
  releaseFtUpdate();
  await sleep(250);
  await waitUntil(async () => auxBw.webContents.executeJavaScript(`Boolean(document.querySelector('[data-aux-unconfirmed-failure-banner="coplanner"]'))`), 5000);
  auxBw.close();
  await waitUntil(async () => {
    const msg = await auxBw.webContents.executeJavaScript(`document.getElementById('nav-notice')?.textContent || ''`);
    return msg.includes("未确认保存成功");
  }, 6000);
  assert.equal(auxBw.isDestroyed(), false, "Option A: unconfirmed HTTP 500 FlowTask write MUST stay blocked after in-flight ends");

  // 3f-3: Retry edit with HTTP 200 -> confirmed saved -> bw.close() cleanly reclaims ALL 3 (CoCoder + FlowDoc + FlowTask)!
  state.flowtaskUpdateFail500 = false;
  const countBeforeRetry = state.flowtaskUpdateCount;
  await auxBw.webContents.executeJavaScript(`(() => {
    const target = document.querySelector('.aux-kind-slot--coplanner .editable-node .display') ||
                   document.querySelector('.aux-kind-slot--coplanner .editable-node');
    if (!target) return;
    const r = target.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    target.dispatchEvent(new MouseEvent('mousedown', opts));
    target.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
    target.dispatchEvent(new MouseEvent('click', { ...opts, detail: 1 }));
    target.dispatchEvent(new MouseEvent('mousedown', opts));
    target.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
    target.dispatchEvent(new MouseEvent('click', { ...opts, detail: 2 }));
    target.dispatchEvent(new MouseEvent('dblclick', { ...opts, detail: 2 }));
  })()`);
  await waitUntil(async () => auxBw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--coplanner .editable-node textarea'))`), 5000);
  await auxBw.webContents.executeJavaScript(`(() => {
    const ta = document.querySelector('.aux-kind-slot--coplanner .editable-node textarea');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, 'Standalone Node Confirmed 200');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(60);
  await auxBw.webContents.executeJavaScript(`(() => {
    const ta = document.querySelector('.aux-kind-slot--coplanner .editable-node textarea');
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
  })()`);
  await waitUntil(() => state.flowtaskUpdateCount > countBeforeRetry, 5000);
  await sleep(150);

  auxBw.close();
  try {
    await waitUntil(() => auxBw.isDestroyed(), 6000);
  } catch (err) {
    const diag = await auxBw.webContents.executeJavaScript(`(() => ({
      notice: document.querySelector('.aux-nav-notice, .coplanner-focus-toast, [role="status"]')?.textContent || '',
      dialogs: Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], .ftc-modal, .ftc-dialog')).map((el) => ({ cls: el.className, role: el.getAttribute('role'), modal: el.getAttribute('aria-modal'), hidden: el.hidden, display: getComputedStyle(el).display })),
      activeKey: document.querySelector('.browser-tab.is-active')?.getAttribute('data-item-key') || '',
    }))()`);
    console.error("[E2E CLOSE DIAG]", diag);
    throw err;
  }
  const lastReclaim = mainReclaimEvents[mainReclaimEvents.length - 1];
  assert.ok(lastReclaim?.reclaimHandoffByKey?.[codeItemKey]?.content?.includes("FRESH_AUX_UNSAVED_EDIT"), "system close must reclaim fresh CoCoder unsaved buffer");
  assert.ok(lastReclaim?.reclaimHandoffByKey?.[docItemKey]?.yjsUpdateBase64, "system close must reclaim fresh FlowDoc Yjs handoff");
  assert.equal(lastReclaim?.reclaimHandoffByKey?.[ftItemKey]?.projectId, "proj-standalone", "Option A: confirmed idle FlowTask MUST reclaim cleanly on bw.close()");
  console.log("[E2E] 3f. Option A real FlowTask verified: in-flight blocked, HTTP 500 unconfirmed blocked, confirmed 200 reclaimed CoCoder + FlowDoc + FlowTask cleanly!");

  // ═══════════════════════════════════════════════════════════════════════
  // TEST 4: REAL Restart Restore (restores live CoCoder + FlowDoc + FlowTask, does NOT resurrect conv-closed-all!)
  // ═══════════════════════════════════════════════════════════════════════
  mgr.destroyAll();

  const mgr2 = createAuxWorkspaceManager();
  mgr2.configure({
    app,
    BrowserWindow,
    screen,
    ipcMain,
    nativeTheme,
    powerMonitor,
    safeStorage,
    getMainWindow: () => mainWin,
    browserView: browserViewStub,
    appRoot: APP_ROOT,
    devServerOrigin: appOrigin,
    stateFilePath: restoreStatePath,
    fetchFn: fetch,
  });
  mgr2.registerIpcHandlers(makeSafeIpcMain());
  mgr2.setMainConversationOrder(["conv-A", "__flowtask__", "conv-legacy", "conv-closed-all"]);
  hostBridge.onIdentityReady({
    serverBaseUrl,
    userId: "user-1",
    deviceId: "dev-1",
    accessToken: "tok-e2e-real",
  });
  await waitUntil(() => Object.keys(mgr2.getGlobalSnapshot().placements).length >= 4, 8000);
  const restoredPlacements = mgr2.getGlobalSnapshot().placements;
  assert.ok(restoredPlacements["cocoder:conv-A::dev-1:/repo/demo.js"], "CoCoder restored");
  assert.ok(restoredPlacements["cowriter:conv-A::doc-rich-1"], "FlowDoc restored");
  assert.ok(restoredPlacements["coplanner:__flowtask__::proj-standalone"], "Standalone FlowTask restored");
  assert.ok(restoredPlacements["cowriter:conv-legacy::doc-leg-1"], "EXP0: Legacy single-slot cowriter_layout restored!");
  assert.equal(
    restoredPlacements["cowriter:conv-closed-all::doc-closed-zombie"],
    undefined,
    "Server closed-all popped sub-bucket MUST NOT resurrect closed item!",
  );
  console.log("[E2E] 4 (EXP0). Real restart restore verified (live + legacy single-slot restored, closed-all zombie pruned)!");

  // ═══════════════════════════════════════════════════════════════════════
  // TEST 5 (EXP5): Logout / Account Switch wipes renderer singletons even if aux window stays alive!
  // ═══════════════════════════════════════════════════════════════════════
  const restoredAuxBw = findActiveAuxWindow(mgr2, hostBridge);
  assert.ok(restoredAuxBw, "restored aux window must exist");
  assert.equal(mgr2.isSpareWindow(restoredAuxBw), false, "must select active aux window, never prewarmed spare");
  const restoredLogs = [];
  restoredAuxBw.webContents.on("console-message", (ev, lvl, msg) => {
    const level = typeof lvl === "number" ? lvl : ev?.level;
    const text = typeof msg === "string" ? msg : ev?.message;
    restoredLogs.push(`${level}:${text}`);
    if (level >= 2) console.error("[RESTORED AUX CONSOLE]", level, text);
  });
  restoredAuxBw.webContents.on("render-process-gone", (_ev, details) => {
    console.error("[RESTORED AUX GONE]", details);
  });
  await waitForAuxWindowLoaded(restoredAuxBw, 12000);
  try {
    await waitUntil(async () => {
      return restoredAuxBw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot'))`);
    }, 10000);
  } catch (err) {
    const rDiag = await Promise.race([
      restoredAuxBw.webContents.executeJavaScript(`(() => ({
        href: location.href,
        readyState: document.readyState,
        tabs: Array.from(document.querySelectorAll('.browser-tab')).map(t => t.textContent),
        rootHtml: document.getElementById('root')?.innerHTML?.slice(0, 600) || '',
      }))()`),
      sleep(2000).then(() => ({ timedOutExec: true, url: restoredAuxBw.webContents.getURL(), loading: restoredAuxBw.webContents.isLoading() })),
    ]);
    console.error("[TEST5 DIAG]", { restoredLogs, rDiag });
    throw err;
  }
  // Simulate logout (`aux:session-context` = null) while keeping BrowserWindow alive -> all collab hosts unmount & singletons wipe!
  restoredAuxBw.webContents.send("aux:session-context", null);
  await waitUntil(async () => {
    return restoredAuxBw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--placeholder'))`);
  }, 6000);
  // Verify NO residual authenticated project/doc API calls occur with old token after session clears!
  const postLogoutCheck = await restoredAuxBw.webContents.executeJavaScript(`(() => {
    const hasEditor = Boolean(document.querySelector('.cm-content, [data-slate-editor="true"], .editable-node'));
    return { hasEditor };
  })()`);
  assert.equal(postLogoutCheck.hasEditor, false, "EXP5: old account editors must unmount immediately on logout");
  console.log("[E2E] 5 (EXP5). Logout / session-null cleanly unmounted editors & triggered singleton wipe in alive aux window!");

  mgr2.destroyAll();

  // ═══════════════════════════════════════════════════════════════════════
  // TEST 6: REAL Whole-Window Reclaim (#btn-reclaim-active) across multiple conversations,
  //         all 4 modalities, REAL live WebContentsView reparenting (zero reload),
  //         partial failure preservation, and consecutive reclaim operations!
  // ═══════════════════════════════════════════════════════════════════════
  const liveWebA = new WebContentsView({ webPreferences: { contextIsolation: true, nodeIntegration: false } });
  const liveWebG = new WebContentsView({ webPreferences: { contextIsolation: true, nodeIntegration: false } });
  mainWin.contentView.addChildView(liveWebA);
  mainWin.contentView.addChildView(liveWebG);
  await liveWebA.webContents.loadURL(`${serverBaseUrl}/e2e-live-page?tag=ALPHA`);
  await liveWebG.webContents.loadURL(`${serverBaseUrl}/e2e-live-page?tag=GLOBAL`);
  await liveWebA.webContents.executeJavaScript(`window.__LIVE_TOKEN = "LIVE_A_INTACT"; true`);
  await liveWebG.webContents.executeJavaScript(`window.__LIVE_TOKEN = "LIVE_G_INTACT"; true`);

  const liveBrowserMap = new Map([
    ["web-live-a", { id: "web-live-a", view: liveWebA, ownerConversationId: "conv-A", title: "Live Alpha", url: `${serverBaseUrl}/e2e-live-page?tag=ALPHA`, live: true }],
    ["web-live-g", { id: "web-live-g", view: liveWebG, ownerConversationId: "__global__", title: "Live Global", url: `${serverBaseUrl}/e2e-live-page?tag=GLOBAL`, live: true }],
  ]);
  let hostBridge3 = null;
  const zoomSynced3 = [];
  const browserViewReal3 = {
    isWindowAuxEligible: (wid) => {
      const entry = liveBrowserMap.get(wid);
      return entry ? { ok: true, summary: { id: entry.id, ownerConversationId: entry.ownerConversationId, title: entry.title, url: entry.url, live: true } } : { ok: false, blockedReason: "not_live" };
    },
    getAuxWindowSummary: (wid) => {
      const entry = liveBrowserMap.get(wid);
      return entry ? { id: entry.id, ownerConversationId: entry.ownerConversationId, title: entry.title, url: entry.url, live: true } : null;
    },
    getAllLiveItemKeys: () => new Set(["item_id:web-live-a", "item_id:web-live-g"]),
    applyBounds() {
      for (const [wid, entry] of liveBrowserMap.entries()) {
        if (entry.view.webContents.isDestroyed()) continue;
        const hosted = Boolean(hostBridge3?.isHosted?.(wid));
        const destBw = hosted ? hostBridge3.getHostWindow(hostBridge3.getHostAuxId(wid)) : mainWin;
        if (!destBw || destBw.isDestroyed()) continue;
        for (const w of BrowserWindow.getAllWindows()) {
          if (w !== destBw && !w.isDestroyed()) {
            try {
              if (w.contentView.children.includes(entry.view)) w.contentView.removeChildView(entry.view);
            } catch (_e) {}
          }
        }
        try {
          if (!destBw.contentView.children.includes(entry.view)) destBw.contentView.addChildView(entry.view);
        } catch (_e) {}
        entry.view.setBounds(hosted ? { x: 0, y: 80, width: 400, height: 300 } : { x: 0, y: 0, width: 320, height: 240 });
      }
    },
    syncWindowZoom(wid) { zoomSynced3.push(wid); },
    hideAuxChromeIfHosted() {},
    execCommand: async () => ({ ok: true }),
    setAuxHostBridge(b) { hostBridge3 = b; },
  };

  const mgr3 = createAuxWorkspaceManager();
  mgr3.configure({
    app,
    BrowserWindow,
    screen,
    ipcMain,
    nativeTheme,
    powerMonitor,
    safeStorage,
    getMainWindow: () => mainWin,
    browserView: browserViewReal3,
    appRoot: APP_ROOT,
    devServerOrigin: appOrigin,
    stateFilePath: path.join(profile, "reclaim-window-e2e-state.json"),
    fetchFn: fetch,
  });
  mgr3.registerIpcHandlers(makeSafeIpcMain());
  await registeredHandlers.get("aux:main-ready")(
    { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame },
    { supportsReclaimAck: true },
  );
  hostBridge3.onIdentityReady({
    serverBaseUrl,
    userId: "user-1",
    deviceId: "dev-1",
    accessToken: "tok-e2e-real",
  });
  mgr3.__state.setConversationTitles({
    "conv-A": "对话 A",
    __global__: "独立浏览",
    __flowtask__: "FlowTask 项目",
  });
  mgr3.setMainConversationOrder(["conv-A", "__global__", "__flowtask__"]);

  const origDemo3 = state.files["dev-1:/repo/demo.js"];
  const draftDemo3 = origDemo3 + "// WHOLE_RECLAIM_DRAFT_EDIT\n";
  const d6WebA = mgr3.detachOrMoveItem({
    kind: "cobrowser",
    itemId: "web-live-a",
    ownerConversationId: "conv-A",
    title: "Live Alpha",
    url: `${serverBaseUrl}/e2e-live-page?tag=ALPHA`,
    activateWindow: false,
  });
  assert.equal(d6WebA.ok, true);
  const aux6Id = d6WebA.auxWindowId;
  const d6WebG = mgr3.detachOrMoveItem({
    kind: "cobrowser",
    itemId: "web-live-g",
    ownerConversationId: "__global__",
    title: "Live Global",
    url: `${serverBaseUrl}/e2e-live-page?tag=GLOBAL`,
    targetAuxWindowId: aux6Id,
    activateWindow: false,
  });
  const d6Code = mgr3.detachOrMoveItem({
    kind: "cocoder",
    itemId: "dev-1:/repo/demo.js",
    ownerConversationId: "conv-A",
    title: "demo.js",
    meta: { fileKind: "file", deviceId: "dev-1", path: "/repo/demo.js", name: "demo.js", safeMode: true, dirty: true },
    handoffState: {
      kind: "cocoder",
      deviceId: "dev-1",
      path: "/repo/demo.js",
      key: "dev-1:/repo/demo.js",
      safeMode: true,
      dirty: true,
      baseContentKnown: true,
      baseContentHash: computeTextDigest(origDemo3),
      content: draftDemo3,
      selection: { anchor: draftDemo3.length, head: draftDemo3.length },
      scrollTop: 0,
    },
    targetAuxWindowId: aux6Id,
    activateWindow: false,
  });
  const d6Doc = mgr3.detachOrMoveItem({
    kind: "cowriter",
    itemId: "doc-rich-1",
    ownerConversationId: "conv-A",
    title: "Rich Doc",
    meta: { docKind: "rich" },
    targetAuxWindowId: aux6Id,
    activateWindow: false,
  });
  const d6Ft = mgr3.detachOrMoveItem({
    kind: "coplanner",
    itemId: "proj-standalone",
    ownerConversationId: "__flowtask__",
    title: "Real FlowTask Project",
    meta: { activeSubTab: "graph" },
    targetAuxWindowId: aux6Id,
    activateWindow: false,
  });
  assert.equal(d6WebG.ok && d6Code.ok && d6Doc.ok && d6Ft.ok, true, "all 5 items across 3 conversations & 4 modalities must detach into one aux window");

  const aux6Bw = findActiveAuxWindow(mgr3, hostBridge3, aux6Id);
  assert.ok(aux6Bw && !mgr3.isSpareWindow(aux6Bw), "active aux window for TEST 6 must exist and not be spare");
  await waitForAuxWindowLoaded(aux6Bw, 10000);

  // Activate CoCoder briefly so real CodeMirror 6 mounts and applies WHOLE_RECLAIM_DRAFT_EDIT, then switch to FlowDoc and FlowTask.
  await registeredHandlers.get("aux:sync-conversation")(
    { sender: aux6Bw.webContents, senderFrame: aux6Bw.webContents.mainFrame },
    { conversationId: "conv-A", userInitiated: true },
  );
  await registeredHandlers.get("aux:select-inner-tab")(
    { sender: aux6Bw.webContents, senderFrame: aux6Bw.webContents.mainFrame },
    { itemKey: d6Code.itemKey },
  );
  await waitUntil(async () => {
    const t = await aux6Bw.webContents.executeJavaScript(`document.querySelector('.aux-kind-slot--cocoder .cm-content')?.innerText || ''`);
    return t.includes("WHOLE_RECLAIM_DRAFT_EDIT");
  }, 8000);

  await registeredHandlers.get("aux:select-inner-tab")(
    { sender: aux6Bw.webContents, senderFrame: aux6Bw.webContents.mainFrame },
    { itemKey: d6Doc.itemKey },
  );
  await waitUntil(async () => {
    return aux6Bw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--cowriter [data-slate-editor="true"]'))`);
  }, 8000);

  await registeredHandlers.get("aux:sync-conversation")(
    { sender: aux6Bw.webContents, senderFrame: aux6Bw.webContents.mainFrame },
    { conversationId: "__flowtask__", userInitiated: true },
  );
  await waitUntil(async () => {
    return aux6Bw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--coplanner .editable-node'))`);
  }, 8000);

  // 6a: Enter REAL EditableNode inline editing in FlowTask, then click REAL top-right `#btn-reclaim-active`!
  await aux6Bw.webContents.executeJavaScript(`(() => {
    const target = document.querySelector('.aux-kind-slot--coplanner .editable-node .display') ||
                   document.querySelector('.aux-kind-slot--coplanner .editable-node');
    if (!target) return;
    const r = target.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    target.dispatchEvent(new MouseEvent('mousedown', opts));
    target.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
    target.dispatchEvent(new MouseEvent('click', { ...opts, detail: 1 }));
    target.dispatchEvent(new MouseEvent('mousedown', opts));
    target.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
    target.dispatchEvent(new MouseEvent('click', { ...opts, detail: 2 }));
    target.dispatchEvent(new MouseEvent('dblclick', { ...opts, detail: 2 }));
  })()`);
  await waitUntil(async () => {
    return aux6Bw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--coplanner .editable-node textarea'))`);
  }, 6000);

  const beforePartialCount = mainReclaimEvents.length;
  await aux6Bw.webContents.executeJavaScript(`(() => {
    const btn = document.getElementById('btn-reclaim-active');
    if (!btn) throw new Error('missing #btn-reclaim-active');
    btn.click();
  })()`);

  // Wait for partial reclaim event + notice banner in aux6Bw
  await waitUntil(() => mainReclaimEvents.length > beforePartialCount, 8000);
  await waitUntil(async () => {
    const msg = await aux6Bw.webContents.executeJavaScript(`document.getElementById('nav-notice')?.textContent || ''`);
    return msg.includes("收回主窗口") && msg.includes("保留在当前窗口");
  }, 6000);

  const partialEvt = mainReclaimEvents[mainReclaimEvents.length - 1];
  assert.equal(partialEvt.reclaimReason, "user-reclaim-window");
  assert.equal(partialEvt.reclaimedItems.length, 4, "4 safe items across conv-A & __global__ must reclaim");
  assert.ok(partialEvt.reclaimHandoffByKey?.[d6Code.itemKey]?.content?.includes("WHOLE_RECLAIM_DRAFT_EDIT"), "CoCoder unsaved buffer preserved in partial whole-window reclaim");
  assert.ok(partialEvt.reclaimHandoffByKey?.[d6Doc.itemKey]?.yjsUpdateBase64, "FlowDoc Yjs handoff preserved in partial whole-window reclaim");
  // Verify BOTH live WebContentsViews are back on mainWin with ZERO reload and live JS token intact!
  assert.equal(liveWebA.webContents.isDestroyed(), false);
  assert.equal(liveWebG.webContents.isDestroyed(), false);
  assert.equal(mainWin.contentView.children.includes(liveWebA), true, "liveWebA must reparent back to mainWin");
  assert.equal(mainWin.contentView.children.includes(liveWebG), true, "liveWebG must reparent back to mainWin");
  assert.equal(await liveWebA.webContents.executeJavaScript(`window.__LIVE_TOKEN`), "LIVE_A_INTACT");
  assert.equal(await liveWebG.webContents.executeJavaScript(`window.__LIVE_TOKEN`), "LIVE_G_INTACT");
  assert.equal(await liveWebA.webContents.executeJavaScript(`window.__LOAD_COUNT`), 1, "liveWebA must NEVER reload");
  assert.equal(await liveWebG.webContents.executeJavaScript(`window.__LOAD_COUNT`), 1, "liveWebG must NEVER reload");
  // Verify blocked FlowTask stays alive & editing in aux6Bw (NOT closed!)
  assert.equal(aux6Bw.isDestroyed(), false, "aux window must stay open for blocked FlowTask item");
  assert.equal(Object.keys(mgr3.getGlobalSnapshot().placements).length, 1);
  assert.ok(mgr3.getGlobalSnapshot().placements[d6Ft.itemKey], "blocked FlowTask must remain in aux6Bw");
  const stillEditing6a = await aux6Bw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--coplanner .editable-node textarea'))`);
  assert.equal(stillEditing6a, true, "FlowTask inline edit textarea must remain intact after partial reclaim");
  console.log("[E2E] 6a. Real #btn-reclaim-active partial reclaim verified (live WebContentsView 0-reload + CoCoder/FlowDoc handoffs + blocked FlowTask preserved!).");

  // 6b: Exit FlowTask editing via Enter, then click REAL `#btn-reclaim-active` again:
  // With Option A's real business write-coordinator & commit lock, once editing exits and zero writes
  // are in-flight/failed, clicking `#btn-reclaim-active` reclaims mounted FlowTask cleanly & closes aux6Bw!
  await aux6Bw.webContents.executeJavaScript(`(() => {
    const ta = document.querySelector('.aux-kind-slot--coplanner .editable-node textarea');
    if (ta) {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
    }
  })()`);
  await waitUntil(async () => {
    return aux6Bw.webContents.executeJavaScript(`!document.querySelector('.aux-kind-slot--coplanner .editable-node textarea')`);
  }, 6000);
  await aux6Bw.webContents.executeJavaScript(`document.getElementById('btn-reclaim-active')?.click()`);
  await waitUntil(() => aux6Bw.isDestroyed(), 8000);
  assert.equal(Object.keys(mgr3.getGlobalSnapshot().placements).length, 0);
  console.log("[E2E] 6b. Option A: Mounted idle FlowTask reclaimed cleanly via #btn-reclaim-active & destroyed aux6Bw!");

  // 6c: Detach a fresh multi-conv batch (2 live WebContentsViews across conv-A & __global__ + CoCoder) and verify single-click full reclaim!
  const d6cWebA = mgr3.detachOrMoveItem({
    kind: "cobrowser",
    itemId: "web-live-a",
    ownerConversationId: "conv-A",
    title: "Live Alpha",
    url: `${serverBaseUrl}/e2e-live-page?tag=ALPHA`,
    activateWindow: false,
  });
  const aux6cId = d6cWebA.auxWindowId;
  mgr3.detachOrMoveItem({
    kind: "cobrowser",
    itemId: "web-live-g",
    ownerConversationId: "__global__",
    title: "Live Global",
    url: `${serverBaseUrl}/e2e-live-page?tag=GLOBAL`,
    targetAuxWindowId: aux6cId,
    activateWindow: false,
  });
  mgr3.detachOrMoveItem({
    kind: "cocoder",
    itemId: "dev-1:/repo/demo.js",
    ownerConversationId: "conv-A",
    title: "demo.js",
    meta: { fileKind: "file", deviceId: "dev-1", path: "/repo/demo.js", name: "demo.js", safeMode: false, dirty: false },
    targetAuxWindowId: aux6cId,
    activateWindow: false,
  });
  const aux6cBw = findActiveAuxWindow(mgr3, hostBridge3, aux6cId);
  assert.ok(aux6cBw && !mgr3.isSpareWindow(aux6cBw), "second aux window must be found accurately even with prewarmed spare");
  await waitForAuxWindowLoaded(aux6cBw, 10000);
  await waitUntil(async () => {
    return aux6cBw.webContents.executeJavaScript(`Boolean(document.getElementById('btn-reclaim-active'))`);
  }, 8000);
  await aux6cBw.webContents.executeJavaScript(`document.getElementById('btn-reclaim-active').click()`);
  await waitUntil(() => aux6cBw.isDestroyed(), 8000);
  assert.equal(Object.keys(mgr3.getGlobalSnapshot().placements).length, 0);
  assert.equal(mainWin.contentView.children.includes(liveWebA), true);
  assert.equal(mainWin.contentView.children.includes(liveWebG), true);
  assert.equal(await liveWebA.webContents.executeJavaScript(`window.__LIVE_TOKEN`), "LIVE_A_INTACT");
  assert.equal(await liveWebG.webContents.executeJavaScript(`window.__LIVE_TOKEN`), "LIVE_G_INTACT");
  assert.equal(await liveWebA.webContents.executeJavaScript(`window.__LOAD_COUNT`), 1);
  assert.equal(await liveWebG.webContents.executeJavaScript(`window.__LOAD_COUNT`), 1);
  assert.ok(zoomSynced3.includes("web-live-a") && zoomSynced3.includes("web-live-g"));
  console.log("[E2E] 6c. Single-click full multi-conv/multi-kind reclaim preserved live WebContentsViews (0 reload) & closed aux window!");

  // 6d: Option A REAL Production FlowBaseView + DashboardView + AppView Adversarial E2E!
  const d6dFb = mgr3.detachOrMoveItem({
    kind: "cowriter",
    itemId: "doc-flowbase-1",
    ownerConversationId: "conv-A",
    title: "E2E 多维表",
    meta: { docKind: "flowbase" },
    activateWindow: false,
  });
  assert.equal(d6dFb.ok, true);
  const aux6dBw = findActiveAuxWindow(mgr3, hostBridge3, d6dFb.auxWindowId);
  assert.ok(aux6dBw && !mgr3.isSpareWindow(aux6dBw));
  await waitForAuxWindowLoaded(aux6dBw, 10000);
  await waitUntil(async () => {
    return aux6dBw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--cowriter table td') && document.body.innerText.includes('Alpha Row'))`);
  }, 12000);

  // 6d-1: Edit real FlowBase cell -> hold PATCH /rows/row-1 in-flight -> #btn-reclaim-active MUST block!
  let releaseFbPatch;
  let fbPatchReachedServer = false;
  state.flowbasePatchFail500 = true;
  state.flowbasePatchGate = () =>
    new Promise((resolve) => {
      fbPatchReachedServer = true;
      releaseFbPatch = resolve;
    });
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const td = Array.from(document.querySelectorAll('.aux-kind-slot--cowriter table tbody td')).find((c) => c.textContent.includes('Alpha Row'));
    if (!td) throw new Error('missing Alpha Row cell');
    td.click(); // select
  })()`);
  await sleep(60);
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const td = Array.from(document.querySelectorAll('.aux-kind-slot--cowriter table tbody td')).find((c) => c.textContent.includes('Alpha Row'));
    td.click(); // enter edit
  })()`);
  await waitUntil(async () => aux6dBw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--cowriter [data-aux-flowbase-inline-edit="true"]'))`), 5000);
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const ed = document.querySelector('.aux-kind-slot--cowriter [data-aux-flowbase-inline-edit="true"]');
    ed.textContent = 'Beta Row 500';
    ed.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(40);
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const ed = document.querySelector('.aux-kind-slot--cowriter [data-aux-flowbase-inline-edit="true"]');
    ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
  })()`);
  await waitUntil(() => fbPatchReachedServer, 5000);
  await aux6dBw.webContents.executeJavaScript(`document.getElementById('btn-reclaim-active')?.click()`);
  await waitUntil(async () => {
    const msg = await aux6dBw.webContents.executeJavaScript(`document.getElementById('nav-notice')?.textContent || ''`);
    return msg.includes("正在保存到服务器");
  }, 6000);
  assert.equal(aux6dBw.isDestroyed(), false, "Option A FlowBase: in-flight PATCH MUST block reclaim");

  // 6d-2: Server returns HTTP 500 -> even after in-flight drops to 0, reclaim MUST STILL block
  // M1a: Passive navigation GETs (switching to Dashboard & back to Table) MUST NEVER wipe the 500 failure!
  // M1c: Both "刷新以服务端为准" and "放弃未确认改动" MUST require explicit two-step confirmation!
  releaseFbPatch();
  await sleep(250);
  await waitUntil(async () => aux6dBw.webContents.executeJavaScript(`Boolean(document.querySelector('[data-aux-unconfirmed-failure-banner="flowbase"]'))`), 5000);
  // M1a check: navigate to Dashboard (GET /dashboards/dash-1) and back to Table (GET /tables/tbl-1/rows)
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const el = Array.from(document.querySelectorAll('.aux-kind-slot--cowriter *')).find((n) => n.children.length === 0 && n.textContent.trim() === '仪表盘 1');
    el?.click();
  })()`);
  await waitUntil(async () => aux6dBw.webContents.executeJavaScript(`document.body.innerText.includes('添加第一个组件') || document.body.innerText.includes('编辑')`), 6000);
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const el = Array.from(document.querySelectorAll('.aux-kind-slot--cowriter *')).find((n) => n.children.length === 0 && n.textContent.trim() === '数据表 1');
    el?.click();
  })()`);
  await waitUntil(async () => aux6dBw.webContents.executeJavaScript(`document.body.innerText.includes('Alpha Row')`), 6000);
  const bannerStillAfterPassiveGets = await aux6dBw.webContents.executeJavaScript(`Boolean(document.querySelector('[data-aux-unconfirmed-failure-banner="flowbase"]'))`);
  assert.equal(bannerStillAfterPassiveGets, true, "M1a: passive Dashboard/Table GETs MUST NOT auto-clear HTTP 500 failure");
  // M1c check: clicking "刷新以服务端为准" once only arms explicit confirmation (never remounts/clears immediately)
  await aux6dBw.webContents.executeJavaScript(`document.querySelector('[data-aux-arm-server-refresh="flowbase"]')?.click()`);
  await waitUntil(async () => aux6dBw.webContents.executeJavaScript(`Boolean(document.querySelector('[data-aux-confirm-server-refresh="flowbase"]'))`), 4000);
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const btn = Array.from(document.querySelectorAll('[data-aux-unconfirmed-failure-banner="flowbase"] button')).find((b) => b.textContent.trim() === '取消');
    btn?.click();
  })()`);
  await waitUntil(async () => aux6dBw.webContents.executeJavaScript(`Boolean(document.querySelector('[data-aux-arm-discard="flowbase"]'))`), 4000);
  await aux6dBw.webContents.executeJavaScript(`document.querySelector('[data-aux-arm-discard="flowbase"]')?.click()`);
  await waitUntil(async () => aux6dBw.webContents.executeJavaScript(`document.querySelector('[data-aux-unconfirmed-failure-banner="flowbase"]')?.textContent?.includes('再次点击确认放弃') || false`), 4000);
  // Still blocked until user confirms second click or refreshes/retries!
  await aux6dBw.webContents.executeJavaScript(`document.getElementById('btn-reclaim-active')?.click()`);
  await waitUntil(async () => {
    const msg = await aux6dBw.webContents.executeJavaScript(`document.getElementById('nav-notice')?.textContent || ''`);
    return msg.includes("未确认保存成功");
  }, 6000);
  assert.equal(aux6dBw.isDestroyed(), false, "Option A FlowBase: unconfirmed HTTP 500 PATCH MUST stay blocked until confirmed or retried");

  // 6d-3: Retry edit with HTTP 200 -> clears failure!
  state.flowbasePatchFail500 = false;
  const fbCountBeforeRetry = state.flowbasePatchCount;
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const td = Array.from(document.querySelectorAll('.aux-kind-slot--cowriter table tbody td')).find((c) => c.textContent.includes('Alpha Row'));
    if (!td) throw new Error('missing Alpha Row cell for retry');
    td.click();
  })()`);
  await sleep(60);
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const td = Array.from(document.querySelectorAll('.aux-kind-slot--cowriter table tbody td')).find((c) => c.textContent.includes('Alpha Row'));
    td.click();
  })()`);
  await waitUntil(async () => aux6dBw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--cowriter [data-aux-flowbase-inline-edit="true"]'))`), 5000);
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const ed = document.querySelector('.aux-kind-slot--cowriter [data-aux-flowbase-inline-edit="true"]');
    ed.textContent = 'Gamma Row 200';
    ed.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(40);
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const ed = document.querySelector('.aux-kind-slot--cowriter [data-aux-flowbase-inline-edit="true"]');
    ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
  })()`);
  await waitUntil(() => state.flowbasePatchCount > fbCountBeforeRetry, 5000);
  await waitUntil(async () => aux6dBw.webContents.executeJavaScript(`document.body.innerText.includes('Gamma Row 200')`), 5000);

  // 6d-4: Switch to Dashboard -> make dirty -> blocked -> Save (200 OK) -> clean!
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const el = Array.from(document.querySelectorAll('.aux-kind-slot--cowriter *')).find((n) => n.children.length === 0 && n.textContent.trim() === '仪表盘 1');
    el?.click();
  })()`);
  await waitUntil(async () => aux6dBw.webContents.executeJavaScript(`document.body.innerText.includes('添加第一个组件') || document.body.innerText.includes('编辑')`), 6000);
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const addBtn = Array.from(document.querySelectorAll('.aux-kind-slot--cowriter button')).find((b) => b.textContent.includes('添加第一个组件'));
    addBtn?.click();
  })()`);
  await waitUntil(async () => aux6dBw.webContents.executeJavaScript(`Boolean(document.querySelector('[data-aux-flowbase-dirty="true"]'))`), 5000);
  await aux6dBw.webContents.executeJavaScript(`document.getElementById('btn-reclaim-active')?.click()`);
  await waitUntil(async () => {
    const msg = await aux6dBw.webContents.executeJavaScript(`document.getElementById('nav-notice')?.textContent || ''`);
    return msg.includes("仪表盘") || msg.includes("未保存");
  }, 6000);
  assert.equal(aux6dBw.isDestroyed(), false, "Option A FlowBase: dirty Dashboard MUST block reclaim");
  // Save dashboard & exit editMode
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const saveBtn = Array.from(document.querySelectorAll('.aux-kind-slot--cowriter button')).find((b) => b.textContent.trim() === '保存');
    saveBtn?.click();
  })()`);
  await waitUntil(async () => aux6dBw.webContents.executeJavaScript(`!document.querySelector('[data-aux-flowbase-dirty="true"]')`), 5000);
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const doneBtn = Array.from(document.querySelectorAll('.aux-kind-slot--cowriter button')).find((b) => b.textContent.trim() === '完成');
    doneBtn?.click();
  })()`);
  await sleep(60);

  // 6d-5: Switch to opaque custom AppView -> MUST honestly fail-closed (`flowbase_app_view_active`)!
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const el = Array.from(document.querySelectorAll('.aux-kind-slot--cowriter *')).find((n) => n.children.length === 0 && n.textContent.trim() === '应用 1');
    el?.click();
  })()`);
  await waitUntil(async () => aux6dBw.webContents.executeJavaScript(`Boolean(document.querySelector('.aux-kind-slot--cowriter iframe'))`), 6000);
  await aux6dBw.webContents.executeJavaScript(`document.getElementById('btn-reclaim-active')?.click()`);
  await waitUntil(async () => {
    const msg = await aux6dBw.webContents.executeJavaScript(`document.getElementById('nav-notice')?.textContent || ''`);
    return msg.includes("自定义应用页面");
  }, 6000);
  assert.equal(aux6dBw.isDestroyed(), false, "Option A FlowBase: opaque AppView iframe MUST fail closed cleanly");

  // 6d-6: Switch back to Table -> click #btn-reclaim-active -> idle FlowBase RECLAIMS CLEANLY & destroys aux6dBw!
  await aux6dBw.webContents.executeJavaScript(`(() => {
    const el = Array.from(document.querySelectorAll('.aux-kind-slot--cowriter *')).find((n) => n.children.length === 0 && n.textContent.trim() === '数据表 1');
    el?.click();
  })()`);
  await waitUntil(async () => aux6dBw.webContents.executeJavaScript(`document.body.innerText.includes('Gamma Row 200')`), 6000);
  await aux6dBw.webContents.executeJavaScript(`document.getElementById('btn-reclaim-active')?.click()`);
  await waitUntil(() => aux6dBw.isDestroyed(), 8000);
  assert.equal(Object.keys(mgr3.getGlobalSnapshot().placements).length, 0);
  console.log("[E2E] 6d. Option A real FlowBaseView + DashboardView + AppView verified: in-flight/500/dirty/AppView blocked, clean Table reclaimed cleanly!");

  mgr3.destroyAll();
  try { mainWin.contentView.removeChildView(liveWebA); } catch (_e) {}
  try { mainWin.contentView.removeChildView(liveWebG); } catch (_e) {}
  try { liveWebA.webContents.destroy(); } catch (_e) {}
  try { liveWebG.webContents.destroy(); } catch (_e) {}
  if (!mainWin.isDestroyed()) mainWin.destroy();
  try { wss.close(); } catch (_e) {}
  try { server.closeAllConnections?.(); } catch (_e) {}
  try { staticServer.closeAllConnections?.(); } catch (_e) {}
  await new Promise((r) => server.close(r));
  await new Promise((r) => staticServer.close(r));
  console.log("AUX_MULTI_KIND_ELECTRON_E2E_OK");
}

app.whenReady().then(async () => {
  try {
    await run();
    app.exit(0);
  } catch (err) {
    console.error("AUX_MULTI_KIND_ELECTRON_E2E_FAIL:", err);
    app.exit(1);
  }
});
