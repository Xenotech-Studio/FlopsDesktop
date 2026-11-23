import React, { useCallback, useEffect, useState } from "react";
import { Cable, Plus, RefreshCw, Square } from "lucide-react";
import "./CocoderPorts.css";

const api = () => (typeof window !== "undefined" ? window.flopsCore?.ports : null);

export default function CocoderPorts({ visible }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState(null);
  const [remote, setRemote] = useState([]);
  const [port, setPort] = useState("");
  const [exportId, setExportId] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const refresh = useCallback(async () => {
    const bridge = api();
    if (!bridge) { setMessage("此版本 Desktop 不支持端口转发"); return; }
    const s = await bridge.status();
    if (!s?.ok) { setState(null); setRemote([]); setMessage(s?.message || "当前 Core 不支持端口转发"); return; }
    setState(s.result); setMessage("");
    const list = await bridge.remoteList();
    setRemote(list?.ok && Array.isArray(list.result) ? list.result : []);
  }, []);
  useEffect(() => { if (open && visible) void refresh(); }, [open, visible, refresh]);
  const act = async (fn) => { setBusy(true); setMessage(""); try { const r = await fn(); if (!r?.ok) setMessage(r?.message || r?.error || "操作失败"); await refresh(); } finally { setBusy(false); } };
  if (!visible) return null;
  return <div className="cocoder-ports-host">
    <button className="cocoder-ports-trigger" type="button" onClick={() => setOpen(v => !v)} aria-expanded={open}><Cable size={14}/>端口</button>
    {open ? <section className="cocoder-ports-popover" aria-label="端口转发">
      <header><strong>端口</strong><button type="button" onClick={refresh} disabled={busy} title="刷新"><RefreshCw size={13}/></button></header>
      {message ? <p className="cocoder-ports-message" role="status">{message}</p> : null}
      {state ? <>
        <form onSubmit={e => { e.preventDefault(); void act(() => api().exportPort({ port: Number(port), name: "Desktop" })); }}><input value={port} onChange={e=>setPort(e.target.value)} inputMode="numeric" placeholder="本机端口，如 5173"/><button disabled={busy || !port} type="submit"><Plus size={13}/>创建</button></form>
        <form onSubmit={e => { e.preventDefault(); void act(() => api().importPort({ export: exportId })); }}><input value={exportId} onChange={e=>setExportId(e.target.value)} placeholder="转发 ID"/><button disabled={busy || !exportId} type="submit"><Cable size={13}/>连接</button></form>
        {[...(state.exports||[]), ...(state.imports||[])].map(row => { const id=row.import || row.export; return <div className="cocoder-port-row" key={`${row.import?'i':'e'}:${id}`}><span>{row.import ? `127.0.0.1:${row.local_port}` : `:${row.port}`}</span><code>{id}</code><button type="button" title="停止转发" disabled={busy} onClick={()=>void act(()=>api().stop({id}))}><Square size={12}/></button></div>; })}
        {remote.length ? <div className="cocoder-port-remote"><small>其他已配对设备</small>{remote.map(row=><button type="button" key={row.export} disabled={busy} onClick={()=>void act(()=>api().importPort({export:row.export}))}>{row.name || `端口 ${row.port}`} · {row.device_id}<Cable size={12}/></button>)}</div> : null}
      </> : null}
    </section> : null}
  </div>;
}
