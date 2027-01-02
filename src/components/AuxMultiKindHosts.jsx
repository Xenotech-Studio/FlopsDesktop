import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  Copy,
  ExternalLink,
  FileText,
  FolderKanban,
  Globe,
  Mic,
  Quote,
  RefreshCw,
  Settings,
  Table2,
} from "lucide-react";
import { EditorView } from "@codemirror/view";
import { CocoderFileIcon } from "../cocoder-ui-core/lib/cocoderFileIcon.jsx";
import CocoderFileView from "../cocoder-ui-core/components/CocoderFileView.jsx";
import "../cocoder-ui-core/components/cocoder-desktop.css";
import { cocoderListDevices, parseRootId, pathBasename } from "../cocoder-ui-core/lib/cocoderFs.js";
import { useCocoderDeviceList } from "../cocoder-ui-core/lib/useCocoderDeviceList.js";
import { setFlowdocRemoteBase } from "../apis/file_to_url.js";
import { __resetDocSessionPool } from "../flowdoc/cowriterDocSession.js";
import CowriterDocPane from "./CowriterDocPane.jsx";
import { FlowDocItemMetaProvider } from "../flops-chat-ui";
import { DocTreeManager } from "../tree/DocTreeManager.js";
import { readCowriterDocItemSnapshot } from "../flowdoc/cowriterDocItemSnapshot.js";
import { readCowriterChromeTextPreset } from "../utils/cowriterEditorChromePreset.js";
import { ProjectGraphPanel } from "./ProjectGraphPanel.jsx";
import ProjectWorkspaceBody from "./ProjectWorkspace.jsx";
import {
  fetchUserProjects,
  requestUserInfo,
  setFlowtaskSession,
  setFlowtaskTimeZone,
  taskApi,
} from "../flowtaskCoreInit.js";
import { EditProjectModal } from "../flowtask-core";
import { acquireEscClaim } from "../lib/escClaimRegistry.js";
import {
  applyCocoderDomHandoff,
  applyCowriterDocHandoffBeforeMount,
  buildCocoderDeviceStatusSnapshot,
  checkCocoderCloseSafety,
  checkCowriterCloseSafety,
  consumeDocSessionUndoResetNotice,
  clearAuxTransportPubkeyCache,
  clearCocoderCleanBaselines,
  clearFlowBaseUnconfirmedFailures,
  clearFlowtaskUnconfirmedFailures,
  clearMainReclaimHandoffs,
  createAuxKConvWireGetter,
  createCocoderCommitLockController,
  createDomMutationCommitLockController,
  createFlowBaseCommitLockController,
  createFlowtaskCommitLockController,
  evaluateFlowtaskWriteBlocker,
  extractCocoderDomHandoff,
  extractCowriterDocHandoff,
  extractFlowtaskHandoff,
  findCocoderViewScopeForFile,
  flowBaseApiFetch,
  formatFlowdocBlockerMessage,
  formatFlowtaskBlockerMessage,
  getFlowBaseFailureSeq,
  getFlowtaskFailureSeq,
  inspectCowriterBlockingState,
  inspectCocoderDomState,
  inspectFlowBaseWriteState,
  inspectFlowtaskEditingState,
  inspectFlowtaskWriteState,
  pickLatestCocoderDeviceStatus,
  recordCocoderCleanBaseline,
  resolveCocoderDeviceOffline,
  subscribeFlowBaseWriteState,
  subscribeFlowtaskWriteState,
  __resetFlowBaseWriteCoordinatorForTests,
  __resetFlowtaskWriteCoordinatorForTests,
} from "../lib/auxWorkspaceHandoff.js";

const FLOWTASK_WEB_ORIGIN = "https://task.xenotech.studio";
const STANDALONE_FLOWTASK_CONV_ID = "__flowtask__";
const STANDALONE_PROJECT_SUBTABS = [
  { key: "chat", label: "Chats" },
  { key: "graph", label: "Tasks" },
  { key: "info", label: "Info" },
];

/* ────────────── Confirmed-Refresh TOCTOU & DOM Freeze Helpers (P1a / P1b) ────────────── */

const REFRESH_EDITABLE_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[data-aux-flowbase-inline-edit="true"]',
  '[data-aux-flowbase-dirty="true"]',
  '[data-aux-flowbase-saving="true"]',
  '[data-editable-title-dirty="true"]',
  '[data-editable-title-editing="true"]',
  '[data-editable-title-saving="true"]',
  '[data-aux-ime-composing="true"]',
  "[data-aux-modal-kind]",
  ".ftc-modal",
  ".modal-overlay",
].join(",");

const REFRESH_BLOCKED_EVENTS = [
  "beforeinput",
  "input",
  "keydown",
  "keyup",
  "keypress",
  "paste",
  "cut",
  "drop",
  "pointerdown",
  "mousedown",
  "click",
  "change",
  "submit",
  "compositionstart",
  "compositionupdate",
];

function computeUnconfirmedFailureKeysSig(list) {
  if (!Array.isArray(list) || list.length === 0) return "";
  return list
    .map((f) => `${f.bucket || ""}|${f.targetKey || ""}|${f.seq || 0}|${f.error || ""}`)
    .sort()
    .join("||");
}

function getRefreshContentTargets(rootEl) {
  if (!rootEl || typeof rootEl.children === "undefined") return [];
  const targets = [];
  for (const child of Array.from(rootEl.children)) {
    if (!child || child.nodeType !== 1) continue;
    if (child.hasAttribute?.("data-aux-unconfirmed-failure-banner")) continue;
    if (child.classList?.contains?.("aux-flowtask-body")) {
      for (const bodyChild of Array.from(child.children)) {
        if (!bodyChild || bodyChild.nodeType !== 1) continue;
        if (bodyChild.hasAttribute?.("data-aux-unconfirmed-failure-banner")) continue;
        targets.push(bodyChild);
      }
    } else {
      targets.push(child);
    }
  }
  return targets;
}

function captureContentDomEditDigest(rootEl) {
  const parts = [];
  const targets = getRefreshContentTargets(rootEl);
  for (const t of targets) {
    if (typeof t.matches === "function" && t.matches(REFRESH_EDITABLE_SELECTOR)) {
      parts.push(describeEditableDomNode(t));
    }
    if (typeof t.querySelectorAll === "function") {
      const nodes = t.querySelectorAll(REFRESH_EDITABLE_SELECTOR);
      for (const n of nodes) {
        if (n.closest?.("[data-aux-unconfirmed-failure-banner]")) continue;
        parts.push(describeEditableDomNode(n));
      }
    }
  }
  if (typeof document !== "undefined" && document.body) {
    const portals = document.body.querySelectorAll(
      '[data-aux-modal-kind], .ftc-modal, .modal-overlay, [data-aux-flowbase-dirty="true"]',
    );
    for (const p of portals) {
      if (rootEl && rootEl.contains(p)) continue;
      parts.push(`portal:${describeEditableDomNode(p)}`);
    }
  }
  return parts.join("\n");
}

function describeEditableDomNode(el) {
  const tag = String(el?.tagName || "").toLowerCase();
  const key =
    el?.getAttribute?.("data-aux-modal-kind") ||
    el?.getAttribute?.("name") ||
    el?.getAttribute?.("id") ||
    el?.getAttribute?.("class") ||
    "";
  let val = "";
  if (tag === "input") {
    const type = String(el.type || "").toLowerCase();
    val = type === "checkbox" || type === "radio" ? String(Boolean(el.checked)) : String(el.value ?? "");
  } else if (tag === "textarea" || tag === "select") {
    val = String(el.value ?? "");
  } else if (
    el?.isContentEditable ||
    el?.getAttribute?.("contenteditable") === "true" ||
    el?.getAttribute?.("contenteditable") === "" ||
    el?.getAttribute?.("data-aux-flowbase-inline-edit") === "true"
  ) {
    val = String(el.textContent ?? "");
  }
  const flags = [
    el?.getAttribute?.("data-aux-flowbase-dirty") || "",
    el?.getAttribute?.("data-aux-flowbase-saving") || "",
    el?.getAttribute?.("data-aux-flowbase-inline-edit") || "",
    el?.getAttribute?.("data-editable-title-dirty") || "",
    el?.getAttribute?.("data-editable-title-editing") || "",
    el?.getAttribute?.("data-aux-ime-composing") || "",
  ].join(",");
  return `${tag}#${key}[${flags}]=${val}`;
}

function isEditableRelatedMutation(m) {
  if (!m) return false;
  if (m.type === "characterData") {
    const parent = m.target?.parentElement;
    if (!parent) return false;
    if (parent.closest?.("[data-aux-unconfirmed-failure-banner]")) return false;
    return Boolean(parent.closest?.('[contenteditable="true"], [contenteditable=""], textarea, [data-aux-flowbase-inline-edit="true"]'));
  }
  if (m.type === "attributes") {
    const el = m.target;
    if (!el || el.nodeType !== 1 || el.closest?.("[data-aux-unconfirmed-failure-banner]")) return false;
    return typeof el.matches === "function" && el.matches(REFRESH_EDITABLE_SELECTOR);
  }
  if (m.type === "childList") {
    const checkNodes = (list) => {
      for (const n of Array.from(list || [])) {
        if (!n) continue;
        if (n.nodeType === 3) {
          const p = n.parentElement;
          if (p && !p.closest?.("[data-aux-unconfirmed-failure-banner]") && p.closest?.('[contenteditable="true"], [contenteditable=""], [data-aux-flowbase-inline-edit="true"]')) {
            return true;
          }
          continue;
        }
        if (n.nodeType !== 1) continue;
        if (n.hasAttribute?.("data-aux-unconfirmed-failure-banner")) continue;
        if (typeof n.matches === "function" && n.matches(REFRESH_EDITABLE_SELECTOR)) return true;
        if (typeof n.querySelector === "function" && n.querySelector(REFRESH_EDITABLE_SELECTOR)) return true;
      }
      return false;
    };
    return checkNodes(m.addedNodes) || checkNodes(m.removedNodes);
  }
  return false;
}

/**
 * Freezes interactive content subtrees (excluding the recovery banner) during an authoritative
 * confirmed server refresh GET, blocking user input and observing any programmatic/DOM edits
 * (including unfocused form/contenteditable/portal changes) until synchronous post-GET verification.
 */
function beginContentRefreshFreeze(rootEl) {
  const initialDigest = captureContentDomEditDigest(rootEl);
  const targets = getRefreshContentTargets(rootEl);
  let mutated = false;
  let released = false;
  const savedStyles = [];
  const blockHandler = (ev) => {
    mutated = true;
    try { ev.preventDefault(); } catch (_e) {}
    try { ev.stopImmediatePropagation(); } catch (_e) {}
  };
  for (const t of targets) {
    savedStyles.push({
      el: t,
      inert: t.inert,
      pointerEvents: t.style?.pointerEvents || "",
    });
    try { t.inert = true; } catch (_e) {}
    try { t.setAttribute("data-aux-refresh-frozen", "true"); } catch (_e) {}
    try { if (t.style) t.style.pointerEvents = "none"; } catch (_e) {}
    for (const evt of REFRESH_BLOCKED_EVENTS) {
      t.addEventListener(evt, blockHandler, true);
    }
  }
  const observers = [];
  const handleRecords = (recs) => {
    if (mutated) return;
    for (const r of recs || []) {
      if (isEditableRelatedMutation(r)) {
        mutated = true;
        break;
      }
    }
  };
  if (typeof MutationObserver !== "undefined") {
    for (const t of targets) {
      const mo = new MutationObserver(handleRecords);
      try {
        mo.observe(t, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: [
            "value",
            "checked",
            "contenteditable",
            "data-aux-flowbase-dirty",
            "data-aux-flowbase-saving",
            "data-aux-flowbase-inline-edit",
            "data-editable-title-dirty",
            "data-editable-title-editing",
            "data-editable-title-saving",
            "data-aux-ime-composing",
            "data-aux-modal-kind",
          ],
        });
        observers.push(mo);
      } catch (_e) {}
    }
    if (typeof document !== "undefined" && document.body) {
      const bodyMo = new MutationObserver(handleRecords);
      try {
        bodyMo.observe(document.body, { childList: true });
        observers.push(bodyMo);
      } catch (_e) {}
    }
  }
  return {
    hasDomMutatedSync() {
      for (const mo of observers) {
        try { handleRecords(mo.takeRecords()); } catch (_e) {}
      }
      if (mutated) return true;
      const nowDigest = captureContentDomEditDigest(rootEl);
      if (nowDigest !== initialDigest) {
        mutated = true;
        return true;
      }
      return false;
    },
    release() {
      if (released) return;
      released = true;
      for (const mo of observers) {
        try { mo.disconnect(); } catch (_e) {}
      }
      for (const s of savedStyles) {
        for (const evt of REFRESH_BLOCKED_EVENTS) {
          try { s.el.removeEventListener(evt, blockHandler, true); } catch (_e) {}
        }
        try { s.el.inert = Boolean(s.inert); } catch (_e) {}
        try { s.el.removeAttribute("data-aux-refresh-frozen"); } catch (_e) {}
        try { if (s.el.style) s.el.style.pointerEvents = s.pointerEvents; } catch (_e) {}
      }
    },
  };
}

/**
 * Wipe ALL renderer module-level singletons inside an auxiliary BrowserWindow on logout or
 * account switch (even when the aux BrowserWindow itself remains alive hosting a `__global__` tab).
 */
