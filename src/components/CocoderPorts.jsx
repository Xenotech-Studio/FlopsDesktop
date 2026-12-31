import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, Cable, ChevronRight, Pin, Plus, RefreshCw, Search, Square, X } from "lucide-react";
import { backdropDismiss } from "../cocoder-ui-core/lib/backdropDismiss.js";
import { useEscClaim } from "../cocoder-ui-core/lib/escClaim.js";
import { cocoderListDevices } from "../cocoder-ui-core/lib/cocoderFs.js";
import { useBrowserOcclusionClaim } from "../lib/browserOcclusionRegistry.js";
import { isMissingIpcHandlerError } from "../lib/auxIpcError.mjs";
import {
  moveVisiblePinnedDevice,
  readPinnedDeviceIds,
  reorderVisiblePinnedDevices,
  sameDeviceIdList,
  sortPortForwardDevices,
  subscribePinnedDeviceIds,
  togglePinnedDevice,
  writePinnedDeviceIds,
} from "../lib/portForwardDeviceOrder.js";
import UsageHoverTooltip from "../flops-chat-ui/UsageHoverTooltip.jsx";
import "../cocoder-ui-core/components/cocoder-desktop.css";
import "./CocoderPorts.css";

const OPEN_EVENT = "flops:port-forward:open";
const CHANGED_EVENT = "flops:port-forward:changed";
const snapshot = { status: null, remote: [], remoteKnown: false, remoteError: "", message: "", loading: false };
let refreshFlight = null;
let refreshFlightHasRemote = false;
const api = () => (typeof window !== "undefined" ? window.flopsCore?.ports : null);
const emit = () => {
  const CE = (typeof window !== "undefined" && window.CustomEvent) || CustomEvent;
  window.dispatchEvent(new CE(CHANGED_EVENT, { detail: { ...snapshot } }));
};
const sameValue = (left, right) => JSON.stringify(left) === JSON.stringify(right);

const unsupportedOverrideBridges = new WeakSet();
let lastLoggedStatusError = "";
let lastLoggedRemoteError = "";
let primaryPortForwardHostCount = 0;

async function refreshState(bridgeOverride = null) {
  if (bridgeOverride && unsupportedOverrideBridges.has(bridgeOverride)) return undefined;
  const bridge = bridgeOverride || api();
  const wantsRemote = Boolean(bridge && typeof bridge.remoteList === "function");
  if (!wantsRemote || refreshFlightHasRemote) {
    if (refreshFlight) return refreshFlight;
  } else if (refreshFlight) {
    await refreshFlight.catch(() => undefined);
    if (refreshFlightHasRemote && refreshFlight) return refreshFlight;
  }
  if (!bridge || typeof bridge.status !== "function") {
    const next = { status: null, remote: [], remoteKnown: false, remoteError: "", message: "此版本 Desktop 不支持端口转发", loading: false };
    if (!sameValue(snapshot, next)) { Object.assign(snapshot, next); emit(); }
    return undefined;
  }
  if ((snapshot.status === null || (wantsRemote && !snapshot.remoteKnown && !snapshot.remoteError)) && !snapshot.loading) {
    snapshot.loading = true;
    emit();
  }
  const statusPromise = Promise.resolve()
    .then(() => bridge.status())
    .catch((err) => {
      const msg = String(err?.message || err || "");
      if (bridgeOverride && isMissingIpcHandlerError(err, "aux:")) {
        unsupportedOverrideBridges.add(bridgeOverride);
        return { ok: false, error: "ipc_missing_handler", message: msg || "当前运行的主进程版本较旧" };
      }
      if (msg !== lastLoggedStatusError) {
        lastLoggedStatusError = msg;
        console.error("[CocoderPorts] status refresh failed:", err);
      }
      return { ok: false, error: "ipc_error", message: msg || "读取端口转发状态失败" };
    });
  const remotePromise = wantsRemote
    ? Promise.resolve().then(() => bridge.remoteList()).catch((err) => {
        if (isMissingIpcHandlerError(err)) return { ok: false, skipped: true };
        const msg = String(err?.message || err || "");
        if (msg !== lastLoggedRemoteError) {
          lastLoggedRemoteError = msg;
          console.error("[CocoderPorts] remoteList refresh failed:", err);
        }
        return { ok: false, skipped: false, error: "ipc_error", message: msg };
      })
    : Promise.resolve({ ok: false, skipped: true });
  refreshFlightHasRemote = wantsRemote;
  refreshFlight = Promise.all([statusPromise, remotePromise]).then(([status, remote]) => {
    if (status?.ok) {
      lastLoggedStatusError = "";
    } else if (status && status.error !== "ipc_missing_handler" && status.error !== "ipc_error" && status.error !== "unavailable") {
      const errKey = String(status.message || status.error || "status_error");
      if (errKey !== lastLoggedStatusError) {
        lastLoggedStatusError = errKey;
        console.error("[CocoderPorts] status returned failure:", status);
      }
    }
    if (remote?.ok) {
      lastLoggedRemoteError = "";
    }
    const remoteKnown = Boolean(remote?.skipped ? snapshot.remoteKnown : (remote?.ok && Array.isArray(remote.result)));
    const remoteError = remote?.ok && Array.isArray(remote.result)
      ? ""
      : (remote?.skipped
          ? (remoteKnown ? "" : (bridgeOverride ? snapshot.remoteError : (snapshot.remoteError || "unavailable")))
          : readableRemoteError(remote));
    const next = { status: status?.ok ? status.result : null,
      remote: remote?.ok && Array.isArray(remote.result) ? remote.result : (remote?.skipped ? snapshot.remote : []),
      remoteKnown: Boolean(remoteKnown),
      remoteError,
      message: status?.ok ? "" : (status?.message || "当前 Core 不支持端口转发"), loading: false };
    if (!sameValue(snapshot, next)) { Object.assign(snapshot, next); emit(); }
  }).catch((err) => {
    console.error("[CocoderPorts] refreshState unexpected error:", err);
    const next = { ...snapshot, status: null, message: String(err?.message || "当前 Core 不支持端口转发"), loading: false };
    if (!sameValue(snapshot, next)) { Object.assign(snapshot, next); emit(); }
  }).finally(() => {
    refreshFlight = null;
    refreshFlightHasRemote = false;
  });
  return refreshFlight;
}

