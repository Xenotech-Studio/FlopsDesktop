import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Cable, ChevronRight, Plus, RefreshCw, Square, X } from "lucide-react";
import "./CocoderPorts.css";

const OPEN_EVENT = "flops:port-forward:open";
const CHANGED_EVENT = "flops:port-forward:changed";
const snapshot = { status: null, remote: [], message: "", loading: false };
const api = () => (typeof window !== "undefined" ? window.flopsCore?.ports : null);
const emit = () => window.dispatchEvent(new CustomEvent(CHANGED_EVENT, { detail: { ...snapshot } }));

async function refreshState() {
  const bridge = api();
  if (!bridge) {
    Object.assign(snapshot, { status: null, remote: [], message: "此版本 Desktop 不支持端口转发", loading: false }); emit(); return;
  }
  snapshot.loading = true; emit();
  const [status, remote] = await Promise.all([bridge.status(), bridge.remoteList()]);
  Object.assign(snapshot, { status: status?.ok ? status.result : null,
    remote: remote?.ok && Array.isArray(remote.result) ? remote.result : [],
    message: status?.ok ? "" : (status?.message || "当前 Core 不支持端口转发"), loading: false });
  emit();
}

export function openPortForwardDialog(detail = {}) {
  window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail }));
}
export function usePortForwardState(enabled = true) {
  const [state, setState] = useState({ ...snapshot });
  useEffect(() => {
    if (!enabled) return undefined;
    const changed = (event) => setState(event.detail);
    window.addEventListener(CHANGED_EVENT, changed); void refreshState();
    const timer = setInterval(refreshState, 5000);
    return () => { window.removeEventListener(CHANGED_EVENT, changed); clearInterval(timer); };
  }, [enabled]);
  return state;
}
export const portForwardCount = (status) => (status?.exports?.length || 0) + (status?.imports?.length || 0);

export function CocoderPortIndicator({ visible = true, className = "", showAllDevices = false }) {
  const { status } = usePortForwardState(visible);
  const count = portForwardCount(status);
  if (!visible || !count) return null;
  return <button type="button" className={`port-forward-indicator ${className}`.trim()}
    aria-label={`端口转发，${count} 项`} title={`端口转发 · ${count} 项`} onClick={() => openPortForwardDialog({ showAllDevices })}>
    <Cable size={15}/><span className="port-forward-indicator__badge">{count}</span>
  </button>;
}

const deviceIdOf = (row) => String(row?.deviceId || row?.device_id || "").trim();
const unique = (items) => [...new Set(items.map(String).map((v) => v.trim()).filter(Boolean))];

