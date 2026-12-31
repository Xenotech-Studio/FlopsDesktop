/**
 * Live-state handoff & unsaved/editing protection helpers for cross-window
 * migration of CoCoder code files, FlowDoc documents, and FlowTask projects.
 *
 * All transferred state is strictly IN-MEMORY across BrowserWindows (never
 * written to disk) and cleared immediately upon consumption or logout.
 */

import { EditorView } from "@codemirror/view";
import {
  exportDocSessionUpdate,
  inspectDocSessionSyncState,
  seedDocSessionUpdate,
} from "../flowdoc/cowriterDocSession.js";

const MAIN_HANDOFF_TTL_MS = 60000;
const pendingMainReclaimHandoffs = new Map(); // itemKey -> { handoff, storedAt }
const mainReclaimListeners = new Set();

export function makeAuxItemKey(kind, itemId, ownerConversationId = "") {
  const k = String(kind || "").trim().toLowerCase();
  const id = String(itemId || "").trim();
  const owner = String(ownerConversationId || "").trim();
  if (!k || !id) return "";
  if (k === "cobrowser") return `cobrowser:${id}`;
  if (owner) {
    const prefix = `${owner}::`;
    return id.startsWith(prefix) ? `${k}:${id}` : `${k}:${prefix}${id}`;
  }
  return `${k}:${id}`;
}

export function stashMainReclaimHandoff(itemKey, handoff) {
  const key = String(itemKey || "").trim();
  if (!key || !handoff || typeof handoff !== "object") return;
  pendingMainReclaimHandoffs.set(key, { handoff, storedAt: Date.now() });
  for (const fn of mainReclaimListeners) {
    try { fn(key, handoff); } catch (_e) {}
  }
}

export function peekMainReclaimHandoff(itemKey) {
  const key = String(itemKey || "").trim();
  const entry = pendingMainReclaimHandoffs.get(key);
  if (!entry) return null;
  if (Date.now() - entry.storedAt > MAIN_HANDOFF_TTL_MS) {
    pendingMainReclaimHandoffs.delete(key);
    return null;
  }
  return entry.handoff;
}

export function consumeMainReclaimHandoff(itemKey) {
  const key = String(itemKey || "").trim();
  const val = peekMainReclaimHandoff(key);
  if (val) pendingMainReclaimHandoffs.delete(key);
  return val;
}

export function subscribeMainReclaimHandoff(cb) {
  if (typeof cb !== "function") return () => {};
  mainReclaimListeners.add(cb);
  return () => mainReclaimListeners.delete(cb);
}

export function clearMainReclaimHandoffs() {
  pendingMainReclaimHandoffs.clear();
}

/* ───────────────────────── CoCoder Live DOM / CM6 Handoff ───────────────────────── */

function findVisibleCocoderEditorView(containerEl) {
  if (!containerEl || typeof containerEl.querySelectorAll !== "function") return null;
  const editors = Array.from(containerEl.querySelectorAll(".cm-editor"));
  if (editors.length === 0) return null;
  // Prefer the non-hidden editor when keep-alive siblings exist
  const preferred =
    editors.find((el) => {
      const slot = el.closest(".cocoder-file-slot, .aux-kind-slot");
      if (!slot) return true;
      return !slot.hidden && slot.style.display !== "none";
    }) || editors[0];
  try {
    const view = EditorView.findFromDOM(preferred);
    return view ? { view, editorEl: preferred } : null;
  } catch (_e) {
    return null;
  }
}

export function inspectCocoderDomState(containerEl, { safeMode = false, offline = false } = {}) {
  const found = findVisibleCocoderEditorView(containerEl);
  const scope = found?.editorEl?.closest?.(".cocoder-file-view") || containerEl;
  const dirtyIndi = Boolean(scope?.querySelector?.(".cocoder-save-indi--dirty"));
  const savingIndi = Boolean(scope?.querySelector?.(".cocoder-save-indi--saving"));
  const errorIndi = Boolean(scope?.querySelector?.(".cocoder-save-indi--error"));
  const extChanged = Boolean(scope?.querySelector?.(".cocoder-ext-banner"));
  const dirty = dirtyIndi || savingIndi || errorIndi;
  const saveStatus = errorIndi
    ? "error"
    : savingIndi
      ? "saving"
      : dirtyIndi
        ? "dirty"
        : "idle";
  return {
    hasEditor: Boolean(found?.view),
    view: found?.view || null,
    dirty,
    saveStatus,
    extChanged,
    safeMode: Boolean(safeMode),
    offline: Boolean(offline),
    offlineDirty: Boolean(offline && dirty),
  };
}

