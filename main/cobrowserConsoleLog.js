"use strict";

// Ordinary CoBrowser page console capture. This module deliberately uses only
// Electron's host-side console-message event: it never evaluates JavaScript,
// installs a preload, opens DevTools/CDP, or writes page output to disk.
const crypto = require("crypto");

const MAX_ENTRIES = 256;
const MAX_BUFFER_BYTES = 256 * 1024;
const MAX_MESSAGE_CHARS = 8 * 1024;
const MAX_RESULT_ENTRIES = 100;
const MAX_RESULT_BYTES = 64 * 1024;
const LEVELS = new Set(["debug", "info", "log", "warn", "error"]);

function text(value, max = MAX_MESSAGE_CHARS) {
  const s = String(value == null ? "" : value);
  return s.length <= max ? s : `${s.slice(0, max)}…[truncated]`;
}

function publicSource(value) {
  const raw = text(value, 2048);
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" || url.protocol === "https:") return `${url.origin}${url.pathname}`;
  } catch (_e) {}
  return raw;
}

function levelName(value) {
  if (typeof value === "string") {
    const s = value.toLowerCase();
    if (s === "verbose" || s === "debug") return "debug";
    if (s === "warning" || s === "warn") return "warn";
    if (LEVELS.has(s)) return s;
  }
  return ({ 0: "debug", 1: "info", 2: "warn", 3: "error" })[Number(value)] || "log";
}

function eventDetails(args) {
  const first = args[0];
  if (first && typeof first === "object" && ("message" in first || "lineNumber" in first)) return first;
  return { level: args[0], message: args[1], lineNumber: args[2], sourceId: args[3] };
}

function entryType(level, message) {
  if (level === "error" && /(?:^|\s)(?:Uncaught(?:\s+\w+Error)?|Unhandled Promise Rejection)\b/i.test(message)) {
    return "exception";
  }
  return "console";
}

function attachConsoleLog(win) {
  const wc = win?.view?.webContents;
  if (!wc || wc.isDestroyed()) return null;
  const state = {
    captureId: crypto.randomBytes(8).toString("hex"),
    startedAt: Date.now(),
    nextSeq: 1,
    dropped: 0,
    clearGeneration: 0,
    clearedEntries: 0,
    lastClearedAt: null,
    clearedThroughSeq: 0,
    bytes: 0,
    entries: [],
  };
  win._consoleLog = state;
  wc.on("console-message", (_event, ...args) => {
    const d = eventDetails(args);
    const level = levelName(d.level);
    const message = text(d.message);
    const item = {
      seq: state.nextSeq++,
      at: Date.now(),
      document_seq: Number(win._navSeq || 0),
      level,
      type: entryType(level, message),
      message,
      source: publicSource(d.sourceId),
      line: Number.isFinite(Number(d.lineNumber)) ? Math.max(0, Number(d.lineNumber)) : 0,
    };
    item._bytes = Buffer.byteLength(JSON.stringify(item));
    state.entries.push(item);
    state.bytes += item._bytes;
    while (state.entries.length > MAX_ENTRIES || state.bytes > MAX_BUFFER_BYTES) {
      const removed = state.entries.shift();
      state.bytes -= removed?._bytes || 0;
      state.dropped += 1;
    }
  });
  return state;
}