export default function PortForwardDialogHost({ visible, devices = [], roots = [], localDeviceId = "" }) {
  const [open, setOpen] = useState(false), [showAll, setShowAll] = useState(false);
  const [initialIds, setInitialIds] = useState([]), [selected, setSelected] = useState("");
  const [adding, setAdding] = useState(false), [port, setPort] = useState(""), [name, setName] = useState("");
  const [remoteStatus, setRemoteStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const state = usePortForwardState(visible && open);
  const allDevices = useMemo(() => {
    const rows = devices.map((d) => ({ id: deviceIdOf(d), name: d.name || d.device_name || deviceIdOf(d), online: d.online !== false })).filter((d) => d.id);
    if (localDeviceId && !rows.some((d) => d.id === localDeviceId)) rows.unshift({ id: localDeviceId, name: "本机", online: true });
    return rows;
  }, [devices, localDeviceId]);
  const rootIds = useMemo(() => unique(roots.map(deviceIdOf)), [roots]);
  const primaryIds = initialIds.length ? initialIds : rootIds;
  const shown = useMemo(() => (showAll || !primaryIds.length ? allDevices : allDevices.filter((d) => primaryIds.includes(d.id))), [showAll, primaryIds, allDevices]);
  const hasMore = !showAll && allDevices.some((d) => !shown.some((s) => s.id === d.id));
  useEffect(() => {
    if (!visible) return undefined;
    const handler = (event) => {
      const ids = unique(event.detail?.initialDeviceIds || []);
      setInitialIds(ids); setShowAll(Boolean(event.detail?.showAllDevices));
      setSelected(ids[0] || rootIds[0] || localDeviceId || allDevices[0]?.id || ""); setAdding(false); setOpen(true);
    };
    window.addEventListener(OPEN_EVENT, handler); return () => window.removeEventListener(OPEN_EVENT, handler);
  }, [visible, rootIds, localDeviceId, allDevices]);
  useEffect(() => {
    if (!visible) return undefined;
    return api()?.onOpenRequested?.(() => openPortForwardDialog({ showAllDevices: true }));
  }, [visible]);
  useEffect(() => { if (open && !shown.some((d) => d.id === selected)) setSelected(shown[0]?.id || ""); }, [open, shown, selected]);
  const local = selected === localDeviceId;
  const refreshRemote = useCallback(async (deviceId) => {
    if (!deviceId || deviceId === localDeviceId) { setRemoteStatus(null); return; }
    const result = await api()?.deviceStatus?.({ device_id: deviceId });
    setRemoteStatus(result?.ok ? result.result : { error: result?.message || result?.error || "无法读取设备端口" });
  }, [localDeviceId]);
  useEffect(() => { if (open && !local) void refreshRemote(selected); }, [open, local, selected, refreshRemote]);
  const rows = local ? [...(state.status?.exports || []).map((r) => ({ ...r, kind: "export" })), ...(state.status?.imports || []).map((r) => ({ ...r, kind: "import" }))]
    : [...(Array.isArray(remoteStatus?.exports) ? remoteStatus.exports : state.remote.filter((r) => String(r.device_id || "") === selected))].map((r) => ({ ...r, kind: "remote" }));
  const act = useCallback(async (fn) => { setBusy(true); try { const result = await fn(); if (!result?.ok) snapshot.message = result?.message || result?.error || "操作失败"; await refreshState(); if (!local) await refreshRemote(selected); } finally { setBusy(false); } }, [local, refreshRemote, selected]);
  if (!visible || !open) return null;
  return <div className="cowriter-flowdoc-tree-backdrop cowriter-flowdoc-tree-backdrop--visible cowriter-flowdoc-tree-backdrop--fixed port-forward-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
    <section className="cowriter-flowdoc-tree-panel cowriter-flowdoc-tree-panel--dialog cowriter-flowdoc-tree-panel--open port-forward-dialog" role="dialog" aria-modal="true" aria-label="端口转发">
      <header className="cowriter-flowdoc-tree-panel-header port-forward-header"><div><h2 className="cowriter-flowdoc-tree-panel-title">端口转发</h2><p>设备级配置，不绑定当前根目录</p></div><button className="cowriter-flowdoc-tree-panel-close" onClick={() => setOpen(false)} aria-label="关闭" title="关闭"><X size={16}/></button></header>
      <div className="port-forward-tabs" role="tablist">{shown.map((d) => <button key={d.id} role="tab" aria-selected={selected === d.id} className={selected === d.id ? "is-active" : ""} disabled={!d.online} onClick={() => setSelected(d.id)}><i className={d.online ? "is-online" : ""}/>{d.name}</button>)}
        {hasMore ? <button className="port-forward-more" aria-label="显示其余所有执行端" onClick={() => setShowAll(true)}><ChevronRight/><ChevronRight/></button> : null}</div>
      <div className="port-forward-body">{state.message ? <p className="port-forward-message">{state.message}</p> : null}
        {rows.map((row) => { const id = row.import || row.export; const shownPort = row.kind === "export" ? row.port : row.local_port;
          return <div className="port-forward-row" key={`${row.kind}:${id}`}><Cable size={15}/><div><strong>127.0.0.1:{shownPort || "—"}</strong><span>{row.name || (row.kind === "export" ? "本机服务" : `远端端口 ${row.port || row.remote_port || ""}`)}</span></div><code title={id}>{id}</code>
            {row.kind === "remote" ? <><button disabled={busy} onClick={() => void act(() => api().importPort({ export: row.export }))}>连接到本机</button><button className="port-forward-icon" disabled={busy} title="撤销远端转发" onClick={() => void act(() => api().deviceStop({ device_id: selected, id }))}><Square size={13}/></button></> : <button className="port-forward-icon" disabled={busy} title="停止转发" onClick={() => void act(() => api().stop({ id }))}><Square size={13}/></button>}</div>; })}
        {!local && remoteStatus?.error ? <p className="port-forward-message">{remoteStatus.error}</p> : null}
        {!rows.length && !state.loading ? <p className="port-forward-empty">此设备还没有端口转发</p> : null}
        {adding ? <form className="port-forward-form" onSubmit={(e) => { e.preventDefault(); const create = local ? () => api().exportPort({ port: Number(port), name: name.trim() || `端口 ${port}` }) : () => api().deviceExport({ device_id: selected, port: Number(port), name: name.trim() || `端口 ${port}` }); void act(create).then(() => { setPort(""); setName(""); setAdding(false); }); }}><input value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ""))} placeholder="设备端口，如 5173" autoFocus/><input value={name} onChange={(e) => setName(e.target.value)} placeholder="名称（可选）"/><button disabled={busy || !port || !selected}>添加</button></form>
          : <button className="port-forward-add" onClick={() => setAdding(true)}><Plus size={16}/>增加端口转发</button>}
      </div><footer><button disabled={state.loading || busy} onClick={() => void refreshState()}><RefreshCw size={13}/>刷新</button></footer>
    </section>
  </div>;
}