export function extractCocoderDomHandoff(containerEl, { safeMode = false, offline = false, file = null } = {}) {
  const st = inspectCocoderDomState(containerEl, { safeMode, offline });
  if (st.offlineDirty) {
    return {
      ok: false,
      blocked: true,
      reason: "cocoder_offline_dirty_blocked",
      userMessage: "该执行端当前离线且文件存在未保存改动，已阻止跨窗迁移以保护未保存内容。",
    };
  }
  if (st.extChanged) {
    return {
      ok: false,
      blocked: true,
      reason: "cocoder_external_conflict_blocked",
      userMessage: "该文件存在未解决的外部修改冲突，请先处理冲突后再跨窗迁移。",
    };
  }
  const view = st.view;
  const handoff = {
    kind: "cocoder",
    safeMode: Boolean(safeMode),
    dirty: st.dirty,
    saveStatus: st.saveStatus,
    ...(file ? { deviceId: file.deviceId || "", path: file.path || "" } : {}),
  };
  if (view) {
    try {
      const sel = view.state.selection.main;
      handoff.selection = { anchor: sel.anchor, head: sel.head };
      handoff.scrollTop = Math.round(view.scrollDOM?.scrollTop || 0);
      handoff.scrollLeft = Math.round(view.scrollDOM?.scrollLeft || 0);
      if (st.dirty) {
        handoff.content = view.state.doc.toString();
      }
    } catch (_e) {}
  }
  return {
    ok: true,
    dirty: st.dirty,
    extChanged: st.extChanged,
    offlineDirty: st.offlineDirty,
    handoff,
  };
}

/**
 * Apply a transferred CoCoder live handoff (unsaved buffer, selection, scroll)
 * onto a mounted CocoderFileView once its CodeMirror EditorView finishes loading.
 * Returns a cancel function.
 */
export function applyCocoderDomHandoff(containerEl, handoff, { maxWaitMs = 6000, onApplied = null } = {}) {
  if (!containerEl || !handoff || typeof handoff !== "object") return () => {};
  let cancelled = false;
  const startedAt = Date.now();
  let timer = null;

  const tryApply = () => {
    if (cancelled) return;
    const found = findVisibleCocoderEditorView(containerEl);
    if (!found?.view) {
      if (Date.now() - startedAt < maxWaitMs) {
        timer = setTimeout(tryApply, 60);
      }
      return;
    }
    const { view } = found;
    try {
      const spec = {};
      let targetLen = view.state.doc.length;
      if (handoff.dirty && typeof handoff.content === "string") {
        const curText = view.state.doc.toString();
        if (curText !== handoff.content) {
          spec.changes = { from: 0, to: curText.length, insert: handoff.content };
          targetLen = handoff.content.length;
        }
      }
      if (handoff.selection && Number.isFinite(handoff.selection.anchor) && Number.isFinite(handoff.selection.head)) {
        spec.selection = {
          anchor: Math.max(0, Math.min(handoff.selection.anchor, targetLen)),
          head: Math.max(0, Math.min(handoff.selection.head, targetLen)),
        };
      }
      if (spec.changes || spec.selection) {
        view.dispatch(spec);
      }
      if (view.scrollDOM) {
        if (Number.isFinite(handoff.scrollTop)) view.scrollDOM.scrollTop = handoff.scrollTop;
        if (Number.isFinite(handoff.scrollLeft)) view.scrollDOM.scrollLeft = handoff.scrollLeft;
      }
      if (typeof onApplied === "function") onApplied(true);
    } catch (_e) {
      if (typeof onApplied === "function") onApplied(false);
    }
  };

  timer = setTimeout(tryApply, 40);
  return () => {
    cancelled = true;
    if (timer) clearTimeout(timer);
  };
}

export async function checkCocoderCloseSafety(containerEl, { safeMode = false, offline = false } = {}) {
  const st = inspectCocoderDomState(containerEl, { safeMode, offline });
  if (!st.dirty) return { ok: true };
  if (st.safeMode) {
    return {
      ok: false,
      blocked: true,
      reason: "unsaved_changes_safe_mode",
      userMessage: "保护模式已开启且文件有未保存改动，请先按 ⌘S / Ctrl+S 保存或收回主窗口后再关闭。",
    };
  }
  if (st.offline) {
    return {
      ok: false,
      blocked: true,
      reason: "unsaved_changes_offline",
      userMessage: "执行端当前离线且文件有未保存改动，已阻止关闭标签页以防丢失内容。",
    };
  }
  if (st.extChanged) {
    return {
      ok: false,
      blocked: true,
      reason: "external_conflict",
      userMessage: "文件存在未解决的外部修改冲突，请先处理冲突后再关闭。",
    };
  }
  // Online + non-safeMode: trigger manual save (Mod-s) and wait briefly for flush confirmation!
  if (st.view) {
    try {
      const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || "");
      st.view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "s",
          code: "KeyS",
          metaKey: isMac,
          ctrlKey: !isMac,
          bubbles: true,
          cancelable: true,
        }),
      );
    } catch (_e) {}
  }
  const deadline = Date.now() + 2200;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 120));
    const now = inspectCocoderDomState(containerEl, { safeMode, offline });
    if (!now.dirty) return { ok: true };
    if (now.saveStatus === "error" || now.extChanged) break;
  }
  return {
    ok: false,
    blocked: true,
    reason: "unsaved_save_failed",
    userMessage: "文件仍有未保存的改动（或保存失败），已阻止关闭标签页以保护内容。",
  };
}