function queryConsoleLog(win, input = {}) {
  const state = win?._consoleLog;
  if (!state) return { ok: false, error: "console_capture_unavailable" };
  const rawLevels = Array.isArray(input.levels) ? input.levels.map((level) => String(level).toLowerCase()) : [];
  const invalid = rawLevels.filter((level) => !LEVELS.has(level) && level !== "warning" && level !== "verbose");
  if (invalid.length) return { ok: false, error: "invalid_console_level", allowed_levels: [...LEVELS] };
  const requested = rawLevels.map(levelName);
  const levels = requested.length ? new Set(requested) : null;
  const documentScope = input.document_scope == null ? "all" : String(input.document_scope);
  if (!new Set(["all", "current", "specified"]).has(documentScope)) {
    return { ok: false, error: "invalid_document_scope", allowed_document_scopes: ["all", "current", "specified"] };
  }
  const hasDocumentSeq = input.document_seq != null;
  const rawDocumentSeq = Number(input.document_seq);
  if (documentScope === "specified" && (!hasDocumentSeq || !Number.isInteger(rawDocumentSeq) || rawDocumentSeq < 0)) {
    return { ok: false, error: "document_seq_required" };
  }
  // Strict tool gateways may materialize nullable/optional fields as scalar
  // defaults. document_seq has meaning only for the explicit specified scope;
  // ignore it for all/current instead of treating gateway filler as user intent.
  const currentDocumentSeq = Number(win._navSeq || 0);
  const selectedDocumentSeq = documentScope === "current" ? currentDocumentSeq
    : documentScope === "specified" ? rawDocumentSeq : null;
  const since = Math.max(0, Number.isFinite(Number(input.since_seq)) ? Math.floor(Number(input.since_seq)) : 0);
  const limit = Math.max(1, Math.min(MAX_RESULT_ENTRIES,
    Number.isFinite(Number(input.limit)) ? Math.floor(Number(input.limit)) : 50));
  const matches = state.entries.filter((item) => item.seq > since
    && (!levels || levels.has(item.level))
    && (selectedDocumentSeq == null || item.document_seq === selectedDocumentSeq));
  const output = [];
  let outputBytes = 0;
  for (const stored of matches.slice(-limit)) {
    const { _bytes, ...item } = stored;
    const size = Buffer.byteLength(JSON.stringify(item));
    if (output.length && outputBytes + size > MAX_RESULT_BYTES) break;
    output.push(item);
    outputBytes += size;
  }
  return {
    ok: true,
    capture_id: state.captureId,
    capture_started_at: state.startedAt,
    capture_scope: "ordinary_window_memory_only",
    current_document_seq: currentDocumentSeq,
    document_scope: documentScope,
    ...(selectedDocumentSeq == null ? {} : { selected_document_seq: selectedDocumentSeq }),
    oldest_seq: state.entries[0]?.seq || state.nextSeq,
    next_seq: state.nextSeq,
    dropped_entries: state.dropped,
    clear_generation: state.clearGeneration,
    cleared_entries_total: state.clearedEntries,
    last_cleared_at: state.lastClearedAt,
    cleared_through_seq: state.clearedThroughSeq,
    returned_entries: output.length,
    truncated: matches.length > output.length,
    entries: output,
  };
}

function clearConsoleLog(win, input = {}) {
  const state = win?._consoleLog;
  if (!state) return { ok: false, error: "console_capture_unavailable" };
  // Clear is deliberately whole-buffer. Ignore query-only fields because some
  // strict model gateways fill every declared property even when it is nullable;
  // accepting those fillers must not make the explicit clear action unusable.
  const clearedEntries = state.entries.length;
  const clearedThroughSeq = state.nextSeq - 1;
  state.entries.length = 0;
  state.bytes = 0;
  state.clearGeneration += 1;
  state.clearedEntries += clearedEntries;
  state.lastClearedAt = Date.now();
  state.clearedThroughSeq = clearedThroughSeq;
  return {
    ok: true,
    action: "clear",
    capture_id: state.captureId,
    capture_started_at: state.startedAt,
    capture_scope: "ordinary_window_memory_only",
    current_document_seq: Number(win._navSeq || 0),
    clear_generation: state.clearGeneration,
    cleared_at: state.lastClearedAt,
    cleared_entries: clearedEntries,
    cleared_entries_total: state.clearedEntries,
    cleared_through_seq: clearedThroughSeq,
    next_seq: state.nextSeq,
    dropped_entries: state.dropped,
  };
}

function operateConsoleLog(win, input = {}) {
  const action = input.action == null ? "query" : String(input.action);
  if (action === "query") return queryConsoleLog(win, input);
  if (action === "clear") return clearConsoleLog(win, input);
  return { ok: false, error: "invalid_console_action", allowed_actions: ["query", "clear"] };
}

module.exports = {
  attachConsoleLog,
  queryConsoleLog,
  clearConsoleLog,
  operateConsoleLog,
  MAX_ENTRIES,
  MAX_BUFFER_BYTES,
  MAX_MESSAGE_CHARS,
  MAX_RESULT_ENTRIES,
  MAX_RESULT_BYTES,
};
