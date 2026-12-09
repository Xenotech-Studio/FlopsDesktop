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
  const since = Math.max(0, Number.isFinite(Number(input.since_seq)) ? Math.floor(Number(input.since_seq)) : 0);
  const limit = Math.max(1, Math.min(MAX_RESULT_ENTRIES,
    Number.isFinite(Number(input.limit)) ? Math.floor(Number(input.limit)) : 50));
  const matches = state.entries.filter((item) => item.seq > since && (!levels || levels.has(item.level)));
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
    current_document_seq: Number(win._navSeq || 0),
    oldest_seq: state.entries[0]?.seq || state.nextSeq,
    next_seq: state.nextSeq,
    dropped_entries: state.dropped,
    returned_entries: output.length,
    truncated: matches.length > output.length,
    entries: output,
  };
}

module.exports = {
  attachConsoleLog,
  queryConsoleLog,
  MAX_ENTRIES,
  MAX_BUFFER_BYTES,
  MAX_MESSAGE_CHARS,
  MAX_RESULT_ENTRIES,
  MAX_RESULT_BYTES,
};