export function resetAuxMultiKindSingletons() {
  try { clearAuxTransportPubkeyCache(); } catch (_e) {}
  try { setFlowtaskSession(null); } catch (_e) {}
  try { setFlowdocRemoteBase(""); } catch (_e) {}
  try { __resetDocSessionPool(); } catch (_e) {}
  try { __resetFlowBaseWriteCoordinatorForTests(); } catch (_e) {}
  try { __resetFlowtaskWriteCoordinatorForTests(); } catch (_e) {}
  try { clearCocoderCleanBaselines(); } catch (_e) {}
  try { clearMainReclaimHandoffs(); } catch (_e) {}
}

/**
 * Renders the appropriate tab leading icon for non-CoBrowser items inside
 * auxiliary workspace windows (CoBrowser continues using CobrowserTabIcon).
 */
export function AuxNonBrowserTabIcon({ item }) {
  if (!item) return null;
  const kind = String(item.kind || "").toLowerCase();
  if (kind === "cocoder") {
    const fileName = item.meta?.name || pathBasename(item.meta?.path || item.itemId || "") || item.title || "";
    return (
      <span className="aux-tab-kind-icon aux-tab-kind-icon--cocoder" aria-hidden="true">
        <CocoderFileIcon name={fileName} size={14} className="cocoder-file-tab-icon" />
        {item.meta?.dirty ? <span className="aux-tab-dirty-dot" title="有未保存改动" /> : null}
      </span>
    );
  }
  if (kind === "cowriter") {
    const docKind = String(item.meta?.docKind || "").toLowerCase();
    const Icon =
      docKind === "paper"
        ? BookOpen
        : docKind === "flowbase"
          ? Table2
          : docKind === "transcription"
            ? Mic
            : docKind === "webpage"
              ? Globe
              : FileText;
    return (
      <span className="aux-tab-kind-icon aux-tab-kind-icon--cowriter" aria-hidden="true">
        <Icon size={14} strokeWidth={2} />
      </span>
    );
  }
  if (kind === "coplanner") {
    return (
      <span className="aux-tab-kind-icon aux-tab-kind-icon--coplanner" aria-hidden="true">
        <FolderKanban size={14} strokeWidth={2} />
      </span>
    );
  }
  return null;
}

function buildAuxCoreAdapter(aux) {
  return {
    openExternal: (url) => {
      if (aux && typeof aux.openExternal === "function") {
        return aux.openExternal(url);
      }
      return Promise.resolve({ ok: false });
    },
    getUserInfo: (uid) =>
      aux && typeof aux.getUserInfo === "function"
        ? aux.getUserInfo(uid)
        : Promise.resolve(null),
    getConversationKConv: (payload) =>
      aux && typeof aux.getConversationKConv === "function"
        ? aux.getConversationKConv(payload)
        : Promise.resolve(null),
    fileDownload: aux?.fileDownload || null,
  };
}

/* ───────────────────────── CoCoder Autonomous Device Poller ───────────────────────── */

/**
 * Autonomous account-global CoCoder device poller mounted inside an auxiliary window whenever
 * it hosts at least one CoCoder file. Uses the unmodified production `useCocoderDeviceList`
 * hook so executor online/offline/disappeared transitions keep updating even when the main
 * window has collapsed or switched away from `cocoder` mode.
 */
export function AuxCocoderDevicePoller({ session, active = true, onStatus }) {
  // Memoize an auth-only session slice so IPC updates to `session.cocoderDeviceStatus`
  // do NOT re-trigger `useCocoderDeviceList`'s effect in a feedback loop.
  const pollSession = useMemo(() => {
    const server_base_url = String(session?.server_base_url || "").trim();
    const access_token = String(session?.access_token || "").trim();
    if (!server_base_url || !access_token) return null;
    return { server_base_url, access_token };
  }, [session?.server_base_url, session?.access_token]);

  const isActive = Boolean(active && pollSession);
  const { devices, devicesLoaded, refresh } = useCocoderDeviceList({
    session: pollSession,
    active: isActive,
  });

  const localSnapshotRef = useRef(null);
  const lastSigRef = useRef("");
  const [reconcileNonce, setReconcileNonce] = useState(0);

  useEffect(() => {
    if (!devicesLoaded) return;
    const snapshot = buildCocoderDeviceStatusSnapshot({
      cocoderDevices: devices,
      devicesLoaded: true,
    });
    if (!snapshot.loaded) return;
    if (lastSigRef.current === snapshot.sig && localSnapshotRef.current) return;
    lastSigRef.current = snapshot.sig;
    localSnapshotRef.current = snapshot;
    onStatus?.(snapshot);
  }, [devices, devicesLoaded, onStatus]);

  // Immediately refresh when network reconnects or aux window regains focus (throttled).
  const lastFocusRefreshRef = useRef(0);
  useEffect(() => {
    if (!isActive || typeof window === "undefined") return undefined;
    const onOnline = () => {
      refresh();
      setReconcileNonce((n) => n + 1);
    };
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusRefreshRef.current < 1500) return;
      lastFocusRefreshRef.current = now;
      refresh();
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("focus", onFocus);
    };
  }, [isActive, refresh]);

  // Reconciliation guard: if main pushed a newer snapshot that disagrees with our local snapshot
  // (e.g. a sub-6s online->offline->online flap while main stopped polling so `useCocoderDeviceList`
  // retained the same `devices` array reference), verify directly against `/api/local_executor/devices`
  // with AbortController race protection so the aux window can never stay stuck on a stale snapshot.
  const remoteStatus = session?.cocoderDeviceStatus;
  useEffect(() => {
    if (!isActive || !pollSession) return undefined;
    const local = localSnapshotRef.current;
    if (!local || !local.loaded || !remoteStatus || remoteStatus.loaded !== true) return undefined;
    if (remoteStatus.sig === local.sig) return undefined;
    if (Number(remoteStatus.updatedAt || 0) <= Number(local.updatedAt || 0)) return undefined;
    let cancelled = false;
    let ac = null;
    const verifyOnce = () => {
      if (cancelled) return;
      try { ac?.abort(); } catch (_e) {}
      ac = typeof AbortController !== "undefined" ? new AbortController() : null;
      cocoderListDevices({ session: pollSession, signal: ac?.signal })
        .then((list) => {
          if (cancelled) return;
          const fresh = buildCocoderDeviceStatusSnapshot({
            cocoderDevices: list,
            devicesLoaded: true,
          });
          if (!fresh.loaded) return;
          lastSigRef.current = fresh.sig;
          localSnapshotRef.current = fresh;
          onStatus?.(fresh);
          if (fresh.sig !== local.sig) refresh();
        })
        .catch(() => {});
    };
    if (reconcileNonce > 0) verifyOnce();
    const timer = setInterval(verifyOnce, 6000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      try { ac?.abort(); } catch (_e) {}
    };
  }, [isActive, pollSession, remoteStatus?.sig, remoteStatus?.updatedAt, reconcileNonce, onStatus, refresh]);

  return null;
}

/* ───────────────────────── CoCoder File Host ───────────────────────── */