export function openPortForwardDialog(detail = {}) {
  const payload = detail && typeof detail === "object" ? { ...detail, _handled: false } : { _handled: false };
  const CE = (typeof window !== "undefined" && window.CustomEvent) || CustomEvent;
  window.dispatchEvent(new CE(OPEN_EVENT, { detail: payload }));
  return Boolean(payload._handled);
}
export function usePortForwardState(enabled = true, portsBridge = null) {
  const [state, setState] = useState(() => ({ ...snapshot }));
  useEffect(() => {
    if (!enabled) return undefined;
    const syncFromSnapshot = () => {
      setState((current) => (sameValue(current, snapshot) ? current : { ...snapshot }));
    };
    const changed = (event) => {
      const detail = event?.detail;
      if (detail) setState((current) => (sameValue(current, detail) ? current : detail));
    };
    const refresh = () => { void refreshState(portsBridge); };
    syncFromSnapshot();
    window.addEventListener(CHANGED_EVENT, changed);
    window.addEventListener("focus", refresh);
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => {
      window.removeEventListener(CHANGED_EVENT, changed);
      window.removeEventListener("focus", refresh);
      clearInterval(timer);
    };
  }, [enabled, portsBridge]);
  return state;
}
export const portForwardCount = (status) => (status?.exports?.length || 0) + (status?.imports?.length || 0);

export function CocoderPortIndicator({
  visible = true,
  className = "",
  showAllDevices = false,
  portsBridge = null,
  onOpenDialog = null,
}) {
  const { status } = usePortForwardState(visible, portsBridge);
  const count = portForwardCount(status);
  if (!visible || !count) return null;
  const handleClick = typeof onOpenDialog === "function"
    ? () => onOpenDialog({ showAllDevices })
    : () => openPortForwardDialog({ showAllDevices });
  return <button type="button" className={`port-forward-indicator ${className}`.trim()}
    aria-label={`端口转发，${count} 项`} title={`端口转发 · ${count} 项`} onClick={handleClick}>
    <Cable size={15}/><span className="port-forward-indicator__badge">{count}</span>
  </button>;
}

const deviceIdOf = (row) => String(row?.deviceId || row?.device_id || "").trim();
const unique = (items) => [...new Set(items.map(String).map((v) => v.trim()).filter(Boolean))];
const emptyRemoteState = { deviceId: "", status: null, loading: false, error: "" };
const emptyLiveDevicesState = { sessionKey: "", devices: null, loading: false, error: "" };
const DEVICES_POLL_INTERVAL_MS = 5000;
const FALLBACK_PROBE_CONCURRENCY = 2;
const countRemoteListByDevice = (rows) => {
  const counts = new Map();
  if (!Array.isArray(rows)) return counts;
  rows.forEach((row) => {
    const id = String(row?.device_id || "").trim();
    if (id) counts.set(id, (counts.get(id) || 0) + 1);
  });
  return counts;
};
const readableRemoteError = (result) => {
  const raw = result?.message ?? result?.error;
  const text = raw == null ? "" : String(raw).trim();
  if (!text || text.toLowerCase() === "none" || text.toLowerCase() === "null") return "暂时无法读取此设备的端口转发状态";
  if (text === "device_not_found") return "设备当前不可用或未在线";
  if (text === "control_timeout") return "设备响应超时，请稍后重试";
  if (text === "local_port_in_use") return "本机端口已被占用，请使用建议端口或填写其他端口";
  if (text === "no_available_local_port") return "从该端口到 65535 没有可用的本机端口";
  if (text === "port_check_denied") return "没有权限检查本机端口是否可用";
  if (text === "port_check_failed") return "无法检查本机端口是否可用";
  return text;
};
const listenerLabel = (value) => value === "listening" ? "正在监听" : value === "not_listening" ? "未监听" : "无法确认";

