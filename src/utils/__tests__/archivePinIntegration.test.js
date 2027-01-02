import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createPinSync } from "../conversationPins.js";
import { createArchiveHttpError, createConversationArchiveSync } from "../conversationArchives.js";
import { runInboxStreamLoop } from "../../lib/streamInbox.js";

async function waitFor(predicate, timeoutMs = 4000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

test("Real HTTP+SSE cross-device Desktop + Web archive-unpin call chain, flush race guard, failures, and legacy fallback", async () => {
  const state = {
    mode: "modern", // "modern" | "legacy_no_unpin"
    failPreCommit: false,
    failPostCommit: false,
    failLegacyUnpinPost: false,
    delayPinAddMs: 0,
    archives: [],
    archiveEpoch: "0",
    archiveSeq: 0,
    itemRevs: new Map(),
    pins: [],
    collapsed: [],
    pinsSeq: 0,
    pinsInitialized: false,
    sseClients: new Set(),
    pinPostCount: 0,
  };

  const pinFrame = () => ({
    conversation_ids: [...state.pins],
    collapsed_ids: [...state.collapsed],
    seq: state.pinsSeq,
    initialized: state.pinsInitialized,
  });

  const archiveFrame = (includeCas = true) => ({
    conversation_ids: [...state.archives],
    epoch: state.archiveEpoch,
    seq: state.archiveSeq,
    ...(includeCas
      ? {
          cas_supported: true,
          cas_gate_mode: "enforced",
          item_revs: Object.fromEntries(state.itemRevs.entries()),
        }
      : {}),
  });

  const broadcast = (payload) => {
    const wire = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of state.sseClients) {
      try { res.write(wire); } catch { /* ignore */ }
    }
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/core/chat/inbox/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      state.sseClients.add(res);
      req.on("close", () => state.sseClients.delete(res));
      res.write(`data: ${JSON.stringify({ type: "inbox_snapshot", running: {}, unread: {} })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "conversation_pins", ...pinFrame() })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "conversation_archives", ...archiveFrame(false) })}\n\n`);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/user/conversation-pins") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(pinFrame()));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/user/conversation-pins") {
      state.pinPostCount += 1;
      const body = await readJsonBody(req);
      const ops = body.operations || [];
      if (state.delayPinAddMs > 0 && ops.some((o) => o.op === "add")) {
        await new Promise((r) => setTimeout(r, state.delayPinAddMs));
      }
      if (state.failLegacyUnpinPost && ops.some((o) => o.op === "remove")) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Redis unavailable" }));
        return;
      }
      state.pinsInitialized = true;
      for (const op of ops) {
        if (op.op === "add" && !state.pins.includes(op.id)) state.pins.push(op.id);
        if (op.op === "remove") {
          state.pins = state.pins.filter((x) => x !== op.id);
          state.collapsed = state.collapsed.filter((x) => x !== op.id);
        }
        if (op.op === "set_collapsed") {
          state.collapsed = state.collapsed.filter((x) => x !== op.id);
          if (op.collapsed && state.pins.includes(op.id)) state.collapsed.push(op.id);
        }
      }
      state.pinsSeq += 1;
      const pf = pinFrame();
      broadcast({ type: "conversation_pins", ...pf });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(pf));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/user/conversation-archives") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(archiveFrame(url.searchParams.get("include_item_revs") === "1")));
      return;
    }

    if (req.method === "PUT" && url.pathname.startsWith("/api/user/conversation-archives/")) {
      const cid = decodeURIComponent(url.pathname.split("/").pop());
      const body = await readJsonBody(req);
      const archived = Boolean(body.archived);
      if (archived && state.failPreCommit) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          detail: {
            code: "archive_unpin_unavailable",
            message: "置顶同步服务暂不可用，未执行归档以避免状态不一致",
            archived_committed: false,
            unpinned: false,
          },
        }));
        return;
      }
      const curRev = state.itemRevs.get(cid) ?? 0;
      if (body.expected_item_rev !== undefined && body.expected_item_rev !== curRev) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          detail: {
            code: "archive_item_rev_conflict",
            message: "conflict",
            snapshot: archiveFrame(true),
          },
        }));
        return;
      }
      let archiveChanged = false;
      if (archived) {
        if (state.archiveEpoch === "0") state.archiveEpoch = "epoch-1";
        if (!state.archives.includes(cid)) {
          state.archives.unshift(cid);
          state.archiveSeq += 1;
          archiveChanged = true;
        }
      } else {
        const before = state.archives.length;
        state.archives = state.archives.filter((x) => x !== cid);
        if (state.archives.length !== before) {
          state.archiveSeq += 1;
          archiveChanged = true;
        }
      }
      state.itemRevs.set(cid, curRev + 1);
      const snap = {
        ...archiveFrame(true),
        item_rev: curRev + 1,
        op_status: {
          op_id: body.op_id,
          status: "applied",
          conversation_id: cid,
          archived,
          epoch: state.archiveEpoch,
          seq: state.archiveSeq,
          replayed: false,
        },
      };

      if (archived && state.mode === "modern") {
        if (state.failPostCommit) {
          if (archiveChanged) broadcast({ type: "conversation_archives", ...archiveFrame(false) });
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            detail: {
              code: "archive_unpin_failed",
              message: "对话已归档，但取消置顶同步失败",
              archived_committed: true,
              unpinned: false,
              snapshot: snap,
            },
          }));
          return;
        }
        let pinChanged = false;
        if (state.pins.includes(cid) || state.collapsed.includes(cid)) {
          state.pins = state.pins.filter((x) => x !== cid);
          state.collapsed = state.collapsed.filter((x) => x !== cid);
          state.pinsSeq += 1;
          pinChanged = true;
        }
        if (archiveChanged) broadcast({ type: "conversation_archives", ...archiveFrame(false) });
        if (pinChanged) broadcast({ type: "conversation_pins", ...pinFrame() });
        snap.unpinned = pinChanged;
        snap.pins = pinFrame();
      } else if (archiveChanged) {
        broadcast({ type: "conversation_archives", ...archiveFrame(false) });
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(snap));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const makeArchiveRequester = () => async (change, { signal, opId, includeItemRevs } = {}) => {
    const suffix = change ? `/${encodeURIComponent(change.id)}` : "";
    const params = [];
    if (!change && includeItemRevs) params.push("include_item_revs=1");
    if (!change && opId) params.push(`op_id=${encodeURIComponent(opId)}`);
    const query = params.length ? `?${params.join("&")}` : "";
    const res = await fetch(`${baseUrl}/api/user/conversation-archives${suffix}${query}`, {
      method: change ? "PUT" : "GET",
      signal,
      headers: change ? { "Content-Type": "application/json" } : {},
      ...(change ? { body: JSON.stringify(change) } : {}),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const d = body?.detail && typeof body.detail === "object" ? body.detail : {};
      throw createArchiveHttpError(res.status, d.message || `HTTP ${res.status}`, {
        conflictSnapshot: d.snapshot || null,
        archiveSnapshot: d.snapshot || null,
        archiveErrorCode: d.code || "",
        archiveErrorMessage: d.message || "",
      });
    }
    return res.json();
  };

  // Wire Desktop client (pinSync + archiveSync + real SSE stream)
  let desktopPins = [];
  let desktopArchives = [];
  const desktopErrors = [];
  const desktopPinSync = createPinSync({
    request: async (operations) => {
      const res = await fetch(`${baseUrl}/api/user/conversation-pins`, {
        method: operations ? "POST" : "GET",
        headers: { "Content-Type": "application/json" },
        ...(operations ? { body: JSON.stringify({ operations }) } : {}),
      });
      if (!res.ok) throw new Error(`Pin HTTP ${res.status}`);
      return res.json();
    },
    onChange: (ids) => { desktopPins = ids; },
    onError: (e) => { desktopErrors.push(e); },
  });
  const desktopArchiveSync = createConversationArchiveSync({
    request: makeArchiveRequester(),
    onChange: (s) => { desktopArchives = s.archiveIds; },
    onError: (e) => { desktopErrors.push(e); },
    onPinFrame: (pf) => desktopPinSync.receive(pf),
  });
  const desktopSetArchived = async (id, archived) => {
    if (archived) {
      await desktopPinSync.flush();
      const res = await desktopArchiveSync.setArchived(id, true);
      if (res && typeof res.unpinned !== "boolean" && desktopPinSync.isPinned(id)) {
        await desktopPinSync.removeConfirmed(id);
      }
      return res;
    }
    return desktopArchiveSync.setArchived(id, false);
  };

  // Wire second device (Web-equivalent archiveSync + legacy fallback)
  let webArchives = [];
  const webErrors = [];
  const webArchiveSync = createConversationArchiveSync({
    request: makeArchiveRequester(),
    onChange: (s) => { webArchives = s.archiveIds; },
    onError: (e) => { webErrors.push(e); },
  });
  const webSetArchived = async (id, archived) => {
    const res = await webArchiveSync.setArchived(id, archived);
    if (archived && res && typeof res.unpinned !== "boolean") {
      const getRes = await fetch(`${baseUrl}/api/user/conversation-pins`);
      if (!getRes.ok) throw new Error("pin get failed");
      const pf = await getRes.json();
      if ((pf.conversation_ids || []).includes(id) || (pf.collapsed_ids || []).includes(id)) {
        const postRes = await fetch(`${baseUrl}/api/user/conversation-pins`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ operations: [{ op: "remove", id }] }),
        });
        if (!postRes.ok) {
          const err = new Error("unpin failed");
          err.archiveUnpinFailed = true;
          err.archivedCommitted = true;
          throw err;
        }
      }
    }
    return res;
  };

  const stopSse = runInboxStreamLoop(baseUrl, (ev, meta) => {
    if (ev.type === "conversation_pins") desktopPinSync.receive(ev);
    if (ev.type === "conversation_archives") {
      desktopArchiveSync.receive(ev, { connectionId: meta?.connectionId });
      webArchiveSync.receive(ev, { connectionId: meta?.connectionId });
    }
  });

  try {
    await Promise.all([desktopPinSync.start(), desktopArchiveSync.start(), webArchiveSync.start()]);
    await waitFor(() => state.sseClients.size === 1);

    // 1. Archive unpinned conversation on Web -> pins stay uninitialized (0 POSTs!)
    await webSetArchived("c-unpinned", true);
    await waitFor(() => desktopArchives.includes("c-unpinned"));
    assert.equal(state.pinsInitialized, false);
    assert.equal(state.pinPostCount, 0);

    // 2. Pin c-web-arch & c-keep on Desktop, then archive c-web-arch from Web -> Desktop unpins via SSE!
    desktopPinSync.mutate([{ op: "add", id: "c-keep" }, { op: "add", id: "c-web-arch" }]);
    await desktopPinSync.flush();
    assert.deepEqual(desktopPins, ["c-keep", "c-web-arch"]);

    await webSetArchived("c-web-arch", true);
    await waitFor(() => desktopArchives.includes("c-web-arch") && !desktopPins.includes("c-web-arch"));
    assert.deepEqual(desktopPins, ["c-keep"]);

    // 3. Restore c-web-arch from Desktop -> unarchives across both, does NOT auto-pin!
    await desktopSetArchived("c-web-arch", false);
    await waitFor(() => !webArchives.includes("c-web-arch") && !desktopArchives.includes("c-web-arch"));
    assert.deepEqual(desktopPins, ["c-keep"]);

    // 4. Desktop race guard: slow pin `add` in flight + immediate archive -> flush waits for add,
    //    then server archives + unpins so it NEVER re-pins behind archive!
    state.delayPinAddMs = 120;
    desktopPinSync.mutate([{ op: "add", id: "c-flush-race" }]);
    await desktopSetArchived("c-flush-race", true);
    state.delayPinAddMs = 0;
    assert.ok(desktopArchives.includes("c-flush-race"));
    assert.ok(!desktopPins.includes("c-flush-race"));
    assert.ok(!state.pins.includes("c-flush-race"));

    // 5. Pre-commit & post-commit 503 failure handling: never falsely show success!
    desktopPinSync.mutate([{ op: "add", id: "c-fail-503" }]);
    await desktopPinSync.flush();
    state.failPreCommit = true;
    await assert.rejects(() => webSetArchived("c-fail-503", true), (e) => e.archiveUnpinUnavailable === true);
    assert.ok(!webArchives.includes("c-fail-503") && desktopPins.includes("c-fail-503"));
    state.failPreCommit = false;

    state.failPostCommit = true;
    await assert.rejects(() => desktopSetArchived("c-fail-503", true), (e) => e.archiveUnpinFailed === true && e.archivedCommitted === true);
    assert.ok(desktopArchives.includes("c-fail-503"), "archive truth reflected");
    assert.ok(desktopPins.includes("c-fail-503"), "pin stays honestly visible until unpin succeeds");
    state.failPostCommit = false;

    // Retry archive cleanly finishes unpin
    await desktopSetArchived("c-fail-503", true);
    assert.ok(!desktopPins.includes("c-fail-503"));

    // 6. Legacy server fallback (server omits unpinned/pins on PUT 200)
    state.mode = "legacy_no_unpin";
    desktopPinSync.mutate([{ op: "add", id: "c-legacy-pin" }]);
    await desktopPinSync.flush();

    // Legacy fallback failure MUST reject and keep tab pinned
    state.failLegacyUnpinPost = true;
    await assert.rejects(() => desktopSetArchived("c-legacy-pin", true), (e) => e.archiveUnpinFailed === true);
    assert.ok(desktopPins.includes("c-legacy-pin"));
    state.failLegacyUnpinPost = false;

    // Legacy fallback success unpins cleanly from Web too
    await webSetArchived("c-legacy-pin", true);
    await waitFor(() => !desktopPins.includes("c-legacy-pin"));
    assert.ok(!state.pins.includes("c-legacy-pin"));
  } finally {
    stopSse();
    desktopPinSync.dispose();
    desktopArchiveSync.dispose();
    webArchiveSync.dispose();
    for (const res of state.sseClients) {
      try { res.end(); } catch { /* ignore */ }
    }
    await new Promise((resolve) => server.close(resolve));
  }
});