export function AuxCocoderItemHost({
  item,
  active,
  session,
  auxDeviceStatus = null,
  aux,
  registerHandlers,
  onNotify,
}) {
  const containerRef = useRef(null);
  const [safeMode, setSafeMode] = useState(() => Boolean(item?.meta?.safeMode));
  const safeModeRef = useRef(safeMode);
  safeModeRef.current = safeMode;
  const [handoffState, setHandoffState] = useState(null);
  const handoffStateRef = useRef(null);
  handoffStateRef.current = handoffState;
  // Protects unsaved handoff even in the pre-consume window BEFORE `aux.consumeItemHandoff` resolves.
  const pendingConsumeDirtyRef = useRef(Boolean(item?.meta?.dirty));
  const [handoffRetryNonce, setHandoffRetryNonce] = useState(0);
  // Protects unsaved cross-window draft if remote file changed concurrently or load failed/timed out.
  // Never silently overwritten or silently dropped!
  const [draftRecovery, setDraftRecovery] = useState(null);
  const draftRecoveryRef = useRef(draftRecovery);
  draftRecoveryRef.current = draftRecovery;
  const handoffConsumedRef = useRef(false);
  const commitLockRef = useRef(null);
  if (!commitLockRef.current) {
    commitLockRef.current = createCocoderCommitLockController();
  }
  useEffect(() => () => {
    try { commitLockRef.current?.destroy?.(); } catch (_e) {}
  }, []);

  const file = useMemo(() => {
    const parsed = parseRootId(item?.itemId || "");
    const deviceId = String(item?.meta?.deviceId || parsed.deviceId || "").trim();
    const filePath = String(item?.meta?.path || item?.meta?.filePath || parsed.path || "").trim();
    if (!deviceId || !filePath) return null;
    return { key: `${deviceId}:${filePath}`, deviceId, path: filePath };
  }, [item?.itemId, item?.meta?.deviceId, item?.meta?.path, item?.meta?.filePath]);

  const deviceName = String(item?.meta?.deviceName || "");

  // Account-global authoritative executor offline state: pick the newer loaded snapshot
  // between this aux window's live `AuxCocoderDevicePoller` (`useCocoderDeviceList`) and
  // main-window IPC `session.cocoderDeviceStatus`.
  // - Unknown (not yet loaded) -> false (never falsely lock)
  // - Loaded & online -> false (unlocked)
  // - Loaded & offline OR disappeared/unbound from server list -> true (locked)
  const effectiveDeviceStatus = useMemo(
    () => pickLatestCocoderDeviceStatus(auxDeviceStatus, session?.cocoderDeviceStatus),
    [auxDeviceStatus, session?.cocoderDeviceStatus],
  );
  const isOffline = useMemo(
    () => resolveCocoderDeviceOffline(file?.deviceId, effectiveDeviceStatus),
    [file?.deviceId, effectiveDeviceStatus],
  );
  const isOfflineRef = useRef(isOffline);
  isOfflineRef.current = isOffline;

  // Consume one-shot snapshot handoff on initial mount (unsaved buffer, cursor, scroll, safeMode).
  useEffect(() => {
    if (!aux || !item?.itemKey || handoffConsumedRef.current) return undefined;
    handoffConsumedRef.current = true;
    let alive = true;
    void Promise.resolve()
      .then(() => aux.consumeItemHandoff?.(item.itemKey))
      .then((res) => {
        if (!alive) return;
        pendingConsumeDirtyRef.current = false;
        if (!res?.ok || !res.handoff) return;
        if (typeof res.handoff.safeMode === "boolean") {
          setSafeMode(res.handoff.safeMode);
          safeModeRef.current = res.handoff.safeMode;
        }
        handoffStateRef.current = res.handoff;
        setHandoffState(res.handoff);
      })
      .catch(() => {
        if (alive) pendingConsumeDirtyRef.current = false;
      });
    return () => {
      alive = false;
    };
  }, [aux, item?.itemKey]);

  // Apply transferred CodeMirror unsaved buffer / cursor / scroll once CocoderFileView initializes.
  useEffect(() => {
    if (!handoffState || !containerRef.current) return undefined;
    return applyCocoderDomHandoff(containerRef.current, handoffState, {
      maxWaitMs: 12000,
      onApplied: () => {
        handoffStateRef.current = null;
        setHandoffState(null);
        draftRecoveryRef.current = null;
        setDraftRecovery(null);
      },
      onConflict: ({ reason, remoteText, draftText, handoff }) => {
        // Force safeMode so user must explicitly review & save — never auto-overwrite concurrent remote edits!
        setSafeMode(true);
        safeModeRef.current = true;
        handoffStateRef.current = null;
        setHandoffState(null);
        const rec = {
          type: "conflict",
          reason,
          remoteText,
          draftText,
          handoff,
        };
        draftRecoveryRef.current = rec;
        setDraftRecovery(rec);
        onNotify?.("检测到远端文件并发修改，已保留您的跨窗草稿并开启保护模式，未覆盖远端内容。");
      },
      onTimeoutOrError: ({ reason, handoff }) => {
        setSafeMode(true);
        safeModeRef.current = true;
        handoffStateRef.current = null;
        setHandoffState(null);
        const rec = {
          type: "load_failed",
          reason,
          draftText: typeof handoff?.content === "string" ? handoff.content : "",
          handoff,
        };
        draftRecoveryRef.current = rec;
        setDraftRecovery(rec);
        onNotify?.("文件加载失败或超时，跨窗未保存草稿已保留在内存中，未丢弃。");
      },
    });
  }, [handoffState, handoffRetryNonce, onNotify]);

  const pushLiveState = useCallback(() => {
    if (!aux?.reportItemLiveState || !item?.itemKey || !containerRef.current) return;
    if (draftRecoveryRef.current) {
      void aux.reportItemLiveState(item.itemKey, {
        dirty: true,
        extChanged: draftRecoveryRef.current.type === "conflict",
        offline: isOfflineRef.current,
        offlineDirty: isOfflineRef.current,
        blockedReason: "unapplied_draft_conflict",
        blockedMessage: "该文件存在未处理的跨窗草稿或并发冲突，请先处理。",
        handoffSnapshot: draftRecoveryRef.current.handoff || null,
      }).catch(() => {});
      return;
    }
    if (pendingConsumeDirtyRef.current || (handoffStateRef.current && handoffStateRef.current.dirty)) {
      void aux.reportItemLiveState(item.itemKey, {
        dirty: true,
        offline: isOfflineRef.current,
        offlineDirty: isOfflineRef.current,
        blockedReason: "pending_dirty_handoff",
        blockedMessage: "文件仍在加载跨窗未保存草稿，已阻止关闭以防丢失内容。",
        ...(handoffStateRef.current ? { handoffSnapshot: handoffStateRef.current } : {}),
      }).catch(() => {});
      return;
    }
    const extracted = extractCocoderDomHandoff(containerRef.current, {
      safeMode: safeModeRef.current,
      offline: isOfflineRef.current,
      file,
      deviceName,
    });
    if (extracted.ok) {
      void aux.reportItemLiveState(item.itemKey, {
        dirty: Boolean(extracted.dirty),
        extChanged: Boolean(extracted.extChanged),
        offline: isOfflineRef.current,
        offlineDirty: Boolean(extracted.offlineDirty),
        blockedReason: "",
        blockedMessage: "",
        handoffSnapshot: extracted.handoff,
      }).catch(() => {});
    } else {
      const dom = inspectCocoderDomState(containerRef.current, {
        safeMode: safeModeRef.current,
        offline: isOfflineRef.current,
        file,
        deviceName,
      });
      void aux.reportItemLiveState(item.itemKey, {
        dirty: Boolean(dom.dirty),
        extChanged: Boolean(dom.extChanged),
        offline: dom.offline,
        offlineDirty: dom.offlineDirty,
        blockedReason: extracted.reason || "blocked",
        blockedMessage: extracted.userMessage || "",
      }).catch(() => {});
    }
  }, [aux, item?.itemKey, file, deviceName]);

  // Sync live state whenever offline flag or draftRecovery changes immediately.
  useEffect(() => {
    pushLiveState();
  }, [isOffline, draftRecovery, pushLiveState]);

  const pushTimerRef = useRef(null);
  const scheduleLivePush = useCallback(() => {
    if (pushTimerRef.current) clearTimeout(pushTimerRef.current);
    pushTimerRef.current = setTimeout(() => {
      pushTimerRef.current = null;
      pushLiveState();
    }, 180);
  }, [pushLiveState]);

  useEffect(() => () => {
    if (pushTimerRef.current) clearTimeout(pushTimerRef.current);
  }, []);

  // Capture clean baseline digest BEFORE user edits mutate CodeMirror, and keep live status fresh.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const captureCleanBaseline = () => {
      if (!file?.key) return;
      const dom = inspectCocoderDomState(el, {
        safeMode: safeModeRef.current,
        offline: isOfflineRef.current,
        file,
        deviceName,
      });
      if (!dom.dirty && dom.view) {
        try {
          recordCocoderCleanBaseline(file.key, dom.view.state.doc.toString());
        } catch (_e) {}
      }
    };
    const onInputOrKey = () => scheduleLivePush();
    el.addEventListener("beforeinput", captureCleanBaseline, true);
    el.addEventListener("keydown", captureCleanBaseline, true);
    el.addEventListener("input", onInputOrKey, true);
    el.addEventListener("keyup", onInputOrKey, true);
    const mo = typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
          captureCleanBaseline();
          scheduleLivePush();
        })
      : null;
    mo?.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
    return () => {
      el.removeEventListener("beforeinput", captureCleanBaseline, true);
      el.removeEventListener("keydown", captureCleanBaseline, true);
      el.removeEventListener("input", onInputOrKey, true);
      el.removeEventListener("keyup", onInputOrKey, true);
      mo?.disconnect();
    };
  }, [scheduleLivePush, file, deviceName]);

  // Register real-time beforeClose and exportHandoff handlers for this itemKey.
  useEffect(() => {
    if (!registerHandlers || !item?.itemKey) return undefined;
    const runExportSync = () => {
      if (draftRecoveryRef.current) {
        return {
          ok: false,
          blocked: true,
          reason: "unapplied_draft_conflict",
          userMessage: "该文件存在未处理的跨窗草稿或并发冲突，请先处理后再迁移或关闭窗口。",
        };
      }
      if (pendingConsumeDirtyRef.current || Boolean(handoffStateRef.current?.dirty)) {
        return {
          ok: false,
          blocked: true,
          reason: "pending_dirty_handoff",
          userMessage: "该文件仍在加载跨窗未保存草稿，请等待加载完成或处理异常后再迁移/关闭窗口。",
        };
      }
      if (!containerRef.current) return { ok: true, handoff: null };
      return extractCocoderDomHandoff(containerRef.current, {
        safeMode: safeModeRef.current,
        offline: isOfflineRef.current,
        file,
        deviceName,
      });
    };
    return registerHandlers(item.itemKey, {
      beforeClose: async () => {
        if (draftRecoveryRef.current) {
          return {
            ok: false,
            blocked: true,
            reason: "unapplied_draft_conflict",
            userMessage: "该文件存在未处理的跨窗草稿或并发冲突，请先在横幅中处理后再关闭。",
          };
        }
        if (pendingConsumeDirtyRef.current || Boolean(handoffStateRef.current?.dirty)) {
          return {
            ok: false,
            blocked: true,
            reason: "pending_dirty_handoff",
            userMessage: "该文件仍有尚未落地到编辑器的跨窗未保存草稿，已阻止关闭以防丢失内容。",
          };
        }
        if (!containerRef.current) return { ok: true };
        return checkCocoderCloseSafety(containerRef.current, {
          safeMode: safeModeRef.current,
          offline: isOfflineRef.current,
          file,
          deviceName,
          hasUnappliedDraft: Boolean(draftRecoveryRef.current),
          hasPendingDirtyHandoff: Boolean(pendingConsumeDirtyRef.current || handoffStateRef.current?.dirty),
        });
      },
      exportHandoffSync: runExportSync,
      exportHandoff: async () => runExportSync(),
      setReclaimCommitLock: (locked, opts = {}) => {
        const ctrl = commitLockRef.current;
        if (!ctrl) return;
        if (locked) {
          ctrl.lock(containerRef.current, { file, deviceName, terminal: Boolean(opts?.terminal) });
        } else {
          ctrl.unlock();
        }
      },
      markReclaimCommitTerminal: () => {
        commitLockRef.current?.markTerminal?.();
      },
      wasMutatedWhileLocked: () => Boolean(commitLockRef.current?.wasMutatedWhileLocked?.()),
    });
  }, [registerHandlers, item?.itemKey, file, deviceName]);

  const handleApplyDraftExplicitly = useCallback(() => {
    const rec = draftRecoveryRef.current;
    if (!rec || !containerRef.current) return;
    const scope = findCocoderViewScopeForFile(containerRef.current, file, { deviceName });
    const editorEl = scope?.querySelector?.(".cm-editor");
    const view = editorEl ? EditorView.findFromDOM(editorEl) : null;
    if (!view) {
      onNotify?.("编辑器尚未加载完成，无法写入草稿，请先重试加载。");
      return;
    }
    setSafeMode(true);
    safeModeRef.current = true;
    const curLen = view.state.doc.length;
    view.dispatch({ changes: { from: 0, to: curLen, insert: rec.draftText } });
    setDraftRecovery(null);
    scheduleLivePush();
    onNotify?.("已将草稿载入编辑器（保护模式已开启，确认无误后按 ⌘S / Ctrl+S 保存）。");
  }, [file, deviceName, onNotify, scheduleLivePush]);

  const handleCopyDraft = useCallback(() => {
    const text = draftRecoveryRef.current?.draftText || "";
    if (!text) return;
    try {
      void navigator.clipboard?.writeText?.(text);
      onNotify?.("已复制未保存草稿到剪贴板");
    } catch (_e) {}
  }, [onNotify]);

  const handleRetryApplyDraft = useCallback(() => {
    const rec = draftRecoveryRef.current;
    if (!rec?.handoff) return;
    handoffStateRef.current = rec.handoff;
    draftRecoveryRef.current = null;
    setDraftRecovery(null);
    setHandoffState(rec.handoff);
    setHandoffRetryNonce((n) => n + 1);
  }, []);

  const handleInsertSelectionRef = useCallback(
    (payload) => {
      if (!aux?.deliverWorkspaceRef || !item?.itemKey || !payload) return;
      void aux
        .deliverWorkspaceRef({
          itemKey: item.itemKey,
          conversationId: item.ownerConversationId,
          refDescriptor: {
            kind: "local_file_lines",
            deviceId: payload.deviceId || file?.deviceId || "",
            path: payload.path || file?.path || "",
            name: payload.name || pathBasename(file?.path || ""),
            lineStart: payload.lineStart,
            lineEnd: payload.lineEnd,
            text: payload.text,
          },
        })
        .then((res) => {
          if (res?.ok) onNotify?.("已引用选中代码到对话输入框");
        })
        .catch(() => {});
    },
    [aux, item?.itemKey, item?.ownerConversationId, file, onNotify],
  );

  if (!session || !file) {
    return (
      <div className="aux-kind-slot aux-kind-slot--placeholder" hidden={!active}>
        <div className="aux-empty-card">
          <div className="aux-empty-title">正在连接 CoCoder 会话…</div>
          <p className="aux-empty-desc">等待主窗口会话鉴权同步完成后加载代码文件。</p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="aux-kind-slot aux-kind-slot--cocoder"
      data-aux-kind="cocoder"
      data-aux-item-key={item.itemKey}
      style={{ display: active ? "flex" : "none" }}
    >
      {draftRecovery ? (
        <div className="aux-draft-recovery-banner" role="alert">
          <div className="aux-draft-recovery-banner__msg">
            <AlertTriangle size={14} strokeWidth={2} aria-hidden />
            <span>
              {draftRecovery.type === "conflict"
                ? "远端文件已发生并发修改（或基线未知），已保护您的跨窗未保存草稿，未自动覆盖远端。"
                : "文件加载失败或超时，跨窗未保存草稿仍在内存保护中，未丢弃。"}
            </span>
          </div>
          <div className="aux-draft-recovery-banner__actions">
            {draftRecovery.type === "conflict" ? (
              <button type="button" className="aux-draft-recovery-banner__btn aux-draft-recovery-banner__btn--primary" onClick={handleApplyDraftExplicitly}>
                载入草稿（保护模式）
              </button>
            ) : (
              <button type="button" className="aux-draft-recovery-banner__btn aux-draft-recovery-banner__btn--primary" onClick={handleRetryApplyDraft}>
                <RefreshCw size={12} aria-hidden /> 重试应用草稿
              </button>
            )}
            <button type="button" className="aux-draft-recovery-banner__btn" onClick={handleCopyDraft}>
              <Copy size={12} aria-hidden /> 复制草稿
            </button>
            <button
              type="button"
              className="aux-draft-recovery-banner__btn aux-draft-recovery-banner__btn--danger"
              onClick={() => {
                setDraftRecovery(null);
                scheduleLivePush();
              }}
            >
              丢弃草稿保留远端
            </button>
          </div>
        </div>
      ) : null}
      <CocoderFileView
        key={handoffRetryNonce}
        session={session}
        file={file}
        deviceName={deviceName}
        workspaceRoot={String(item.meta?.workspaceRoot || "")}
        safeMode={safeMode}
        onToggleSafeMode={() => {
          setSafeMode((prev) => {
            const next = !prev;
            safeModeRef.current = next;
            scheduleLivePush();
            return next;
          });
        }}
        onUserEdit={scheduleLivePush}
        onInsertSelectionRef={handleInsertSelectionRef}
        active={active}
        hidden={!active}
        offline={isOffline}
      />
    </div>
  );
}

/* ───────────────────────── FlowDoc Host ───────────────────────── */