/* ───────────────────────── FlowDoc Live Yjs / DOM Handoff ───────────────────────── */

export function extractCowriterDocHandoff(docId, conversationId, containerEl, { docKind = "", title = "" } = {}) {
  const cleanKind = String(docKind || "").trim().toLowerCase();
  if (cleanKind === "webpage") {
    return {
      ok: false,
      blocked: true,
      reason: "cowriter_webpage_iframe_not_supported",
      userMessage: "内嵌网页类型 FlowDoc 文档暂不支持无损跨窗迁移（无法保留 iframe 实时状态），已阻止拖出。",
    };
  }
  if (containerEl?.querySelector?.('[aria-modal="true"]:not([aria-hidden="true"])')) {
    return {
      ok: false,
      blocked: true,
      reason: "cowriter_active_modal_blocked",
      userMessage: "当前 FlowDoc 文档有未关闭的编辑弹窗，请先确认或关闭后再跨窗迁移。",
    };
  }
  const yjsExport = exportDocSessionUpdate(docId, conversationId);
  const scroller = containerEl?.querySelector?.(".cowriter-rich-editor-wrap, .paper-editor-scroll, .flowbase-scroll");
  const scrollTop = scroller ? Math.round(scroller.scrollTop || 0) : 0;
  return {
    ok: true,
    handoff: {
      kind: "cowriter",
      docId: String(docId || ""),
      docKind: cleanKind,
      title: String(title || ""),
      scrollTop,
      ...(yjsExport?.updateBase64 ? { yjsUpdateBase64: yjsExport.updateBase64 } : {}),
      pendingQueueCount: Number(yjsExport?.pendingQueueCount || 0),
    },
  };
}

export function applyCowriterDocHandoffBeforeMount(docId, conversationId, handoff) {
  if (!handoff || typeof handoff !== "object" || !handoff.yjsUpdateBase64) return false;
  return seedDocSessionUpdate(docId, conversationId, handoff.yjsUpdateBase64);
}

export async function checkCowriterCloseSafety(docId, conversationId, containerEl) {
  if (containerEl?.querySelector?.('[aria-modal="true"]:not([aria-hidden="true"])')) {
    return {
      ok: false,
      blocked: true,
      reason: "cowriter_active_modal_blocked",
      userMessage: "文档有未关闭的弹窗，请先确认或取消后再关闭标签页。",
    };
  }
  const st = inspectDocSessionSyncState(docId, conversationId);
  if (!st.hasSession) return { ok: true };
  if (st.pendingQueueCount > 0) {
    // Allow brief window for reconnect/flush if WS just reconnected
    const deadline = Date.now() + 900;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      const cur = inspectDocSessionSyncState(docId, conversationId);
      if (cur.pendingQueueCount === 0) break;
    }
    const finalSt = inspectDocSessionSyncState(docId, conversationId);
    if (finalSt.pendingQueueCount > 0) {
      return {
        ok: false,
        blocked: true,
        reason: "unsynced_doc_changes",
        userMessage: "文档有尚未同步到服务器的本地改动，已阻止关闭标签页以防丢失内容。",
      };
    }
  }
  try {
    if (typeof st.flushSnapshot === "function") {
      await Promise.race([st.flushSnapshot(), new Promise((r) => setTimeout(r, 800))]);
    }
  } catch (_e) {}
  return { ok: true };
}

/* ───────────────────────── FlowTask Live Editing Guard ───────────────────────── */

export function inspectFlowtaskEditingState(containerEl) {
  if (!containerEl || typeof containerEl.querySelector !== "function") {
    return { editing: false, hasModal: false };
  }
  const activeModal = Boolean(containerEl.querySelector('[aria-modal="true"]:not([aria-hidden="true"])'));
  const activeEl = typeof document !== "undefined" ? document.activeElement : null;
  const focusedEditableInside = Boolean(
    activeEl &&
    containerEl.contains(activeEl) &&
    (activeEl.tagName === "INPUT" ||
      activeEl.tagName === "TEXTAREA" ||
      activeEl.isContentEditable) &&
    activeEl.getAttribute("type") !== "search",
  );
  const inlineEditingDom = Boolean(
    containerEl.querySelector(".editable-text-input, .editable-text textarea, .ft-node-title-input, [data-flowtask-editing='true']"),
  );
  return {
    editing: activeModal || focusedEditableInside || inlineEditingDom,
    hasModal: activeModal,
    focusedEditableInside,
  };
}

export function extractFlowtaskHandoff(containerEl, { projectId = "", title = "" } = {}) {
  const st = inspectFlowtaskEditingState(containerEl);
  if (st.editing) {
    return {
      ok: false,
      blocked: true,
      reason: "coplanner_editing_in_progress",
      userMessage: "当前 FlowTask 项目有正在编辑的任务内容或未关闭的弹窗，请先确认或取消后再跨窗迁移。",
    };
  }
  return {
    ok: true,
    handoff: {
      kind: "coplanner",
      projectId: String(projectId || ""),
      title: String(title || ""),
    },
  };
}