export default function PortForwardDialogHost({
  visible,
  session = null,
  devices = [],
  roots = [],
  localDeviceId = "",
  fallbackOnly = false,
  onBeforeOpen = null,
  listDevices = cocoderListDevices,
}) {
  const [open, setOpen] = useState(false), [showAll, setShowAll] = useState(false);
  const [initialIds, setInitialIds] = useState([]), [selected, setSelected] = useState("");
  const [deviceQuery, setDeviceQuery] = useState("");
  const [pinnedDeviceIds, setPinnedDeviceIds] = useState(() => readPinnedDeviceIds());
  const [dragState, setDragState] = useState(null);
  const [adding, setAdding] = useState(false), [sourcePort, setSourcePort] = useState(""), [targetPort, setTargetPort] = useState("");
  const [suggestedPort, setSuggestedPort] = useState(""), [formError, setFormError] = useState("");
  const suggestionRequest = useRef(0);
  const [remoteState, setRemoteState] = useState(emptyRemoteState);
  const remoteRequest = useRef(0);
  const [probedCounts, setProbedCounts] = useState({});
  const [probeEpoch, setProbeEpoch] = useState(0);
  const probedCountsRef = useRef(probedCounts);
  probedCountsRef.current = probedCounts;
  const probeGenerationRef = useRef(0);
  const probeActiveIdsRef = useRef(new Set());
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const tabsRef = useRef(null);
  const pinItemRefs = useRef(new Map());
  const dragSessionRef = useRef(null);
  const dragCleanupRef = useRef(null);
  const suppressTabClickRef = useRef(false);
  const suppressClickTimerRef = useRef(null);
  const pinnedIdsRef = useRef(pinnedDeviceIds);
  pinnedIdsRef.current = pinnedDeviceIds;
  const [busy, setBusy] = useState(false);
  const hasSession = Boolean(
    session && String(session.server_base_url || "").trim() && String(session.access_token || "").trim(),
  );
  const sessionKey = hasSession
    ? `${String(session.server_base_url).trim()}|${String(session.access_token).trim()}|${String(session.user_id || "").trim()}`
    : "";
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const [liveDevicesState, setLiveDevicesState] = useState(emptyLiveDevicesState);
  const devicesRequest = useRef(0);
  const devicesAbortRef = useRef(null);
  useEscClaim(visible && open);
  useBrowserOcclusionClaim(visible && open);
  const state = usePortForwardState(visible && open);
  useEffect(() => {
    devicesRequest.current += 1;
    if (devicesAbortRef.current) {
      try { devicesAbortRef.current.abort(); } catch (_e) {}
      devicesAbortRef.current = null;
    }
    setLiveDevicesState(emptyLiveDevicesState);
    probeGenerationRef.current += 1;
    probeActiveIdsRef.current.clear();
    setProbedCounts({});
  }, [sessionKey]);
  const refreshDevices = useCallback(async () => {
    const activeSession = sessionRef.current;
    if (!hasSession || !activeSession || typeof listDevices !== "function") return;
    const requestId = ++devicesRequest.current;
    if (devicesAbortRef.current) {
      try { devicesAbortRef.current.abort(); } catch (_e) {}
    }
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    devicesAbortRef.current = controller;
    setLiveDevicesState((current) => {
      const sameSession = current.sessionKey === sessionKey;
      const next = {
        sessionKey,
        devices: sameSession ? current.devices : null,
        loading: !sameSession || current.devices === null,
        error: sameSession ? current.error : "",
      };
      return sameValue(current, next) ? current : next;
    });
    try {
      const rows = await listDevices({ session: activeSession, signal: controller?.signal });
      if (requestId !== devicesRequest.current) return;
      if (!Array.isArray(rows)) {
        setLiveDevicesState((current) => {
          const sameSession = current.sessionKey === sessionKey;
          const hasLoaded = sameSession && Array.isArray(current.devices);
          const next = {
            sessionKey,
            devices: hasLoaded ? current.devices : null,
            loading: false,
            error: hasLoaded ? "" : "暂时无法读取在线设备列表",
          };
          return sameValue(current, next) ? current : next;
        });
        return;
      }
      setLiveDevicesState((current) => {
        const next = { sessionKey, devices: rows, loading: false, error: "" };
        return sameValue(current, next) ? current : next;
      });
    } catch (error) {
      if (requestId !== devicesRequest.current || error?.name === "AbortError") return;
      setLiveDevicesState((current) => {
        const sameSession = current.sessionKey === sessionKey;
        const hasLoaded = sameSession && Array.isArray(current.devices);
        const next = {
          sessionKey,
          devices: hasLoaded ? current.devices : null,
          loading: false,
          error: hasLoaded ? "" : (readableRemoteError({ message: error?.message }) || "暂时无法读取在线设备列表"),
        };
        return sameValue(current, next) ? current : next;
      });
    } finally {
      if (devicesAbortRef.current === controller) devicesAbortRef.current = null;
    }
  }, [hasSession, sessionKey, listDevices]);
  useEffect(() => {
    if (!visible || !open || !hasSession) {
      devicesRequest.current += 1;
      if (devicesAbortRef.current) {
        try { devicesAbortRef.current.abort(); } catch (_e) {}
        devicesAbortRef.current = null;
      }
      return undefined;
    }
    const refresh = () => { void refreshDevices(); };
    refresh();
    window.addEventListener("focus", refresh);
    const timer = setInterval(refresh, DEVICES_POLL_INTERVAL_MS);
    return () => {
      devicesRequest.current += 1;
      if (devicesAbortRef.current) {
        try { devicesAbortRef.current.abort(); } catch (_e) {}
        devicesAbortRef.current = null;
      }
      window.removeEventListener("focus", refresh);
      clearInterval(timer);
    };
  }, [visible, open, hasSession, refreshDevices]);
  const hasLiveDevices = hasSession && liveDevicesState.sessionKey === sessionKey && Array.isArray(liveDevicesState.devices);
  const effectiveDevices = hasLiveDevices ? liveDevicesState.devices : (Array.isArray(devices) ? devices : []);
  const allDevices = useMemo(() => {
    const rows = effectiveDevices.map((d) => ({ id: deviceIdOf(d), name: d.name || d.device_name || deviceIdOf(d), online: d.online !== false }))
      .filter((d) => d.id && d.id !== localDeviceId && d.online);
    return rows;
  }, [effectiveDevices, localDeviceId]);
  const rootIds = useMemo(() => unique(roots.map(deviceIdOf)).filter((id) => id !== localDeviceId), [roots, localDeviceId]);
  const primaryIds = initialIds.length ? initialIds : rootIds;
  const shown = useMemo(() => (showAll || !primaryIds.length ? allDevices : allDevices.filter((d) => primaryIds.includes(d.id))), [showAll, primaryIds, allDevices]);
  const cachedRemoteCounts = useMemo(
    () => (state.remoteKnown ? countRemoteListByDevice(state.remote) : null),
    [state.remote, state.remoteKnown],
  );
  const getDeviceForwardInfo = useCallback((deviceId) => {
    if (remoteState.deviceId === deviceId && remoteState.status) {
      return { known: true, count: remoteState.status.exports?.length || 0, state: "known" };
    }
    if (cachedRemoteCounts) {
      return { known: true, count: cachedRemoteCounts.get(deviceId) || 0, state: "known" };
    }
    const probed = probedCounts[deviceId];
    if (probed) {
      if (probed.status === "known") return { known: true, count: probed.count, state: "known" };
      if (probed.status === "loading") return { known: false, count: null, state: "loading" };
      return { known: false, count: null, state: "unknown" };
    }
    if (remoteState.deviceId === deviceId && remoteState.loading) {
      return { known: false, count: null, state: "loading" };
    }
    if (remoteState.deviceId === deviceId && remoteState.error) {
      return { known: false, count: null, state: "unknown" };
    }
    return { known: false, count: null, state: state.loading ? "loading" : "unknown" };
  }, [remoteState.deviceId, remoteState.status, remoteState.loading, remoteState.error, cachedRemoteCounts, probedCounts, state.loading]);
  const getDeviceForwardCount = useCallback((deviceId) => {
    const info = getDeviceForwardInfo(deviceId);
    return info.known ? info.count : null;
  }, [getDeviceForwardInfo]);
  const orderedShown = useMemo(
    () => sortPortForwardDevices(shown, pinnedDeviceIds, getDeviceForwardCount),
    [shown, pinnedDeviceIds, getDeviceForwardCount],
  );
  const normalizedQuery = deviceQuery.trim().toLowerCase();
  const filteredShown = useMemo(
    () => (normalizedQuery ? orderedShown.filter((d) => d.name.toLowerCase().includes(normalizedQuery)) : orderedShown),
    [orderedShown, normalizedQuery],
  );
  const pinnedSet = useMemo(() => new Set(pinnedDeviceIds), [pinnedDeviceIds]);
  const visiblePinnedIds = useMemo(
    () => filteredShown.filter((d) => pinnedSet.has(d.id)).map((d) => d.id),
    [filteredShown, pinnedSet],
  );
  const visiblePinnedIdsRef = useRef(visiblePinnedIds);
  visiblePinnedIdsRef.current = visiblePinnedIds;
  const lastVisiblePinnedId = visiblePinnedIds.length ? visiblePinnedIds[visiblePinnedIds.length - 1] : "";
  const hasVisibleUnpinned = useMemo(
    () => filteredShown.some((d) => !pinnedSet.has(d.id)),
    [filteredShown, pinnedSet],
  );
  const hasMore = !showAll && allDevices.some((d) => !shown.some((s) => s.id === d.id));
  const selectedDevice = useMemo(
    () => shown.find((d) => d.id === selected) || allDevices.find((d) => d.id === selected) || null,
    [shown, allDevices, selected],
  );
  useEffect(() => subscribePinnedDeviceIds((next) => {
    setPinnedDeviceIds((current) => (sameDeviceIdList(current, next) ? current : next));
  }), []);
  useEffect(() => {
    if (!open) {
      dragCleanupRef.current?.();
      probeGenerationRef.current += 1;
      probeActiveIdsRef.current.clear();
      return;
    }
    const latest = readPinnedDeviceIds();
    setPinnedDeviceIds((current) => (sameDeviceIdList(current, latest) ? current : latest));
  }, [open]);
  // 当全局 remote_ls 不可用或失败时，按并发上限 2 分批探测可见在线设备（优先置顶项、跳过已选中项），
  // 单设备慢或离线不阻塞其余设备，关闭弹窗或 remote_ls 恢复时立即取消后续队列。
  const shownIdsKey = useMemo(() => shown.map((d) => d.id).join("\0"), [shown]);
  useEffect(() => {
    if (!visible || !open || state.remoteKnown || snapshot.remoteKnown || state.loading || snapshot.loading || !state.remoteError) {
      if (state.remoteKnown || snapshot.remoteKnown) {
        probeGenerationRef.current += 1;
        probeActiveIdsRef.current.clear();
      }
      return undefined;
    }
    const bridge = api();
    if (!bridge || typeof bridge.deviceStatus !== "function") return undefined;

    const availableSlots = Math.max(0, FALLBACK_PROBE_CONCURRENCY - probeActiveIdsRef.current.size);
    if (availableSlots <= 0) return undefined;

    const pinnedOrder = new Map(pinnedIdsRef.current.map((id, idx) => [id, idx]));
    const candidates = shown
      .map((d) => d.id)
      .filter((id) => id && id !== localDeviceId && id !== selectedRef.current)
      .filter((id) => !probedCountsRef.current[id] && !probeActiveIdsRef.current.has(id));
    if (!candidates.length) return undefined;

    candidates.sort((left, right) => {
      const lp = pinnedOrder.has(left) ? pinnedOrder.get(left) : Number.MAX_SAFE_INTEGER;
      const rp = pinnedOrder.has(right) ? pinnedOrder.get(right) : Number.MAX_SAFE_INTEGER;
      return lp - rp;
    });

    const generation = probeGenerationRef.current;
    let cursor = 0;
    const runWorker = async () => {
      while (generation === probeGenerationRef.current) {
        if (probeActiveIdsRef.current.size >= FALLBACK_PROBE_CONCURRENCY) break;
        const deviceId = candidates[cursor];
        cursor += 1;
        if (!deviceId) break;
        if (probeActiveIdsRef.current.has(deviceId) || probedCountsRef.current[deviceId]) continue;
        probeActiveIdsRef.current.add(deviceId);
        setProbedCounts((current) => (
          current[deviceId] ? current : { ...current, [deviceId]: { status: "loading", count: null } }
        ));
        let result;
        try {
          result = await bridge.deviceStatus({ device_id: deviceId });
        } catch (error) {
          result = { ok: false, message: error?.message };
        } finally {
          probeActiveIdsRef.current.delete(deviceId);
        }
        if (generation !== probeGenerationRef.current) return;
        if (result?.ok && result.result && typeof result.result === "object") {
          const count = Array.isArray(result.result.exports) ? result.result.exports.length : 0;
          setProbedCounts((current) => {
            const prev = current[deviceId];
            if (prev?.status === "known" && prev.count === count) return current;
            return { ...current, [deviceId]: { status: "known", count } };
          });
        } else {
          setProbedCounts((current) => {
            const prev = current[deviceId];
            if (prev?.status === "unknown") return current;
            return { ...current, [deviceId]: { status: "unknown", count: null } };
          });
        }
      }
    };

    const workerCount = Math.min(availableSlots, candidates.length);
    for (let i = 0; i < workerCount; i += 1) {
      void runWorker();
    }
    return undefined;
  }, [visible, open, state.remoteKnown, state.loading, state.remoteError, shownIdsKey, localDeviceId, probeEpoch]);
  useEffect(() => () => {
    dragCleanupRef.current?.();
    if (suppressClickTimerRef.current != null) {
      clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
  }, []);
  const handleTogglePin = useCallback((deviceId) => {
    const next = togglePinnedDevice(pinnedIdsRef.current, deviceId);
    if (sameDeviceIdList(next, pinnedIdsRef.current)) return;
    setPinnedDeviceIds(writePinnedDeviceIds(next));
  }, []);
  const handleMovePinned = useCallback((deviceId, delta) => {
    const next = moveVisiblePinnedDevice(pinnedIdsRef.current, visiblePinnedIdsRef.current, deviceId, delta);
    if (sameDeviceIdList(next, pinnedIdsRef.current)) return;
    setPinnedDeviceIds(writePinnedDeviceIds(next));
  }, []);
  const beginPinDrag = useCallback((event, deviceId) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (event.target?.closest?.(".port-forward-pin-btn")) return;
    if (visiblePinnedIdsRef.current.length < 2) return;
    dragCleanupRef.current?.();

    const session = {
      id: deviceId,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
      targetId: "",
      position: "before",
    };
    dragSessionRef.current = session;
    const prevUserSelect = typeof document !== "undefined" ? document.body.style.userSelect : "";

    const computeDropTarget = (clientY) => {
      const others = visiblePinnedIdsRef.current.filter((id) => id !== session.id);
      if (!others.length) return { targetId: "", position: "before" };
      for (const otherId of others) {
        const el = pinItemRefs.current.get(otherId);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (clientY < rect.top + rect.height / 2) {
          return { targetId: otherId, position: "before" };
        }
      }
      return { targetId: others[others.length - 1], position: "after" };
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerCancel, true);
      if (typeof document !== "undefined") {
        document.body.style.userSelect = prevUserSelect;
      }
      if (dragSessionRef.current === session) dragSessionRef.current = null;
      if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
      setDragState(null);
    };

    const markSuppressClick = () => {
      suppressTabClickRef.current = true;
      if (suppressClickTimerRef.current != null) clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = setTimeout(() => {
        suppressTabClickRef.current = false;
        suppressClickTimerRef.current = null;
      }, 0);
    };

    const onPointerMove = (moveEvent) => {
      if (session.pointerId != null && moveEvent.pointerId != null && moveEvent.pointerId !== session.pointerId) return;
      if (!session.active) {
        const dist = Math.hypot(moveEvent.clientX - session.startX, moveEvent.clientY - session.startY);
        if (dist < 5) return;
        session.active = true;
        if (typeof document !== "undefined") {
          document.body.style.userSelect = "none";
        }
      }
      moveEvent.preventDefault();
      const { targetId, position } = computeDropTarget(moveEvent.clientY);
      if (session.targetId !== targetId || session.position !== position) {
        session.targetId = targetId;
        session.position = position;
        setDragState({ draggedId: session.id, targetId, position });
      } else {
        setDragState((current) => (current ? current : { draggedId: session.id, targetId, position }));
      }
    };

    const onPointerUp = (upEvent) => {
      if (session.pointerId != null && upEvent.pointerId != null && upEvent.pointerId !== session.pointerId) return;
      const wasActive = session.active;
      const { targetId, position } = session;
      cleanup();
      if (!wasActive) return;
      markSuppressClick();
      if (targetId) {
        const next = reorderVisiblePinnedDevices(
          pinnedIdsRef.current,
          visiblePinnedIdsRef.current,
          session.id,
          targetId,
          position,
        );
        if (!sameDeviceIdList(next, pinnedIdsRef.current)) {
          setPinnedDeviceIds(writePinnedDeviceIds(next));
        }
      }
    };

    const onPointerCancel = (cancelEvent) => {
      if (session.pointerId != null && cancelEvent.pointerId != null && cancelEvent.pointerId !== session.pointerId) return;
      const wasActive = session.active;
      cleanup();
      if (wasActive) markSuppressClick();
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerCancel, true);
  }, []);
  const onTabsWheel = useCallback((event) => {
    const tabs = tabsRef.current;
    if (!tabs || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    const max = tabs.scrollWidth - tabs.clientWidth;
    if (max <= 0) return;
    const next = Math.max(0, Math.min(max, tabs.scrollLeft + event.deltaY));
    if (next === tabs.scrollLeft) return;
    event.preventDefault();
    tabs.scrollLeft = next;
  }, []);
  useEffect(() => {
    const tabs = tabsRef.current;
    if (!open || !tabs) return undefined;
    tabs.addEventListener("wheel", onTabsWheel, { passive: false });
    return () => tabs.removeEventListener("wheel", onTabsWheel);
  }, [open, onTabsWheel]);
  useEffect(() => {
    const tabs = tabsRef.current;
    if (!open || !tabs || !selected) return;
    const active = tabs.querySelector('[role="tab"][aria-selected="true"]');
    if (active && typeof active.scrollIntoView === "function") {
      try { active.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (_e) {}
    }
  }, [open, selected, showAll]);
  useEffect(() => {
    if (!visible || fallbackOnly) return undefined;
    primaryPortForwardHostCount += 1;
    return () => {
      primaryPortForwardHostCount = Math.max(0, primaryPortForwardHostCount - 1);
    };
  }, [visible, fallbackOnly]);
  useEffect(() => {
    if (!visible) return undefined;
    const handler = (event) => {
      if (fallbackOnly && primaryPortForwardHostCount > 0) return;
      if (event.detail && typeof event.detail === "object") event.detail._handled = true;
      if (typeof onBeforeOpen === "function") {
        try { onBeforeOpen(); } catch (_e) {}
      }
      const ids = unique(event.detail?.initialDeviceIds || []).filter((id) => id !== localDeviceId);
      const nextShowAll = Boolean(event.detail?.showAllDevices);
      const nextPrimary = ids.length ? ids : rootIds;
      const nextVisible = nextShowAll || !nextPrimary.length
        ? allDevices
        : allDevices.filter((d) => nextPrimary.includes(d.id));
      const snapCounts = snapshot.remoteKnown ? countRemoteListByDevice(snapshot.remote) : null;
      const countForOpen = (deviceId) => {
        if (snapCounts) return snapCounts.get(deviceId) || 0;
        const probed = probedCountsRef.current[deviceId];
        return probed?.status === "known" ? probed.count : null;
      };
      const nextOrdered = sortPortForwardDevices(nextVisible, readPinnedDeviceIds(), countForOpen);
      probeGenerationRef.current += 1;
      probeActiveIdsRef.current.clear();
      setProbedCounts({});
      setProbeEpoch((n) => n + 1);
      setInitialIds(ids); setShowAll(nextShowAll);
      setSelected(ids[0] || (!nextShowAll ? rootIds[0] : "") || nextOrdered[0]?.id || allDevices[0]?.id || "");
      setDeviceQuery(""); setAdding(false); setOpen(true);
    };
    window.addEventListener(OPEN_EVENT, handler); return () => window.removeEventListener(OPEN_EVENT, handler);
  }, [visible, fallbackOnly, onBeforeOpen, rootIds, localDeviceId, allDevices]);
  useEffect(() => {
    if (!visible) return undefined;
    return api()?.onOpenRequested?.(() => {
      if (fallbackOnly && primaryPortForwardHostCount > 0) return;
      openPortForwardDialog({ showAllDevices: true });
    });
  }, [visible, fallbackOnly]);
  useEffect(() => {
    if (!visible || !open) return undefined;
    const closeOnEscape = (event) => {
      if (event.key !== "Escape") return;
      if (dragSessionRef.current?.active) {
        event.preventDefault();
        dragCleanupRef.current?.();
        return;
      }
      setOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [visible, open]);
  useEffect(() => {
    if (!open || shown.some((d) => d.id === selected)) return;
    const preferred = primaryIds.find((id) => shown.some((d) => d.id === id));
    setSelected(preferred || orderedShown[0]?.id || "");
  }, [open, shown, orderedShown, selected, primaryIds]);
  useEffect(() => {
    setAdding(false); setSourcePort(""); setTargetPort(""); setSuggestedPort(""); setFormError("");
    suggestionRequest.current += 1;
  }, [selected]);
  useEffect(() => {
    const source = Number(sourcePort);
    const requestId = ++suggestionRequest.current;
    setSuggestedPort(""); setFormError("");
    if (!adding || !Number.isInteger(source) || source < 1024 || source > 65535) return undefined;
    const timer = setTimeout(async () => {
      let result;
      try { result = await api()?.suggestLocalPort?.({ source_port: source }); }
      catch (error) { result = { ok: false, message: error?.message }; }
      if (requestId !== suggestionRequest.current) return;
      if (result?.ok && Number.isInteger(result.result?.local_port)) setSuggestedPort(String(result.result.local_port));
      else setFormError(readableRemoteError(result));
    }, 150);
    return () => clearTimeout(timer);
  }, [adding, sourcePort]);
  const local = Boolean(localDeviceId) && selected === localDeviceId;
  const refreshRemote = useCallback(async (deviceId, { clear = false } = {}) => {
    const requestId = ++remoteRequest.current;
    if (!deviceId || deviceId === localDeviceId) { setRemoteState(emptyRemoteState); return; }
    setRemoteState((current) => {
      const status = clear || current.deviceId !== deviceId ? null : current.status;
      const next = { deviceId, status, loading: status === null, error: "" };
      return sameValue(current, next) ? current : next;
    });
    let result;
    try {
      result = await api()?.deviceStatus?.({ device_id: deviceId });
    } catch (error) {
      result = { ok: false, message: error?.message };
    }
    if (requestId !== remoteRequest.current) return;
    if (result?.ok) {
      const status = result.result && typeof result.result === "object" ? result.result : { exports: [], imports: [] };
      const count = Array.isArray(status.exports) ? status.exports.length : 0;
      setProbedCounts((current) => {
        const prev = current[deviceId];
        if (prev?.status === "known" && prev.count === count) return current;
        return { ...current, [deviceId]: { status: "known", count } };
      });
      setRemoteState((current) => {
        const next = { deviceId, status, loading: false, error: "" };
        return sameValue(current, next) ? current : next;
      });
    } else {
      setProbedCounts((current) => {
        const prev = current[deviceId];
        if (prev?.status === "unknown") return current;
        return { ...current, [deviceId]: { status: "unknown", count: null } };
      });
      setRemoteState((current) => ({ deviceId, status: current.deviceId === deviceId ? current.status : null,
        loading: false, error: readableRemoteError(result) }));
    }
  }, [localDeviceId]);
  useEffect(() => {
    if (!visible || !open || local || !selected) { remoteRequest.current += 1; setRemoteState(emptyRemoteState); return undefined; }
    void refreshRemote(selected, { clear: true });
    const timer = setInterval(() => void refreshRemote(selected), 5000);
    return () => { clearInterval(timer); remoteRequest.current += 1; };
  }, [visible, open, local, selected, refreshRemote]);
  const remoteStatus = remoteState.deviceId === selected ? remoteState.status : null;
  const rows = local ? [...(state.status?.exports || []).map((r) => ({ ...r, kind: "export" })), ...(state.status?.imports || []).map((r) => ({ ...r, kind: "import" }))]
    : [...(Array.isArray(remoteStatus?.exports) ? remoteStatus.exports : state.remote.filter((r) => String(r.device_id || "") === selected))].map((r) => ({ ...r, kind: "remote" }));
  const localImports = state.status?.imports || [];
  const deviceName = (id) => allDevices.find((device) => device.id === id)?.name || id || "未知设备";
  const act = useCallback(async (fn) => { setBusy(true); try { const result = await fn(); if (!result?.ok) snapshot.message = result?.message || result?.error || "操作失败"; await refreshState(); if (!local) await refreshRemote(selected); } finally { setBusy(false); } }, [local, refreshRemote, selected]);
  const createForward = useCallback(async () => {
    const deviceId = selected, source = Number(sourcePort), target = Number(targetPort || suggestedPort);
    if (!deviceId || !Number.isInteger(source) || source < 1024 || source > 65535 || !Number.isInteger(target) || target < 1024 || target > 65535) {
      setFormError("端口必须是 1024–65535 的整数"); return;
    }
    setBusy(true); setFormError("");
    let exported, cleanupAttempted = false;
    try {
      exported = await api()?.deviceExport?.({ device_id: deviceId, port: source, name: "" });
      if (!exported?.ok || !exported.result?.export) throw new Error(readableRemoteError(exported));
      const imported = await api()?.importPort?.({ export: exported.result.export, local_port: target });
      if (!imported?.ok) {
        cleanupAttempted = true;
        let cleanup;
        try { cleanup = await api()?.deviceStop?.({ device_id: deviceId, id: exported.result.export }); }
        catch { cleanup = null; }
        const detail = readableRemoteError(imported);
        if (!cleanup?.ok) throw new Error(`${detail}；远端导出撤销失败，请刷新后手动撤销`);
        throw new Error(detail);
      }
      if (selectedRef.current === deviceId) {
        setSourcePort(""); setTargetPort(""); setSuggestedPort(""); setAdding(false);
      }
    } catch (error) {
      let detail = error?.message || "创建端口转发失败";
      if (exported?.result?.export && !cleanupAttempted) {
        const cleanup = await api()?.deviceStop?.({ device_id: deviceId, id: exported.result.export }).catch(() => null);
        if (!cleanup?.ok) detail += "；远端导出撤销失败，请刷新后手动撤销";
      }
      if (selectedRef.current === deviceId) setFormError(detail);
    } finally {
      await refreshState().catch(() => undefined);
      if (selectedRef.current === deviceId) await refreshRemote(deviceId);
      setBusy(false);
    }
  }, [refreshRemote, selected, sourcePort, suggestedPort, targetPort]);
  if (!visible || !open) return null;
  const isRefreshing = state.loading || busy || liveDevicesState.loading || (!local && remoteState.loading);
  const showDeviceRail = shown.length > 0 || hasMore;
  const showDeviceSearch = shown.length >= 5 || Boolean(deviceQuery);
  const footerSummary = allDevices.length > 0
    ? `${hasMore ? `已筛选 ${shown.length} / ${allDevices.length}` : `${allDevices.length}`} 台在线设备${localImports.length > 0 ? ` · 本机已连接 ${localImports.length} 项` : ""}`
    : (liveDevicesState.loading ? "" : "暂无其他在线设备");
  return createPortal(<div className="cocoder-add-backdrop port-forward-backdrop" {...backdropDismiss(() => setOpen(false))}>
    <section className="cocoder-add-modal port-forward-dialog" role="dialog" aria-modal="true" aria-label="端口转发">
      <header className="cocoder-add-header port-forward-header">
        <div className="port-forward-header-copy">
          <h2 className="cocoder-add-title">端口转发</h2>
          <p>设备级配置，不绑定当前根目录</p>
        </div>
        <button type="button" className="cocoder-add-close" onClick={() => setOpen(false)} aria-label="关闭" title="关闭"><X size={16}/></button>
      </header>
      <div className={`port-forward-layout${showDeviceRail ? "" : " is-single-pane"}`}>
        {showDeviceRail ? <aside className="port-forward-sidebar" aria-label="在线设备">
          {showDeviceSearch ? <div className="port-forward-device-search">
            <Search size={13} className="port-forward-device-search-icon" aria-hidden="true"/>
            <input
              type="text"
              className="port-forward-device-search-input"
              aria-label="筛选设备"
              value={deviceQuery}
              onChange={(e) => setDeviceQuery(e.target.value)}
              placeholder="筛选设备…"
            />
            {deviceQuery ? <button type="button" className="port-forward-device-search-clear" aria-label="清空设备筛选" onClick={() => setDeviceQuery("")}><X size={12}/></button> : null}
          </div> : null}
          <div className="port-forward-tabs" role="tablist" aria-label="设备列表" ref={tabsRef}>
            {filteredShown.map((d) => {
              const forwardInfo = getDeviceForwardInfo(d.id);
              const count = forwardInfo.known ? forwardInfo.count : 0;
              const isCountUnknown = !forwardInfo.known && forwardInfo.state === "unknown" && (
                Boolean(state.remoteError)
                || probedCounts[d.id]?.status === "unknown"
                || (remoteState.deviceId === d.id && Boolean(remoteState.error))
              );
              const isActive = selected === d.id;
              const isPinned = pinnedSet.has(d.id);
              const canDragPin = isPinned && visiblePinnedIds.length > 1;
              const isDragging = dragState?.draggedId === d.id;
              const isDropBefore = Boolean(dragState && dragState.targetId === d.id && dragState.position === "before");
              const isDropAfter = Boolean(dragState && dragState.targetId === d.id && dragState.position === "after");
              const showPinDivider = isPinned && hasVisibleUnpinned && d.id === lastVisiblePinnedId;
              const pinTooltip = isPinned ? (canDragPin ? "取消置顶（拖拽可排序）" : "取消置顶") : "置顶设备";
              const onPinReorderKeyDown = (event) => {
                if (!canDragPin || !event.altKey) return;
                if (event.key === "ArrowUp") {
                  event.preventDefault();
                  handleMovePinned(d.id, -1);
                } else if (event.key === "ArrowDown") {
                  event.preventDefault();
                  handleMovePinned(d.id, 1);
                }
              };
              return <React.Fragment key={d.id}>
                <div
                  ref={(node) => {
                    if (node) pinItemRefs.current.set(d.id, node);
                    else pinItemRefs.current.delete(d.id);
                  }}
                  data-device-id={d.id}
                  data-pinned={isPinned ? "true" : undefined}
                  className={[
                    "port-forward-device-item",
                    isActive ? "is-active" : "",
                    isPinned ? "is-pinned" : "",
                    canDragPin ? "is-draggable" : "",
                    isDragging ? "is-dragging" : "",
                    isDropBefore ? "is-drop-before" : "",
                    isDropAfter ? "is-drop-after" : "",
                  ].filter(Boolean).join(" ")}
                  onPointerDown={canDragPin ? (event) => beginPinDrag(event, d.id) : undefined}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    title={d.name}
                    className={`port-forward-device-main${isActive ? " is-active" : ""}`}
                    onClick={() => {
                      if (suppressTabClickRef.current) {
                        suppressTabClickRef.current = false;
                        return;
                      }
                      setSelected(d.id);
                    }}
                    onKeyDown={onPinReorderKeyDown}
                  >
                    <span className="port-forward-tab-name">{d.name}</span>
                  </button>
                  <UsageHoverTooltip
                    content={pinTooltip}
                    placement="above"
                    align="end"
                    showDelayMs={0}
                    hideDelayMs={0}
                    viewportAware
                    openOnFocus
                    focusableChild
                    className="port-forward-pin-tooltip-trigger"
                    panelClassName="port-forward-stop-tooltip"
                  >
                    {({ describedBy }) => (
                      <button
                        type="button"
                        className={`port-forward-pin-btn${isPinned ? " is-pinned" : ""}`}
                        aria-label={isPinned ? `取消置顶 ${d.name}` : `置顶 ${d.name}`}
                        aria-pressed={isPinned}
                        aria-describedby={describedBy}
                        onClick={(event) => {
                          event.stopPropagation();
                          handleTogglePin(d.id);
                        }}
                        onKeyDown={onPinReorderKeyDown}
                      >
                        <Pin size={12} aria-hidden="true"/>
                      </button>
                    )}
                  </UsageHoverTooltip>
                  {count > 0 ? <span
                    className="port-forward-tab-count"
                    aria-label={`${count} 项端口转发`}
                    onClick={() => {
                      if (suppressTabClickRef.current) {
                        suppressTabClickRef.current = false;
                        return;
                      }
                      setSelected(d.id);
                    }}
                  ><Cable size={11} aria-hidden="true"/><b>{count}</b></span> : null}
                  {isCountUnknown ? <UsageHoverTooltip
                    content="暂无法确认转发数量"
                    placement="above"
                    align="end"
                    showDelayMs={0}
                    hideDelayMs={0}
                    viewportAware
                    openOnFocus
                    className="port-forward-unknown-tooltip-trigger"
                    panelClassName="port-forward-stop-tooltip"
                  >
                    <span className="port-forward-tab-unknown" aria-label="暂无法确认转发数量">?</span>
                  </UsageHoverTooltip> : null}
                </div>
                {showPinDivider ? <div className="port-forward-pin-divider" aria-hidden="true"/> : null}
              </React.Fragment>;
            })}
            {normalizedQuery && !filteredShown.length ? <div className="port-forward-device-empty">
              <span>未找到匹配设备</span>
              <button type="button" onClick={() => setDeviceQuery("")}>清空</button>
            </div> : null}
          </div>
          {hasMore ? <button className="port-forward-more" type="button" aria-label="显示其余所有执行端" onClick={() => setShowAll(true)}>
            <span>显示全部 ({allDevices.length})</span>
            <span className="port-forward-more-chevrons" aria-hidden="true"><ChevronRight size={13}/><ChevronRight size={13}/></span>
          </button> : null}
        </aside> : <div className="port-forward-tabs port-forward-tabs--empty" role="tablist" ref={tabsRef} hidden/>}
        <div className="port-forward-content">
          {selectedDevice ? <div className="port-forward-pane-head">
            <div className="port-forward-pane-device" title={`${selectedDevice.name}（在线）`}>
              <i className="port-forward-online-dot" aria-hidden="true"/>
              <span>{selectedDevice.name}</span>
            </div>
            {(!remoteState.loading || rows.length > 0) && rows.length > 0 ? <span className="port-forward-pane-count">{rows.length} 项转发</span> : null}
          </div> : null}
          <div className="port-forward-body">
            {state.message ? <p className="port-forward-message">{state.message}</p> : null}
            {rows.map((row) => {
              const id = row.import || row.export;
              const mapping = row.kind === "import" ? row : localImports.find((item) => item.export === row.export);
              const sourcePortNum = row.kind === "import" ? row.remote_port : row.port;
              const sourceDevice = row.kind === "import" ? deviceName(row.remote_device) : deviceName(local ? localDeviceId : selected);
              const sourceListener = row.kind === "import" ? "unknown" : row.source_listener;
              const sourceText = `${sourceDevice}:${sourcePortNum || "—"}`;
              return <div className="port-forward-row" key={`${row.kind}:${id}`} data-forward-id={id}>
                <div className="port-forward-route">
                  <div className="port-forward-route-line port-forward-route-source">
                    <span className="port-forward-field-label">源端口</span>
                    <strong className="port-forward-endpoint" title={sourceText}>
                      <span className="port-forward-host">{sourceDevice}</span>
                      <span className="port-forward-port">:{sourcePortNum || "—"}</span>
                    </strong>
                    <span className={`port-forward-listener is-${sourceListener || "unknown"}`} title={`源端监听状态：${listenerLabel(sourceListener)}`}>
                      <i aria-hidden="true"/>{listenerLabel(sourceListener)}
                    </span>
                  </div>
                  <div className="port-forward-route-line port-forward-route-local">
                    <b className="port-forward-field-label">本机端口</b>
                    <span className={`port-forward-local-addr${mapping?.local_port ? " is-connected" : ""}`}>
                      {mapping?.local_port ? `127.0.0.1:${mapping.local_port}` : "未连接"}
                    </span>
                  </div>
                </div>
                <div className="port-forward-actions">
                  {row.kind === "remote" ? <>
                    <button
                      type="button"
                      className={`port-forward-connect-btn${mapping ? " is-connected" : ""}`}
                      disabled={busy || Boolean(mapping)}
                      onClick={() => void act(() => api().importPort({ export: row.export }))}
                    >
                      {mapping ? "已连接" : "连接到本机"}
                    </button>
                    <UsageHoverTooltip
                      content="撤销远端转发"
                      placement="above"
                      align="end"
                      showDelayMs={0}
                      hideDelayMs={0}
                      viewportAware
                      openOnFocus
                      focusableChild
                      className="port-forward-stop-tooltip-trigger"
                      panelClassName="port-forward-stop-tooltip"
                    >
                      {({ describedBy }) => (
                        <button
                          type="button"
                          className="port-forward-icon"
                          disabled={busy}
                          aria-label="撤销远端转发"
                          aria-describedby={describedBy}
                          onClick={() => void act(() => api().deviceStop({ device_id: selected, id }))}
                        >
                          <Square size={12} aria-hidden="true"/>
                        </button>
                      )}
                    </UsageHoverTooltip>
                  </> : <UsageHoverTooltip
                    content="停止转发"
                    placement="above"
                    align="end"
                    showDelayMs={0}
                    hideDelayMs={0}
                    viewportAware
                    openOnFocus
                    focusableChild
                    className="port-forward-stop-tooltip-trigger"
                    panelClassName="port-forward-stop-tooltip"
                  >
                    {({ describedBy }) => (
                      <button
                        type="button"
                        className="port-forward-icon"
                        disabled={busy}
                        aria-label="停止转发"
                        aria-describedby={describedBy}
                        onClick={() => void act(() => api().stop({ id }))}
                      >
                        <Square size={12} aria-hidden="true"/>
                      </button>
                    )}
                  </UsageHoverTooltip>}
                </div>
              </div>;
            })}
            {!allDevices.length && liveDevicesState.error ? <p className="port-forward-message" role="alert">{liveDevicesState.error}</p> : null}
            {!allDevices.length && liveDevicesState.loading ? <p className="port-forward-loading" role="status">正在读取设备列表…</p> : null}
            {!local && remoteState.error ? <p className="port-forward-message" role="alert">{remoteState.error}</p> : null}
            {!local && remoteState.loading && !rows.length ? <p className="port-forward-loading" role="status">正在读取端口转发…</p> : null}
            {adding ? <div className="port-forward-form-wrap">
              <form className="port-forward-form" onSubmit={(e) => { e.preventDefault(); void createForward(); }}>
                <input aria-label="源机端口" inputMode="numeric" value={sourcePort} onChange={(e) => setSourcePort(e.target.value.replace(/\D/g, "").slice(0, 5))} placeholder="源机端口" autoFocus/>
                <ArrowRight className="port-forward-form-arrow" size={14} aria-hidden="true"/>
                <input aria-label="本机端口" inputMode="numeric" value={targetPort} onChange={(e) => setTargetPort(e.target.value.replace(/\D/g, "").slice(0, 5))} placeholder={suggestedPort || "本机端口"}/>
                <div className="port-forward-form-actions">
                  <button type="submit" className="port-forward-form-submit" disabled={busy || !sourcePort || !selected || (!targetPort && !suggestedPort)}>添加</button>
                  <button type="button" className="port-forward-form-cancel" disabled={busy} aria-label="取消添加" title="取消" onClick={() => { setAdding(false); setSourcePort(""); setTargetPort(""); setSuggestedPort(""); setFormError(""); }}><X size={13}/></button>
                </div>
              </form>
              {suggestedPort && !targetPort && !formError ? <p className="port-forward-form-hint">留空将使用建议本机端口 {suggestedPort}</p> : null}
              {formError ? <p className="port-forward-message" role="alert">{formError}</p> : null}
            </div> : <button type="button" className="port-forward-add" disabled={!selected} onClick={() => setAdding(true)}><Plus size={14}/>增加端口转发</button>}
          </div>
        </div>
      </div>
      <footer>
        <span className="port-forward-footer-meta">{footerSummary}</span>
        <button type="button" className="port-forward-refresh-btn" disabled={isRefreshing} onClick={() => {
          probeGenerationRef.current += 1;
          probeActiveIdsRef.current.clear();
          setProbedCounts({});
          setProbeEpoch((n) => n + 1);
          void refreshState();
          void refreshDevices();
          if (!local && selected) void refreshRemote(selected);
        }}>
          <RefreshCw size={13} className={isRefreshing ? "is-spinning" : ""}/>刷新
        </button>
      </footer>
    </section>
  </div>, document.body);
}