export function AuxFlowDocItemHost({
  item,
  active,
  session,
  aux,
  registerHandlers,
  onNotify,
}) {
  const containerRef = useRef(null);
  const [handoffReady, setHandoffReady] = useState(false);
  const pendingScrollRef = useRef(null);
  const [chromeTextPreset, setChromeTextPreset] = useState(() => readCowriterChromeTextPreset());
  const docDomCommitLockRef = useRef(null);
  if (!docDomCommitLockRef.current) {
    docDomCommitLockRef.current = createDomMutationCommitLockController();
  }
  const flowBaseCommitLockRef = useRef(null);
  if (!flowBaseCommitLockRef.current) {
    flowBaseCommitLockRef.current = createFlowBaseCommitLockController({ docId: String(item?.itemId || "").trim() });
  }
  useEffect(() => () => {
    try { docDomCommitLockRef.current?.destroy?.(); } catch (_e) {}
    try { flowBaseCommitLockRef.current?.destroy?.(); } catch (_e) {}
  }, []);
  const docId = String(item?.itemId || "").trim();
  const convId = String(item?.ownerConversationId || "").trim();
  const isFlowBaseDoc = String(item?.meta?.docKind || "").trim().toLowerCase() === "flowbase";
  const [fbRefreshNonce, setFbRefreshNonce] = useState(0);
  const [fbConfirmAction, setFbConfirmAction] = useState(null);
  const [fbRefreshing, setFbRefreshing] = useState(false);
  const fbRefreshInFlightRef = useRef(false);
  const fbRefreshFreezeRef = useRef(null);
  const fbMountedRef = useRef(true);
  useEffect(() => {
    fbMountedRef.current = true;
    return () => {
      fbMountedRef.current = false;
      try { fbRefreshFreezeRef.current?.release?.(); } catch (_e) {}
      fbRefreshFreezeRef.current = null;
    };
  }, []);
  const readFbFailureSnapshot = useCallback(() => {
    const st = inspectFlowBaseWriteState({ docId });
    const visibleFailures = isFlowBaseDoc || st.hasRegisteredHost
      ? (st.unconfirmedFailures || [])
      : (st.unconfirmedFailures || []).filter((f) => !f.isGlobal);
    const failedOps = visibleFailures
      .slice(0, 3)
      .map((f) => `${f.isGlobal ? "[全局]" : ""}${f.op || f.targetKey}`)
      .join("、");
    const globalCount = visibleFailures.filter((f) => f.isGlobal).length;
    return {
      count: visibleFailures.length,
      globalCount,
      error: visibleFailures.length > 0 ? st.lastFailureMessage : "",
      failedOps,
    };
  }, [docId, isFlowBaseDoc]);
  const [fbFailureInfo, setFbFailureInfo] = useState(() => readFbFailureSnapshot());
  useEffect(() => {
    const update = () => {
      const next = readFbFailureSnapshot();
      setFbFailureInfo((prev) =>
        prev.count === next.count &&
        prev.globalCount === next.globalCount &&
        prev.error === next.error &&
        prev.failedOps === next.failedOps
          ? prev
          : next,
      );
      if (next.count === 0) setFbConfirmAction(null);
    };
    update();
    return subscribeFlowBaseWriteState(update);
  }, [readFbFailureSnapshot]);

  const buildFbRefreshSnapshot = useCallback(() => {
    const live = inspectFlowBaseWriteState({ docId });
    const items = [];
    if (live.unconfirmedFailureCount > 0) {
      const ops = (live.unconfirmedFailures || [])
        .slice(0, 3)
        .map((f) => `${f.isGlobal ? "[全局未归属]" : ""}${f.op || f.targetKey}`)
        .join("、");
      items.push(`${live.unconfirmedFailureCount} 项未确认远端写入${ops ? `（${ops}）` : ""}`);
    }
    if (live.dirtyLabels?.length > 0) {
      items.push(`当前未保存草稿/编辑（${live.dirtyLabels.join("、")}）`);
    }
    if (live.opaqueSurface === "app_view") {
      items.push("当前打开的自定义应用页面状态");
    } else if (live.opaqueSurface === "subdoc") {
      items.push("当前打开的内嵌子文档视图");
    }
    const domBlocker = inspectCowriterBlockingState(containerRef.current, {
      docId,
      conversationId: convId,
      docKind: item?.meta?.docKind || "",
      isActiveDoc: active,
    });
    if (domBlocker.blocked && domBlocker.blockerLabel && !items.some((x) => x.includes(domBlocker.blockerLabel))) {
      items.push(`未关闭的编辑态（${domBlocker.blockerLabel}）`);
    }
    const domDigest = captureContentDomEditDigest(containerRef.current);
    return {
      live,
      snapshotSeq: getFlowBaseFailureSeq(),
      activitySeq: live.activitySeq,
      failureKeysSig: computeUnconfirmedFailureKeysSig(live.unconfirmedFailures),
      dirtySig: `${live.dirtyCount}|${(live.dirtyLabels || []).slice().sort().join(",")}|${live.opaqueSurface || ""}`,
      domBlockerSig: `${domBlocker.blocked ? 1 : 0}|${domBlocker.blockerKind || ""}|${domBlocker.blockerLabel || ""}`,
      domDigest,
      summary: items.length ? items.join("；") : "本地未确认修改",
    };
  }, [docId, convId, item?.meta?.docKind, active]);

  const handleArmFbRefresh = useCallback(() => {
    const snap = buildFbRefreshSnapshot();
    if (snap.live.inFlightCount > 0) {
      onNotify?.("多维表仍有在途远端写入正在提交中，请等待在途请求完成后再以服务端为准刷新。");
      return;
    }
    setFbConfirmAction({
      mode: "refresh",
      snapshotSeq: snap.snapshotSeq,
      activitySeq: snap.activitySeq,
      failureKeysSig: snap.failureKeysSig,
      dirtySig: snap.dirtySig,
      domBlockerSig: snap.domBlockerSig,
      domDigest: snap.domDigest,
      summary: snap.summary,
    });
  }, [buildFbRefreshSnapshot, onNotify]);

  const handleConfirmFbRefresh = useCallback(async () => {
    const action = fbConfirmAction;
    if (!action || action.mode !== "refresh" || fbRefreshing || fbRefreshInFlightRef.current) return;
    const before = buildFbRefreshSnapshot();
    if (before.live.inFlightCount > 0) {
      onNotify?.("检测到新的在途写入正在提交中，已中止覆盖刷新以防丢数据，请等待在途请求完成。");
      return;
    }
    // P1b: Verify nothing drifted between arm (Step 1) and confirm (Step 2)!
    const driftedBeforeGet =
      before.activitySeq !== action.activitySeq ||
      before.failureKeysSig !== action.failureKeysSig ||
      before.dirtySig !== action.dirtySig ||
      before.domBlockerSig !== action.domBlockerSig ||
      before.domDigest !== action.domDigest;
    if (driftedBeforeGet) {
      setFbConfirmAction({
        mode: "refresh",
        snapshotSeq: before.snapshotSeq,
        activitySeq: before.activitySeq,
        failureKeysSig: before.failureKeysSig,
        dirtySig: before.dirtySig,
        domBlockerSig: before.domBlockerSig,
        domDigest: before.domDigest,
        summary: before.summary,
      });
      onNotify?.(
        `确认期间检测到新增本地编辑、草稿或写入状态变化（最新范围：${before.summary}），已中止直接覆盖，请核对后重新确认。`,
      );
      return;
    }
    const targetBaseId = String(before.live.baseId || "").trim();
    if (!targetBaseId) {
      setFbConfirmAction(null);
      onNotify?.("无法定位当前多维表远端 ID，无法核对服务端快照；如需解除阻断请使用「放弃未确认改动」。");
      return;
    }
    fbRefreshInFlightRef.current = true;
    setFbRefreshing(true);
    const freeze = beginContentRefreshFreeze(containerRef.current);
    fbRefreshFreezeRef.current = freeze;
    try {
      // Pure read verification (reconcileFailures: false): NEVER clear failures until synchronous post-GET TOCTOU verification passes!
      await flowBaseApiFetch(
        `/bases/${encodeURIComponent(targetBaseId)}`,
        { method: "GET" },
        {
          docId,
          baseId: targetBaseId,
          reconcileFailures: false,
        },
      );
      if (!fbMountedRef.current) return;
      // Atomic synchronous post-GET TOCTOU verification (zero await gap before clear & remount!)
      const domMutated = freeze.hasDomMutatedSync();
      const after = buildFbRefreshSnapshot();
      const driftedDuringGet =
        domMutated ||
        after.live.inFlightCount > 0 ||
        after.activitySeq !== before.activitySeq ||
        after.failureKeysSig !== before.failureKeysSig ||
        after.dirtySig !== before.dirtySig ||
        after.domBlockerSig !== before.domBlockerSig ||
        after.domDigest !== before.domDigest;
      if (driftedDuringGet) {
        // P1a / P1b: NEVER remount and NEVER clear ANY failures when concurrent edits/writes/drafts occurred during GET!
        setFbConfirmAction(
          after.live.unconfirmedFailureCount > 0
            ? {
                mode: "refresh",
                snapshotSeq: after.snapshotSeq,
                activitySeq: after.activitySeq,
                failureKeysSig: after.failureKeysSig,
                dirtySig: after.dirtySig,
                domBlockerSig: after.domBlockerSig,
                domDigest: after.domDigest,
                summary: after.summary,
              }
            : null,
        );
        onNotify?.(
          "刷新期间检测到新的本地编辑、草稿或并发写入，已中止覆盖刷新且未清除未确认失败记录，请核对最新状态后重新确认。",
        );
        return;
      }
      // Confirmed clean across arm -> confirm -> GET 200 -> apply: clear & remount atomically!
      clearFlowBaseUnconfirmedFailures({
        docId,
        baseId: targetBaseId,
        beforeSeq: action.snapshotSeq,
        includeGlobal: true,
      });
      const postClear = inspectFlowBaseWriteState({ docId });
      if (postClear.unconfirmedFailureCount > 0 || postClear.inFlightCount > 0) {
        const refreshed = buildFbRefreshSnapshot();
        setFbConfirmAction({
          mode: "refresh",
          snapshotSeq: refreshed.snapshotSeq,
          activitySeq: refreshed.activitySeq,
          failureKeysSig: refreshed.failureKeysSig,
          dirtySig: refreshed.dirtySig,
          domBlockerSig: refreshed.domBlockerSig,
          domDigest: refreshed.domDigest,
          summary: refreshed.summary,
        });
        onNotify?.("仍有未确认失败或在途写入，已中止覆盖刷新以保护本地状态。");
        return;
      }
      freeze.release();
      fbRefreshFreezeRef.current = null;
      setFbConfirmAction(null);
      setFbRefreshNonce((n) => n + 1);
      onNotify?.("已从服务器拉取最新多维表状态并清理确认前的失败记录。");
    } catch (err) {
      if (fbMountedRef.current) {
        const afterErr = buildFbRefreshSnapshot();
        if (
          afterErr.activitySeq !== before.activitySeq ||
          afterErr.failureKeysSig !== before.failureKeysSig ||
          afterErr.dirtySig !== before.dirtySig
        ) {
          setFbConfirmAction({
            mode: "refresh",
            snapshotSeq: afterErr.snapshotSeq,
            activitySeq: afterErr.activitySeq,
            failureKeysSig: afterErr.failureKeysSig,
            dirtySig: afterErr.dirtySig,
            domBlockerSig: afterErr.domBlockerSig,
            domDigest: afterErr.domDigest,
            summary: afterErr.summary,
          });
        }
        onNotify?.(
          `从服务器刷新失败（${err?.message || err}），已保留当前视图与未确认修改记录，未清空本地内容。`,
        );
      }
    } finally {
      try { freeze.release(); } catch (_e) {}
      if (fbRefreshFreezeRef.current === freeze) fbRefreshFreezeRef.current = null;
      fbRefreshInFlightRef.current = false;
      if (fbMountedRef.current) setFbRefreshing(false);
    }
  }, [fbConfirmAction, fbRefreshing, buildFbRefreshSnapshot, docId, onNotify]);

  const handleArmFbDiscard = useCallback(() => {
    const live = inspectFlowBaseWriteState({ docId });
    if (live.inFlightCount > 0) {
      onNotify?.("多维表仍有在途远端写入正在提交中，请等待在途请求完成后再放弃。");
      return;
    }
    const ops = (live.unconfirmedFailures || [])
      .slice(0, 3)
      .map((f) => `${f.isGlobal ? "[全局未归属]" : ""}${f.op || f.targetKey}`)
      .join("、");
    setFbConfirmAction({
      mode: "discard",
      snapshotSeq: getFlowBaseFailureSeq(),
      failureKeysSig: computeUnconfirmedFailureKeysSig(live.unconfirmedFailures),
      summary: `${live.unconfirmedFailureCount} 项未确认写入${ops ? `（${ops}）` : ""}`,
    });
  }, [docId, onNotify]);

  const handleConfirmFbDiscard = useCallback(() => {
    const action = fbConfirmAction;
    if (!action || action.mode !== "discard") return;
    const live = inspectFlowBaseWriteState({ docId });
    if (live.inFlightCount > 0) {
      onNotify?.("检测到在途写入正在提交中，已取消放弃操作，请等待完成后再试。");
      return;
    }
    const nowSig = computeUnconfirmedFailureKeysSig(live.unconfirmedFailures);
    if (nowSig !== action.failureKeysSig) {
      const ops = (live.unconfirmedFailures || [])
        .slice(0, 3)
        .map((f) => `${f.isGlobal ? "[全局未归属]" : ""}${f.op || f.targetKey}`)
        .join("、");
      setFbConfirmAction({
        mode: "discard",
        snapshotSeq: getFlowBaseFailureSeq(),
        failureKeysSig: nowSig,
        summary: `${live.unconfirmedFailureCount} 项未确认写入${ops ? `（${ops}）` : ""}`,
      });
      onNotify?.("确认期间检测到新的未确认失败记录，请核对最新列表后重新确认放弃。");
      return;
    }
    clearFlowBaseUnconfirmedFailures({
      docId,
      baseId: live.baseId,
      beforeSeq: action.snapshotSeq,
      includeGlobal: true,
    });
    setFbConfirmAction(null);
    const after = inspectFlowBaseWriteState({ docId });
    if (after.unconfirmedFailureCount > 0) {
      onNotify?.("已放弃确认前的失败记录，但确认期间新增的写入失败仍保留受保护。");
    } else {
      onNotify?.("已显式放弃未确认的本地失败记录（不会同步到服务器），现在可收回或关闭该标签页。");
    }
  }, [fbConfirmAction, docId, onNotify]);

  const serverBaseUrl = String(session?.server_base_url || "").trim().replace(/\/$/, "");
  // Crucial: set remote base synchronously + in effect so uploadFileToURL (images/attachments/PDF)
  // always targets the real Flops gateway instead of broken relative `/api/file_to_url`!
  if (serverBaseUrl) {
    setFlowdocRemoteBase(serverBaseUrl);
  }
  useEffect(() => {
    if (serverBaseUrl) setFlowdocRemoteBase(serverBaseUrl);
  }, [serverBaseUrl]);

  const token = String(session?.access_token || "").trim();
  const getAuthHeaders = useCallback(() => {
    const h = {};
    if (token) h.Authorization = `Bearer ${token}`;
    const dev = String(session?.device_id || "").trim();
    if (dev) h["X-Flops-Device-Id"] = dev;
    return h;
  }, [token, session?.device_id]);

  // Strict 1:1 match with main window's `getCurrentConversationKConvWire` crypto contract:
  // delegates to shared `createAuxKConvWireGetter` (`{ conversation_id }` + RSA-OAEP wrapping, null on failure).
  const getKConvWire = useMemo(() => {
    const fn = aux?.getConversationKConv || (typeof window !== "undefined" ? window.flopsCore?.getConversationKConv : null);
    return createAuxKConvWireGetter({
      conversationId: convId,
      serverBaseUrl,
      getConversationKConv: fn,
      getAuthHeaders,
    });
  }, [aux, convId, serverBaseUrl, getAuthHeaders]);

  const txBase = useMemo(
    () => (serverBaseUrl ? `${serverBaseUrl}/api/flowdoc/tx` : "/api/flowdoc/tx"),
    [serverBaseUrl],
  );
  const treeManager = useMemo(
    () =>
      new DocTreeManager({
        getAuthHeaders,
        baseUrl: txBase,
        getConversationId: () => convId,
        getKConvWire,
      }),
    [getAuthHeaders, txBase, convId, getKConvWire],
  );
  const auxCoreAdapter = useMemo(() => buildAuxCoreAdapter(aux), [aux]);

  const collabUser = useMemo(
    () =>
      session?.user_id
        ? { id: String(session.user_id), nickname: String(session.nickname || "") }
        : null,
    [session?.user_id, session?.nickname],
  );

  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  // Consume Yjs CRDT + outgoing queue handoff BEFORE mounting CowriterDocPane so frame 0 has edits
  // AND offline/unsent updates are queued into the new FastapiWSProvider to flush on connect!
  useEffect(() => {
    let alive = true;
    setHandoffReady(false);
    void Promise.resolve()
      .then(() => aux?.consumeItemHandoff?.(item?.itemKey))
      .then((res) => {
        if (!alive) return;
        if (res?.ok && res.handoff) {
          const seeded = applyCowriterDocHandoffBeforeMount(docId, convId, res.handoff);
          if (seeded) {
            const undoNotice = consumeDocSessionUndoResetNotice(docId, convId);
            if (undoNotice) onNotifyRef.current?.(undoNotice);
          }
          if (Number.isFinite(res.handoff.scrollTop) && res.handoff.scrollTop > 0) {
            pendingScrollRef.current = res.handoff.scrollTop;
          }
        }
        setHandoffReady(true);
      })
      .catch(() => {
        if (alive) setHandoffReady(true);
      });
    return () => {
      alive = false;
    };
  }, [aux, item?.itemKey, docId, convId]);

  // Restore scrollTop after mount if handed off.
  useEffect(() => {
    if (!handoffReady || pendingScrollRef.current == null || !containerRef.current) return undefined;
    const targetScroll = pendingScrollRef.current;
    pendingScrollRef.current = null;
    const t = setTimeout(() => {
      const scroller = containerRef.current?.querySelector?.(".cowriter-rich-editor-wrap, .paper-editor-scroll");
      if (scroller) scroller.scrollTop = targetScroll;
    }, 120);
    return () => clearTimeout(t);
  }, [handoffReady]);

  const fetchDocItemName = useCallback(
    async (id) => {
      try {
        const it = await treeManager.getItem(id);
        const name = it?.name != null ? String(it.name).trim() : "";
        if (id === docId && name && aux?.reportItemLiveState && item?.itemKey) {
          const docKind = it?.type === "document" ? "rich" : String(it?.type || "");
          void aux.reportItemLiveState(item.itemKey, {
            title: name,
            ...(docKind ? { docKind } : {}),
          }).catch(() => {});
        }
        return name || null;
      } catch (_e) {
        return null;
      }
    },
    [treeManager, docId, aux, item?.itemKey],
  );

  const peekDocItemName = useCallback((id) => {
    const n = readCowriterDocItemSnapshot(id)?.name;
    return n != null && String(n).trim() ? String(n).trim() : null;
  }, []);

  // Open / select a subdocument or linked doc card inside the same aux window (same conversation group).
  const handleOpenOrSelectSubdoc = useCallback(
    async (targetDocId, opts = {}) => {
      const nextId = String(targetDocId || "").trim();
      if (!nextId || !convId || !aux?.openSubdocInAux) return;
      if (nextId === docId) return;
      let resolvedTitle = String(opts?.title || "").trim();
      let resolvedKind = String(opts?.docKind || "").trim().toLowerCase();
      if (!resolvedTitle || !resolvedKind) {
        try {
          const meta = await treeManager.getItem(nextId);
          if (meta?.name && !resolvedTitle) resolvedTitle = String(meta.name).trim();
          if (meta?.type && !resolvedKind) {
            resolvedKind = meta.type === "document" ? "rich" : String(meta.type).trim().toLowerCase();
          }
        } catch (_e) {}
      }
      if (resolvedKind === "webpage") {
        onNotify?.("内嵌网页类型子文档暂不支持在辅助窗口打开，请在主窗口查看。");
        return;
      }
      const res = await aux.openSubdocInAux({
        docId: nextId,
        ownerConversationId: convId,
        title: resolvedTitle || nextId,
        docKind: resolvedKind,
      });
      if (res && !res.ok && res.userMessage) {
        onNotify?.(res.userMessage);
      }
    },
    [aux, convId, docId, treeManager, onNotify],
  );

  // Sync dirty & modal blocker indicator immediately on DOM/focus/portal mutations + periodic fallback.
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    if (!active || !handoffReady || !aux?.reportItemLiveState || !item?.itemKey) return undefined;
    let disposed = false;
    let rafId = 0;
    const syncHandoff = (isActiveNow = activeRef.current) => {
      if (disposed) return;
      const blocker = inspectCowriterBlockingState(containerRef.current, {
        docId,
        conversationId: convId,
        docKind: item.meta?.docKind || "",
        isActiveDoc: Boolean(isActiveNow),
      });
      if (blocker.blocked) {
        void aux.reportItemLiveState(item.itemKey, {
          blockedReason: "cowriter_active_modal_blocked",
          blockedMessage: formatFlowdocBlockerMessage(blocker, "transfer"),
        }).catch(() => {});
        return;
      }
      const res = extractCowriterDocHandoff(docId, convId, containerRef.current, {
        docKind: item.meta?.docKind || "",
        title: item.title || "",
        isActiveDoc: Boolean(isActiveNow),
      });
      if (res.ok) {
        void aux.reportItemLiveState(item.itemKey, {
          dirty: Boolean(res.handoff?.pendingQueueCount > 0),
          blockedReason: "",
          blockedMessage: "",
          handoffSnapshot: res.handoff,
        }).catch(() => {});
      } else if (res?.blocked) {
        void aux.reportItemLiveState(item.itemKey, {
          blockedReason: String(res.reason || "cowriter_active_modal_blocked"),
          blockedMessage: String(res.userMessage || ""),
        }).catch(() => {});
      }
    };
    const scheduleSync = () => {
      if (disposed || rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncHandoff();
      });
    };
    const el = containerRef.current;
    const onCompStart = (ev) => {
      const targetLayer = ev.target?.closest?.(".cowriter-doc-session-layer") || el;
      targetLayer?.setAttribute?.("data-aux-ime-composing", "true");
      el?.setAttribute?.("data-aux-ime-composing", "true");
      scheduleSync();
    };
    const clearIme = () => {
      el?.removeAttribute?.("data-aux-ime-composing");
      el?.querySelectorAll?.('[data-aux-ime-composing="true"]').forEach((n) => n.removeAttribute("data-aux-ime-composing"));
      scheduleSync();
    };
    el?.addEventListener?.("focusin", scheduleSync, true);
    el?.addEventListener?.("focusout", scheduleSync, true);
    el?.addEventListener?.("blur", clearIme, true);
    el?.addEventListener?.("compositionstart", onCompStart, true);
    el?.addEventListener?.("compositionend", clearIme, true);
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(scheduleSync) : null;
    if (mo && el) mo.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "aria-hidden", "data-editable-title-dirty", "data-editable-title-saving", "data-editable-title-editing", "data-aux-ime-composing", "data-aux-flowbase-dirty", "data-aux-flowbase-saving", "data-aux-flowbase-inline-edit", "data-aux-modal-kind"] });
    if (mo && typeof document !== "undefined" && document.body) {
      mo.observe(document.body, { childList: true });
    }
    syncHandoff(true);
    const timer = setInterval(() => syncHandoff(), 600);
    return () => {
      disposed = true;
      if (rafId) cancelAnimationFrame(rafId);
      clearInterval(timer);
      mo?.disconnect();
      el?.removeEventListener?.("focusin", scheduleSync, true);
      el?.removeEventListener?.("focusout", scheduleSync, true);
      el?.removeEventListener?.("blur", clearIme, true);
      el?.removeEventListener?.("compositionstart", onCompStart, true);
      el?.removeEventListener?.("compositionend", clearIme, true);
      el?.removeAttribute?.("data-aux-ime-composing");
      el?.querySelectorAll?.('[data-aux-ime-composing="true"]').forEach((n) => n.removeAttribute("data-aux-ime-composing"));
      // Push latest clean/owned status without mis-attributing another tab's portal.
      const blocker = inspectCowriterBlockingState(containerRef.current, {
        docId,
        conversationId: convId,
        docKind: item.meta?.docKind || "",
        isActiveDoc: false,
      });
      void aux.reportItemLiveState(item.itemKey, {
        blockedReason: blocker.blocked ? "cowriter_active_modal_blocked" : "",
        blockedMessage: blocker.blocked ? formatFlowdocBlockerMessage(blocker, "transfer") : "",
      }).catch(() => {});
    };
  }, [active, handoffReady, aux, item?.itemKey, item?.meta?.docKind, item?.title, docId, convId]);

  useEffect(() => {
    if (!registerHandlers || !item?.itemKey) return undefined;
    // Do NOT register exportHandoffSync on AuxFlowDocItemHost: AuxWorkspaceWindowRoot's
    // `capturePreBlurAuxNonBrowserGuard` already runs lightweight synchronous pre-blur checks
    // via `inspectAuxSlotPreBlurGuard` (and skips heavy Yjs full-state encoding on plain tab clicks),
    // while `exportHandoff` exports full Yjs state on actual drop / reclaim / close.
    return registerHandlers(item.itemKey, {
      beforeClose: async () =>
        checkCowriterCloseSafety(docId, convId, containerRef.current, {
          docKind: item.meta?.docKind || "",
          isActiveDoc: active,
        }),
      exportHandoff: async () =>
        extractCowriterDocHandoff(docId, convId, containerRef.current, {
          docKind: item.meta?.docKind || "",
          title: item.title || "",
          isActiveDoc: active,
          action: "reclaim",
        }),
      setReclaimCommitLock: (locked, opts = {}) => {
        const ctrl = docDomCommitLockRef.current;
        const fbCtrl = flowBaseCommitLockRef.current;
        if (locked) {
          ctrl?.lock?.(containerRef.current, { terminal: Boolean(opts?.terminal) });
          fbCtrl?.lock?.({ docId, terminal: Boolean(opts?.terminal) });
        } else {
          ctrl?.unlock?.();
          fbCtrl?.unlock?.();
        }
      },
      markReclaimCommitTerminal: () => {
        docDomCommitLockRef.current?.markTerminal?.();
        flowBaseCommitLockRef.current?.markTerminal?.();
      },
      wasMutatedWhileLocked: () =>
        Boolean(
          docDomCommitLockRef.current?.wasMutatedWhileLocked?.() ||
            flowBaseCommitLockRef.current?.wasMutatedWhileLocked?.(),
        ),
    });
  }, [registerHandlers, item?.itemKey, item?.meta?.docKind, item?.title, docId, convId, active]);

  const handlePickSelectionAsChatRef = useCallback(
    (payload) => {
      if (!aux?.deliverWorkspaceRef || !item?.itemKey || !payload) return;
      void aux
        .deliverWorkspaceRef({
          itemKey: item.itemKey,
          conversationId: convId,
          refDescriptor: {
            kind: "flowdoc_selection",
            docId: payload.docId || docId,
            title: payload.title || item.title || docId,
            selectionMd: payload.selectionMd || "",
          },
        })
        .then((res) => {
          if (res?.ok) onNotify?.("已引用选中文档内容到对话输入框");
        })
        .catch(() => {});
    },
    [aux, item?.itemKey, item?.title, convId, docId, onNotify],
  );

  if (!session || !docId) {
    return (
      <div className="aux-kind-slot aux-kind-slot--placeholder" hidden={!active}>
        <div className="aux-empty-card">
          <div className="aux-empty-title">正在连接 FlowDoc 会话…</div>
          <p className="aux-empty-desc">等待主窗口会话鉴权同步完成后加载协同文档。</p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="aux-kind-slot aux-kind-slot--cowriter"
      data-aux-kind="cowriter"
      data-aux-item-key={item.itemKey}
      data-aux-owner-conv={convId || undefined}
      data-aux-owner-doc={docId || undefined}
      data-cowriter-chrome-text-preset={chromeTextPreset}
      style={{ display: active ? "flex" : "none" }}
    >
      {fbFailureInfo.count > 0 ? (
        <div className="aux-draft-recovery-banner" role="alert" data-aux-unconfirmed-failure-banner="flowbase">
          <div className="aux-draft-recovery-banner__msg">
            <AlertTriangle size={14} strokeWidth={2} aria-hidden />
            <span>
              {fbConfirmAction?.mode === "refresh"
                ? `确认以服务端为准刷新？将覆盖并丢弃：${fbConfirmAction.summary}。`
                : fbConfirmAction?.mode === "discard"
                  ? `确认放弃 ${fbConfirmAction.summary}？放弃后这些本地修改不会同步到服务器。`
                  : `多维表存在 ${fbFailureInfo.count} 项未确认保存成功的远端修改${fbFailureInfo.failedOps ? `（${fbFailureInfo.failedOps}）` : ""}${fbFailureInfo.error ? `：${fbFailureInfo.error}` : ""}，在确认保存、明确刷新同步或显式放弃前已阻止收回与关闭。`}
            </span>
          </div>
          <div className="aux-draft-recovery-banner__actions">
            {fbConfirmAction?.mode === "refresh" ? (
              <>
                <button
                  type="button"
                  className="aux-draft-recovery-banner__btn aux-draft-recovery-banner__btn--danger"
                  disabled={fbRefreshing}
                  data-aux-confirm-server-refresh="flowbase"
                  onClick={() => void handleConfirmFbRefresh()}
                >
                  <RefreshCw size={12} aria-hidden /> {fbRefreshing ? "正在拉取服务端…" : "确认覆盖本地并刷新"}
                </button>
                <button
                  type="button"
                  className="aux-draft-recovery-banner__btn"
                  disabled={fbRefreshing}
                  onClick={() => setFbConfirmAction(null)}
                >
                  取消
                </button>
              </>
            ) : fbConfirmAction?.mode === "discard" ? (
              <>
                <button
                  type="button"
                  className="aux-draft-recovery-banner__btn aux-draft-recovery-banner__btn--danger"
                  data-aux-confirm-discard="flowbase"
                  onClick={handleConfirmFbDiscard}
                >
                  再次点击确认放弃（不会同步到服务器）
                </button>
                <button
                  type="button"
                  className="aux-draft-recovery-banner__btn"
                  onClick={() => setFbConfirmAction(null)}
                >
                  取消
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="aux-draft-recovery-banner__btn aux-draft-recovery-banner__btn--primary"
                  data-aux-arm-server-refresh="flowbase"
                  onClick={handleArmFbRefresh}
                >
                  <RefreshCw size={12} aria-hidden /> 刷新以服务端为准
                </button>
                <button
                  type="button"
                  className="aux-draft-recovery-banner__btn aux-draft-recovery-banner__btn--danger"
                  data-aux-arm-discard="flowbase"
                  onClick={handleArmFbDiscard}
                >
                  放弃未确认改动
                </button>
              </>
            )}
          </div>
        </div>
      ) : null}
      {handoffReady ? (
        <FlowDocItemMetaProvider
          conversationId={convId}
          fetchItemName={fetchDocItemName}
          peekItemName={peekDocItemName}
        >
          <CowriterDocPane
            key={fbRefreshNonce}
            openDocIds={[docId]}
            activeDocId={docId}
            conversationId={convId}
            serverBaseUrl={serverBaseUrl}
            getAuthHeaders={getAuthHeaders}
            getKConvWire={getKConvWire}
            token={token}
            collabUser={collabUser}
            onSelectDoc={(id) => void handleOpenOrSelectSubdoc(id)}
            onOpenDoc={(id, opts) => void handleOpenOrSelectSubdoc(id, opts)}
            onCloseDoc={() => void aux?.closeItem?.(item.itemKey)}
            chromeTextPreset={chromeTextPreset}
            onChromeTextPresetChange={setChromeTextPreset}
            coreApi={auxCoreAdapter}
            hideInlineTreeUI
            hideFloatingBar
            onPickSelectionAsChatRef={handlePickSelectionAsChatRef}
            paneActive={active}
          />
        </FlowDocItemMetaProvider>
      ) : null}
    </div>
  );
}

/* ───────────────────────── FlowTask Project Host ───────────────────────── */

export function AuxFlowTaskItemHost({
  item,
  active,
  session,
  aux,
  registerHandlers,
  onNotify,
}) {
  const containerRef = useRef(null);
  const taskDomCommitLockRef = useRef(null);
  if (!taskDomCommitLockRef.current) {
    taskDomCommitLockRef.current = createDomMutationCommitLockController();
  }
  const taskWriteCommitLockRef = useRef(null);
  if (!taskWriteCommitLockRef.current) {
    taskWriteCommitLockRef.current = createFlowtaskCommitLockController(String(item?.itemId || "").trim());
  }
  useEffect(() => () => {
    try { taskDomCommitLockRef.current?.destroy?.(); } catch (_e) {}
    try { taskWriteCommitLockRef.current?.destroy?.(); } catch (_e) {}
  }, []);
  const [detailCardSlot, setDetailCardSlot] = useState(null);
  const [projectMeta, setProjectMeta] = useState(null);
  const [editingProject, setEditingProject] = useState(null);
  const isStandaloneProject = String(item?.ownerConversationId || "") === STANDALONE_FLOWTASK_CONV_ID;
  const [standaloneSubTab, setStandaloneSubTab] = useState(() => {
    const initial = String(item?.meta?.activeSubTab || "").trim();
    return initial === "chat" || initial === "graph" || initial === "info" ? initial : "graph";
  });
  const standaloneSubTabRef = useRef(standaloneSubTab);
  standaloneSubTabRef.current = standaloneSubTab;
  const userChangedSubTabRef = useRef(false);
  const [focusTaskRequest, setFocusTaskRequest] = useState(null);
  // Keep ProjectGraphPanel mounted once activated instead of destroying it on tab switches.
  const [hasActivatedOnce, setHasActivatedOnce] = useState(Boolean(active));
  const hasActivatedOnceRef = useRef(Boolean(active));
  hasActivatedOnceRef.current = hasActivatedOnce;
  const deletedProjectRef = useRef(false);
  const handoffConsumedRef = useRef(false);
  const projectId = String(item?.itemId || "").trim();
  const userId = session?.user_id ? String(session.user_id) : "";
  const [taskRefreshNonce, setTaskRefreshNonce] = useState(0);
  const [ftConfirmAction, setFtConfirmAction] = useState(null);
  const [ftRefreshing, setFtRefreshing] = useState(false);
  const ftRefreshInFlightRef = useRef(false);
  const ftRefreshFreezeRef = useRef(null);
  const ftMountedRef = useRef(true);
  useEffect(() => {
    ftMountedRef.current = true;
    return () => {
      ftMountedRef.current = false;
      try { ftRefreshFreezeRef.current?.release?.(); } catch (_e) {}
      ftRefreshFreezeRef.current = null;
    };
  }, []);
  const readFtFailureSnapshot = useCallback(() => {
    const st = inspectFlowtaskWriteState(projectId);
    const failedOps = (st.unconfirmedFailures || [])
      .slice(0, 3)
      .map((f) => `${f.isGlobal ? "[全局]" : ""}${f.op || f.targetKey}`)
      .join("、");
    return {
      count: st.unconfirmedFailureCount,
      globalCount: st.globalFailureCount,
      error: st.lastFailureMessage,
      failedOps,
    };
  }, [projectId]);
  const [ftFailureInfo, setFtFailureInfo] = useState(() => readFtFailureSnapshot());
  useEffect(() => {
    const update = () => {
      const next = readFtFailureSnapshot();
      setFtFailureInfo((prev) =>
        prev.count === next.count &&
        prev.globalCount === next.globalCount &&
        prev.error === next.error &&
        prev.failedOps === next.failedOps
          ? prev
          : next,
      );
      if (next.count === 0) setFtConfirmAction(null);
    };
    update();
    return subscribeFlowtaskWriteState(update);
  }, [readFtFailureSnapshot]);

  const ownerConvIdForBanner = String(item?.ownerConversationId || "").trim();
  const buildFtRefreshSnapshot = useCallback(() => {
    const live = inspectFlowtaskWriteState(projectId);
    const items = [];
    if (live.unconfirmedFailureCount > 0) {
      const ops = (live.unconfirmedFailures || [])
        .slice(0, 3)
        .map((f) => `${f.isGlobal ? "[全局未归属]" : ""}${f.op || f.targetKey}`)
        .join("、");
      items.push(`${live.unconfirmedFailureCount} 项未确认远端写入${ops ? `（${ops}）` : ""}`);
    }
    if (editingProject) {
      items.push("尚未关闭的「项目设置」弹窗草稿");
    }
    const domEdit = inspectFlowtaskEditingState(containerRef.current, {
      conversationId: ownerConvIdForBanner,
      projectId,
      isActiveProject: active,
    });
    if (domEdit.editing && domEdit.blockerLabel) {
      items.push(`当前本地未提交编辑（${domEdit.blockerLabel}）`);
    } else if (live.activeInteractionCount > 0) {
      items.push("当前进行中的本地编辑/交互草稿");
    }
    const domDigest = captureContentDomEditDigest(containerRef.current);
    return {
      live,
      snapshotSeq: getFlowtaskFailureSeq(),
      activitySeq: live.activitySeq,
      failureKeysSig: computeUnconfirmedFailureKeysSig(live.unconfirmedFailures),
      interactionSig: `${live.activeInteractionCount}|${(live.interactionKeys || []).slice().sort().join(",")}|${live.pendingGraphCommitCount}|${live.pendingBatchDeleteCount}|${editingProject ? 1 : 0}`,
      domEditSig: `${domEdit.editing ? 1 : 0}|${domEdit.blockerKind || ""}|${domEdit.blockerLabel || ""}`,
      domDigest,
      summary: items.length ? items.join("；") : "本地未确认修改",
    };
  }, [projectId, editingProject, ownerConvIdForBanner, active]);

  const handleArmFtRefresh = useCallback(() => {
    const snap = buildFtRefreshSnapshot();
    if (
      snap.live.inFlightCount > 0 ||
      snap.live.pendingGraphCommitCount > 0 ||
      snap.live.pendingBatchDeleteCount > 0
    ) {
      onNotify?.("当前 FlowTask 项目仍有在途写入或未完成提交，请等待完成后再以服务端为准刷新。");
      return;
    }
    setFtConfirmAction({
      mode: "refresh",
      snapshotSeq: snap.snapshotSeq,
      activitySeq: snap.activitySeq,
      failureKeysSig: snap.failureKeysSig,
      interactionSig: snap.interactionSig,
      domEditSig: snap.domEditSig,
      domDigest: snap.domDigest,
      summary: snap.summary,
    });
  }, [buildFtRefreshSnapshot, onNotify]);

  const handleConfirmFtRefresh = useCallback(() => {
    const action = ftConfirmAction;
    if (!action || action.mode !== "refresh" || ftRefreshing || ftRefreshInFlightRef.current) return;
    const before = buildFtRefreshSnapshot();
    if (
      before.live.inFlightCount > 0 ||
      before.live.pendingGraphCommitCount > 0 ||
      before.live.pendingBatchDeleteCount > 0
    ) {
      onNotify?.("检测到新的在途写入正在提交中，已中止覆盖刷新以防丢数据，请等待在途请求完成。");
      return;
    }
    // P1b: Verify nothing drifted between arm (Step 1) and confirm (Step 2)!
    const driftedBeforeGet =
      before.activitySeq !== action.activitySeq ||
      before.failureKeysSig !== action.failureKeysSig ||
      before.interactionSig !== action.interactionSig ||
      before.domEditSig !== action.domEditSig ||
      before.domDigest !== action.domDigest;
    if (driftedBeforeGet) {
      setFtConfirmAction({
        mode: "refresh",
        snapshotSeq: before.snapshotSeq,
        activitySeq: before.activitySeq,
        failureKeysSig: before.failureKeysSig,
        interactionSig: before.interactionSig,
        domEditSig: before.domEditSig,
        domDigest: before.domDigest,
        summary: before.summary,
      });
      onNotify?.(
        `确认期间检测到新增本地编辑、草稿或写入状态变化（最新范围：${before.summary}），已中止直接覆盖，请核对后重新确认。`,
      );
      return;
    }
    if (session) {
      setFlowtaskSession(session);
      if (session.time_zone) setFlowtaskTimeZone(session.time_zone);
    }
    ftRefreshInFlightRef.current = true;
    setFtRefreshing(true);
    const freeze = beginContentRefreshFreeze(containerRef.current);
    ftRefreshFreezeRef.current = freeze;
    // Pure read verification (reconcileFailures: false): NEVER clear failures until synchronous post-GET TOCTOU verification passes!
    taskApi.fetchTasks(
      {
        projectId,
        reconcileFailures: false,
      },
      (_list, err) => {
        try {
          if (!ftMountedRef.current) return;
          if (err) {
            const afterErr = buildFtRefreshSnapshot();
            if (
              afterErr.activitySeq !== before.activitySeq ||
              afterErr.failureKeysSig !== before.failureKeysSig ||
              afterErr.interactionSig !== before.interactionSig
            ) {
              setFtConfirmAction({
                mode: "refresh",
                snapshotSeq: afterErr.snapshotSeq,
                activitySeq: afterErr.activitySeq,
                failureKeysSig: afterErr.failureKeysSig,
                interactionSig: afterErr.interactionSig,
                domEditSig: afterErr.domEditSig,
                domDigest: afterErr.domDigest,
                summary: afterErr.summary,
              });
            }
            onNotify?.(
              `从服务器刷新项目失败（${err?.message || err}），已保留当前视图与未确认修改记录，未清空本地内容。`,
            );
            return;
          }
          // Atomic synchronous post-GET TOCTOU verification (zero await gap before clear & remount!)
          const domMutated = freeze.hasDomMutatedSync();
          const after = buildFtRefreshSnapshot();
          const driftedDuringGet =
            domMutated ||
            after.live.inFlightCount > 0 ||
            after.live.pendingGraphCommitCount > 0 ||
            after.live.pendingBatchDeleteCount > 0 ||
            after.activitySeq !== before.activitySeq ||
            after.failureKeysSig !== before.failureKeysSig ||
            after.interactionSig !== before.interactionSig ||
            after.domEditSig !== before.domEditSig ||
            after.domDigest !== before.domDigest;
          if (driftedDuringGet) {
            // P1a / P1b: NEVER remount and NEVER clear ANY failures when concurrent edits/writes/drafts occurred during GET!
            setFtConfirmAction(
              after.live.unconfirmedFailureCount > 0
                ? {
                    mode: "refresh",
                    snapshotSeq: after.snapshotSeq,
                    activitySeq: after.activitySeq,
                    failureKeysSig: after.failureKeysSig,
                    interactionSig: after.interactionSig,
                    domEditSig: after.domEditSig,
                    domDigest: after.domDigest,
                    summary: after.summary,
                  }
                : null,
            );
            onNotify?.(
              "刷新期间检测到新的本地编辑、草稿或并发写入，已中止覆盖刷新且未清除未确认失败记录，请核对最新状态后重新确认。",
            );
            return;
          }
          // Confirmed clean across arm -> confirm -> GET 200 -> apply: clear & remount atomically!
          clearFlowtaskUnconfirmedFailures(projectId, {
            beforeSeq: action.snapshotSeq,
            includeGlobal: true,
          });
          const postClear = inspectFlowtaskWriteState(projectId);
          if (
            postClear.unconfirmedFailureCount > 0 ||
            postClear.inFlightCount > 0 ||
            postClear.pendingGraphCommitCount > 0 ||
            postClear.pendingBatchDeleteCount > 0
          ) {
            const refreshed = buildFtRefreshSnapshot();
            setFtConfirmAction({
              mode: "refresh",
              snapshotSeq: refreshed.snapshotSeq,
              activitySeq: refreshed.activitySeq,
              failureKeysSig: refreshed.failureKeysSig,
              interactionSig: refreshed.interactionSig,
              domEditSig: refreshed.domEditSig,
              domDigest: refreshed.domDigest,
              summary: refreshed.summary,
            });
            onNotify?.("仍有未确认失败或在途写入，已中止覆盖刷新以保护本地状态。");
            return;
          }
          freeze.release();
          ftRefreshFreezeRef.current = null;
          setFtConfirmAction(null);
          setTaskRefreshNonce((n) => n + 1);
          onNotify?.("已从服务器拉取最新任务状态并清理确认前的失败记录。");
        } finally {
          try { freeze.release(); } catch (_e) {}
          if (ftRefreshFreezeRef.current === freeze) ftRefreshFreezeRef.current = null;
          ftRefreshInFlightRef.current = false;
          if (ftMountedRef.current) setFtRefreshing(false);
        }
      },
    );
  }, [ftConfirmAction, ftRefreshing, buildFtRefreshSnapshot, projectId, session, onNotify]);

  const handleArmFtDiscard = useCallback(() => {
    const live = inspectFlowtaskWriteState(projectId);
    if (live.inFlightCount > 0 || live.pendingGraphCommitCount > 0 || live.pendingBatchDeleteCount > 0) {
      onNotify?.("当前 FlowTask 项目仍有在途写入或未完成提交，请等待完成后再放弃。");
      return;
    }
    const ops = (live.unconfirmedFailures || [])
      .slice(0, 3)
      .map((f) => `${f.isGlobal ? "[全局未归属]" : ""}${f.op || f.targetKey}`)
      .join("、");
    setFtConfirmAction({
      mode: "discard",
      snapshotSeq: getFlowtaskFailureSeq(),
      failureKeysSig: computeUnconfirmedFailureKeysSig(live.unconfirmedFailures),
      summary: `${live.unconfirmedFailureCount} 项未确认写入${ops ? `（${ops}）` : ""}`,
    });
  }, [projectId, onNotify]);

  const handleConfirmFtDiscard = useCallback(() => {
    const action = ftConfirmAction;
    if (!action || action.mode !== "discard") return;
    const live = inspectFlowtaskWriteState(projectId);
    if (live.inFlightCount > 0 || live.pendingGraphCommitCount > 0 || live.pendingBatchDeleteCount > 0) {
      onNotify?.("检测到在途写入正在提交中，已取消放弃操作，请等待完成后再试。");
      return;
    }
    const nowSig = computeUnconfirmedFailureKeysSig(live.unconfirmedFailures);
    if (nowSig !== action.failureKeysSig) {
      const ops = (live.unconfirmedFailures || [])
        .slice(0, 3)
        .map((f) => `${f.isGlobal ? "[全局未归属]" : ""}${f.op || f.targetKey}`)
        .join("、");
      setFtConfirmAction({
        mode: "discard",
        snapshotSeq: getFlowtaskFailureSeq(),
        failureKeysSig: nowSig,
        summary: `${live.unconfirmedFailureCount} 项未确认写入${ops ? `（${ops}）` : ""}`,
      });
      onNotify?.("确认期间检测到新的未确认失败记录，请核对最新列表后重新确认放弃。");
      return;
    }
    clearFlowtaskUnconfirmedFailures(projectId, {
      beforeSeq: action.snapshotSeq,
      includeGlobal: true,
    });
    setFtConfirmAction(null);
    const after = inspectFlowtaskWriteState(projectId);
    if (after.unconfirmedFailureCount > 0) {
      onNotify?.("已放弃确认前的失败记录，但确认期间新增的写入失败仍保留受保护。");
    } else {
      onNotify?.("已显式放弃未确认的本地失败记录（不会同步到服务器），现在可收回或关闭该标签页。");
    }
  }, [ftConfirmAction, projectId, onNotify]);

  useEffect(() => {
    if (active) {
      setHasActivatedOnce(true);
      // Prompt ReactFlow to re-measure container geometry when switching back to a kept-alive tab.
      const raf = requestAnimationFrame(() => {
        try { window.dispatchEvent(new Event("resize")); } catch (_e) {}
      });
      return () => cancelAnimationFrame(raf);
    }
    return undefined;
  }, [active]);

  // Keep flowtask-core singleton session & timezone synchronized BEFORE child `<ProjectGraphPanel>`
  // effects run (`openProjectSocket` / `fetchTasks` fire bottom-up before parent `useEffect`, and
  // under packaged `file://` an unprimed session yields a relative `/api/ws/...` URL that throws
  // `SyntaxError: Failed to construct 'WebSocket'`).
  if (session) {
    setFlowtaskSession(session);
    if (session.time_zone) setFlowtaskTimeZone(session.time_zone);
  }
  useEffect(() => {
    if (!session) return;
    setFlowtaskSession(session);
    if (session.time_zone) setFlowtaskTimeZone(session.time_zone);
  }, [session]);

  // Consume snapshot handoff on mount (restores standalone sub-tab and selected task focus).
  useEffect(() => {
    if (!aux || !item?.itemKey || handoffConsumedRef.current) return undefined;
    handoffConsumedRef.current = true;
    let alive = true;
    void Promise.resolve()
      .then(() => aux.consumeItemHandoff?.(item.itemKey))
      .then((res) => {
        if (!alive || !res?.ok || !res.handoff) return;
        const sub = String(res.handoff.activeSubTab || "").trim();
        if (isStandaloneProject && !userChangedSubTabRef.current && (sub === "chat" || sub === "graph" || sub === "info")) {
          setStandaloneSubTab(sub);
          standaloneSubTabRef.current = sub;
        }
        const tid = String(res.handoff.selectedTaskId || "").trim();
        if (tid) {
          setFocusTaskRequest({
            requestId: `aux-handoff-${Date.now()}`,
            taskId: tid,
            projectId,
          });
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [aux, item?.itemKey, isStandaloneProject, projectId]);

  // Fetch authoritative project metadata (read-only) to sync exact project title and info panel.
  useEffect(() => {
    if (!session || !projectId) return undefined;
    let alive = true;
    setFlowtaskSession(session);
    void fetchUserProjects()
      .then((list) => {
        if (!alive || !Array.isArray(list)) return;
        const found = list.find((p) => String(p?.id) === projectId) || null;
        setProjectMeta(found);
        if (found?.name && aux?.reportItemLiveState && item?.itemKey) {
          void aux.reportItemLiveState(item.itemKey, { title: String(found.name) }).catch(() => {});
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [session, projectId, aux, item?.itemKey]);

  // Track real inline editing / modal state IMMEDIATELY on DOM/focus/portal mutations
  // (plus periodic fallback) so live status has zero 350ms stale residue on modal close or tab switch.
  const ownerConvId = String(item?.ownerConversationId || "").trim();
  useEffect(() => {
    if (!active || !aux?.reportItemLiveState || !item?.itemKey) return undefined;
    let disposed = false;
    let rafId = 0;
    const syncEditing = (isActiveNow = true) => {
      if (disposed) return;
      if (deletedProjectRef.current) {
        void aux.reportItemLiveState(item.itemKey, {
          editing: false,
          blockedReason: "",
          blockedMessage: "",
        }).catch(() => {});
        return;
      }
      if (editingProject) {
        void aux.reportItemLiveState(item.itemKey, {
          editing: true,
          blockedReason: "coplanner_editing_in_progress",
          blockedMessage: "「项目设置」弹窗尚未关闭，请先保存或关闭后再移出或收回。",
        }).catch(() => {});
        return;
      }
      const st = inspectFlowtaskEditingState(containerRef.current, {
        conversationId: ownerConvId,
        projectId,
        isActiveProject: isActiveNow,
      });
      const writeBlocker = evaluateFlowtaskWriteBlocker(projectId, {
        action: "transfer",
        requireRegisteredHost: false,
      });
      const isEditingNow = Boolean(st.editing || writeBlocker);
      void aux.reportItemLiveState(item.itemKey, {
        editing: isEditingNow,
        blockedReason: st.editing
          ? "coplanner_editing_in_progress"
          : writeBlocker?.reason || "",
        blockedMessage: st.editing
          ? formatFlowtaskBlockerMessage(st, "transfer")
          : writeBlocker?.userMessage || "",
      }).catch(() => {});
    };
    const scheduleSync = () => {
      if (disposed || rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncEditing(true);
      });
    };
    const el = containerRef.current;
    const onCompStart = () => {
      el?.setAttribute?.("data-aux-ime-composing", "true");
      scheduleSync();
    };
    const clearIme = () => {
      el?.removeAttribute?.("data-aux-ime-composing");
      scheduleSync();
    };
    el?.addEventListener?.("focusin", scheduleSync, true);
    el?.addEventListener?.("focusout", scheduleSync, true);
    el?.addEventListener?.("blur", clearIme, true);
    el?.addEventListener?.("compositionstart", onCompStart, true);
    el?.addEventListener?.("compositionend", clearIme, true);
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(scheduleSync) : null;
    if (mo && el) {
      mo.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "aria-hidden", "class", "data-aux-ime-composing"] });
    }
    if (mo && typeof document !== "undefined" && document.body) {
      mo.observe(document.body, { childList: true });
    }
    syncEditing(true);
    const timer = setInterval(() => syncEditing(true), 350);
    return () => {
      disposed = true;
      if (rafId) cancelAnimationFrame(rafId);
      clearInterval(timer);
      mo?.disconnect();
      el?.removeEventListener?.("focusin", scheduleSync, true);
      el?.removeEventListener?.("focusout", scheduleSync, true);
      el?.removeEventListener?.("blur", clearIme, true);
      el?.removeEventListener?.("compositionstart", onCompStart, true);
      el?.removeEventListener?.("compositionend", clearIme, true);
      el?.removeAttribute?.("data-aux-ime-composing");
      const st = editingProject
        ? { editing: true, blockerKind: "edit_project_modal", blockerLabel: "项目设置" }
        : inspectFlowtaskEditingState(containerRef.current, {
            conversationId: ownerConvId,
            projectId,
            isActiveProject: false,
          });
      const isEditingNow = Boolean(st.editing && !deletedProjectRef.current);
      void aux.reportItemLiveState(item.itemKey, {
        editing: isEditingNow,
        blockedReason: isEditingNow ? "coplanner_editing_in_progress" : "",
        blockedMessage: isEditingNow ? formatFlowtaskBlockerMessage(st, "transfer") : "",
      }).catch(() => {});
    };
  }, [active, aux, item?.itemKey, editingProject, ownerConvId, projectId]);

  useEffect(() => {
    if (!registerHandlers || !item?.itemKey) return undefined;
    return registerHandlers(item.itemKey, {
      beforeClose: async () => {
        if (deletedProjectRef.current) return { ok: true };
        if (editingProject) {
          return {
            ok: false,
            blocked: true,
            reason: "coplanner_editing_in_progress",
            userMessage: "「项目设置」弹窗尚未关闭，请先保存或关闭后再关闭标签页。",
          };
        }
        const st = inspectFlowtaskEditingState(containerRef.current, {
          conversationId: ownerConvId,
          projectId,
          isActiveProject: active,
        });
        if (st.editing) {
          return {
            ok: false,
            blocked: true,
            reason: "coplanner_editing_in_progress",
            blockerKind: st.blockerKind,
            blockerLabel: st.blockerLabel,
            userMessage: formatFlowtaskBlockerMessage(st, "close"),
          };
        }
        const writeBlocker = evaluateFlowtaskWriteBlocker(projectId, {
          action: "close",
          requireRegisteredHost: false,
        });
        if (writeBlocker) return writeBlocker;
        return { ok: true };
      },
      exportHandoffSync: () => {
        if (deletedProjectRef.current) {
          return { ok: true, handoff: { kind: "coplanner", projectId, deleted: true } };
        }
        if (editingProject) {
          return {
            ok: false,
            blocked: true,
            reason: "coplanner_editing_in_progress",
            userMessage: "「项目设置」弹窗尚未关闭，请先保存或关闭后再移出或收回。",
          };
        }
        return extractFlowtaskHandoff(containerRef.current, {
          conversationId: ownerConvId,
          projectId,
          title: projectMeta?.name || item.title || projectId,
          activeSubTab: isStandaloneProject ? standaloneSubTabRef.current : "",
          isActiveProject: active,
          action: "reclaim",
          requireRegisteredHost: hasActivatedOnceRef.current,
        });
      },
      exportHandoff: async () => {
        if (deletedProjectRef.current) {
          return { ok: true, handoff: { kind: "coplanner", projectId, deleted: true } };
        }
        if (editingProject) {
          return {
            ok: false,
            blocked: true,
            reason: "coplanner_editing_in_progress",
            userMessage: "「项目设置」弹窗尚未关闭，请先保存或关闭后再收回主窗口。",
          };
        }
        return extractFlowtaskHandoff(containerRef.current, {
          conversationId: ownerConvId,
          projectId,
          title: projectMeta?.name || item.title || projectId,
          activeSubTab: isStandaloneProject ? standaloneSubTabRef.current : "",
          isActiveProject: active,
          action: "reclaim",
          requireRegisteredHost: hasActivatedOnceRef.current,
        });
      },
      setReclaimCommitLock: (locked, opts = {}) => {
        const ctrl = taskDomCommitLockRef.current;
        const wCtrl = taskWriteCommitLockRef.current;
        if (locked) {
          ctrl?.lock?.(containerRef.current, { terminal: Boolean(opts?.terminal) });
          wCtrl?.lock?.({ projectId, terminal: Boolean(opts?.terminal) });
        } else {
          ctrl?.unlock?.();
          wCtrl?.unlock?.();
        }
      },
      markReclaimCommitTerminal: () => {
        taskDomCommitLockRef.current?.markTerminal?.();
        taskWriteCommitLockRef.current?.markTerminal?.();
      },
      wasMutatedWhileLocked: () =>
        Boolean(
          taskDomCommitLockRef.current?.wasMutatedWhileLocked?.() ||
            taskWriteCommitLockRef.current?.wasMutatedWhileLocked?.(),
        ),
    });
  }, [registerHandlers, item?.itemKey, item?.title, ownerConvId, projectId, projectMeta?.name, editingProject, isStandaloneProject, active]);

  const handleOpenConversationFromProject = useCallback(
    (cid) => {
      const target = String(cid || "").trim();
      if (!target || !aux?.focusMainConversation) return;
      void aux.focusMainConversation(target).catch(() => {});
    },
    [aux],
  );

  const nodeContextMenuExtras = useMemo(() => {
    const convId = String(item?.ownerConversationId || "").trim();
    if (!aux?.deliverWorkspaceRef || !projectId || !convId || convId === STANDALONE_FLOWTASK_CONV_ID || convId === "__global__") {
      return [];
    }
    return [
      {
        key: "insert_task_ref",
        label: "引用到对话",
        icon: <Quote size={14} />,
        onClick: (nodeId, nodeData) => {
          void aux
            .deliverWorkspaceRef({
              itemKey: item.itemKey,
              conversationId: convId,
              refDescriptor: {
                kind: "flowtask_task",
                taskId: String(nodeId),
                projectId,
                title: String(nodeData?.title || ""),
                mode: "task",
              },
            })
            .then((res) => {
              if (res?.ok) onNotify?.("已引用任务节点到对话输入框");
            })
            .catch(() => {});
        },
      },
      {
        key: "insert_task_ref_subtree",
        label: "引用任务及子树到对话",
        icon: <Quote size={14} />,
        onClick: (nodeId, nodeData) => {
          void aux
            .deliverWorkspaceRef({
              itemKey: item.itemKey,
              conversationId: convId,
              refDescriptor: {
                kind: "flowtask_task",
                taskId: String(nodeId),
                projectId,
                title: String(nodeData?.title || ""),
                mode: "subtree",
              },
            })
            .then((res) => {
              if (res?.ok) onNotify?.("已引用任务及子树到对话输入框");
            })
            .catch(() => {});
        },
      },
    ];
  }, [aux, item?.itemKey, item?.ownerConversationId, projectId, onNotify]);

  if (!session || !projectId) {
    return (
      <div className="aux-kind-slot aux-kind-slot--placeholder" hidden={!active}>
        <div className="aux-empty-card">
          <div className="aux-empty-title">正在连接 FlowTask 项目…</div>
          <p className="aux-empty-desc">等待主窗口会话鉴权同步完成后加载项目规划图。</p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="aux-kind-slot aux-kind-slot--coplanner"
      data-aux-kind="coplanner"
      data-aux-item-key={item.itemKey}
      data-aux-owner-conv={ownerConvId || undefined}
      data-aux-owner-project={projectId || undefined}
      data-aux-flowtask-scope={isStandaloneProject ? "standalone" : "conversation"}
      style={{ display: active ? "flex" : "none" }}
    >
      <div className="aux-flowtask-toolbar">
        <div className="aux-flowtask-toolbar__meta">
          <FolderKanban size={14} strokeWidth={2} aria-hidden />
          <span className="aux-flowtask-toolbar__title">{projectMeta?.name || item.title || projectId}</span>
          {projectMeta?.archived ? (
            <span className="aux-flowtask-toolbar__badge">已归档</span>
          ) : null}
        </div>
        {isStandaloneProject ? (
          <div className="aux-flowtask-subtabs" role="tablist" aria-label="项目视图">
            {STANDALONE_PROJECT_SUBTABS.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={standaloneSubTab === t.key}
                className={`aux-flowtask-subtab${standaloneSubTab === t.key ? " is-active" : ""}`}
                onClick={() => {
                  userChangedSubTabRef.current = true;
                  setStandaloneSubTab(t.key);
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
        ) : null}
        <div className="aux-flowtask-toolbar__actions">
          {projectMeta ? (
            <button
              type="button"
              className="aux-flowtask-toolbar__btn"
              title="项目设置"
              onClick={() => setEditingProject(projectMeta)}
            >
              <Settings size={13} strokeWidth={2} aria-hidden />
              <span>设置</span>
            </button>
          ) : null}
          <button
            type="button"
            className="aux-flowtask-toolbar__btn"
            title="在 FlowTask 独立站打开"
            onClick={() => {
              const url = new URL(`/p/${encodeURIComponent(projectId)}`, FLOWTASK_WEB_ORIGIN);
              void aux?.openExternal?.(url.toString());
            }}
          >
            <ExternalLink size={13} strokeWidth={2} aria-hidden />
            <span>独立站</span>
          </button>
        </div>
      </div>
      <div className="aux-flowtask-body">
        {ftFailureInfo.count > 0 ? (
          <div className="aux-draft-recovery-banner" role="alert" data-aux-unconfirmed-failure-banner="coplanner">
            <div className="aux-draft-recovery-banner__msg">
              <AlertTriangle size={14} strokeWidth={2} aria-hidden />
              <span>
                {ftConfirmAction?.mode === "refresh"
                  ? `确认以服务端为准刷新？将覆盖并丢弃：${ftConfirmAction.summary}。`
                  : ftConfirmAction?.mode === "discard"
                    ? `确认放弃 ${ftConfirmAction.summary}？放弃后这些本地修改不会同步到服务器。`
                    : `当前 FlowTask 项目存在 ${ftFailureInfo.count} 项未确认保存成功的远端修改${ftFailureInfo.failedOps ? `（${ftFailureInfo.failedOps}）` : ""}${ftFailureInfo.error ? `：${ftFailureInfo.error}` : ""}，在重试保存、明确刷新同步或显式放弃前已阻止收回与关闭。`}
              </span>
            </div>
            <div className="aux-draft-recovery-banner__actions">
              {ftConfirmAction?.mode === "refresh" ? (
                <>
                  <button
                    type="button"
                    className="aux-draft-recovery-banner__btn aux-draft-recovery-banner__btn--danger"
                    disabled={ftRefreshing}
                    data-aux-confirm-server-refresh="coplanner"
                    onClick={handleConfirmFtRefresh}
                  >
                    <RefreshCw size={12} aria-hidden /> {ftRefreshing ? "正在拉取服务端…" : "确认覆盖本地并刷新"}
                  </button>
                  <button
                    type="button"
                    className="aux-draft-recovery-banner__btn"
                    disabled={ftRefreshing}
                    onClick={() => setFtConfirmAction(null)}
                  >
                    取消
                  </button>
                </>
              ) : ftConfirmAction?.mode === "discard" ? (
                <>
                  <button
                    type="button"
                    className="aux-draft-recovery-banner__btn aux-draft-recovery-banner__btn--danger"
                    data-aux-confirm-discard="coplanner"
                    onClick={handleConfirmFtDiscard}
                  >
                    再次点击确认放弃（不会同步到服务器）
                  </button>
                  <button
                    type="button"
                    className="aux-draft-recovery-banner__btn"
                    onClick={() => setFtConfirmAction(null)}
                  >
                    取消
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="aux-draft-recovery-banner__btn aux-draft-recovery-banner__btn--primary"
                    data-aux-arm-server-refresh="coplanner"
                    onClick={handleArmFtRefresh}
                  >
                    <RefreshCw size={12} aria-hidden /> 刷新以服务端为准
                  </button>
                  <button
                    type="button"
                    className="aux-draft-recovery-banner__btn aux-draft-recovery-banner__btn--danger"
                    data-aux-arm-discard="coplanner"
                    onClick={handleArmFtDiscard}
                  >
                    放弃未确认改动
                  </button>
                </>
              )}
            </div>
          </div>
        ) : null}
        {isStandaloneProject ? (
          hasActivatedOnce ? (
            <ProjectWorkspaceBody
              key={`ft-ws-${projectId}-${taskRefreshNonce}`}
              project={projectMeta || { id: projectId, name: item.title || projectId }}
              projectId={projectId}
              userId={userId}
              session={session}
              activeTab={standaloneSubTab}
              onOpenConversation={handleOpenConversationFromProject}
              focusTaskRequest={focusTaskRequest}
            />
          ) : null
        ) : (
          <>
            <div className="coplanner-graph-host aux-flowtask-graph-host">
              {hasActivatedOnce ? (
                <ProjectGraphPanel
                  key={`ft-gp-${projectId}-${taskRefreshNonce}`}
                  projectId={projectId}
                  userId={userId}
                  unorganizedTopOffset={12}
                  unorganizedLeftOffset={16}
                  sidebarId={`aux-coplanner-inspector-${projectId}`}
                  uiSize="small"
                  layout="bottom"
                  bottomPanelSlot={detailCardSlot}
                  focusTaskRequest={focusTaskRequest}
                  nodeContextMenuExtras={nodeContextMenuExtras}
                />
              ) : null}
            </div>
            <div className="coplanner-detail-slot aux-flowtask-detail-slot" ref={setDetailCardSlot} />
          </>
        )}
      </div>
      {editingProject ? (
        <div
          className="ftc-root"
          data-aux-owner-conv={ownerConvId || undefined}
          data-aux-owner-project={projectId || undefined}
        >
          <EditProjectModal
            visible
            project={editingProject}
            onClose={() => setEditingProject(null)}
            onSuccess={(updated) => {
              setEditingProject(null);
              if (updated) {
                setProjectMeta((prev) => ({ ...(prev || {}), ...updated }));
                if (updated.name) {
                  void aux?.reportItemLiveState?.(item.itemKey, { title: String(updated.name) }).catch(() => {});
                }
                void aux?.notifyProjectMutated?.({
                  projectId,
                  action: "updated",
                  project: updated,
                }).catch(() => {});
              }
            }}
            onDeleted={() => {
              deletedProjectRef.current = true;
              setEditingProject(null);
              void aux?.notifyProjectMutated?.({
                projectId,
                action: "deleted",
              }).catch(() => {});
              setTimeout(() => {
                void aux?.closeItem?.(item.itemKey, { forceDeleted: true }).catch(() => {});
              }, 0);
            }}
            requestUserInfo={requestUserInfo}
            onEscRegister={acquireEscClaim}
          />
        </div>
      ) : null}
    </div>
  );
}
