import { useCallback, useEffect, useRef, useState } from "react";
import { FileLock2 } from "lucide-react";
import { captureStatusText, changeRequestCapture, readRequestCapture } from "../lib/requestCapture.js";

/** Mounted only in the conversation's ⋯ menu, keyed by conversation ID. */
export default function RequestCaptureMenuItem({ conversation }) {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const mounted = useRef(false);
  const pending = useRef(false);
  const cid = conversation.id;

  const run = useCallback(async (action) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const next = action === undefined
        ? await readRequestCapture(cid)
        : await changeRequestCapture(cid, action);
      if (!mounted.current) return;
      setStatus(next);
      if (action !== undefined) setNotice(action && next.enabled
        ? "已开启加密原文记录：最多 24 小时 / 200 次 / 128 MiB。"
        : action ? "后端未开启记录，请查看状态。" : next.enabled ? "后端仍显示开启，请刷新核实。" : "已停止记录。");
    } catch (e) {
      if (!mounted.current) return;
      setStatus(null);
      setNotice("");
      setError(`${action === undefined ? "读取失败" : "操作结果未确认"}：${e.message || "网络异常"}`);
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [cid]);

  useEffect(() => {
    mounted.current = true;
    void run();
    const timer = setInterval(() => void run(), 15000);
    const focus = () => void run();
    window.addEventListener("focus", focus);
    return () => {
      mounted.current = false;
      clearInterval(timer);
      window.removeEventListener("focus", focus);
    };
  }, [run]);

  return (
    <>
      <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item"
        disabled={busy || (status !== null && !status.enabled && !conversation.encrypted)}
        onClick={() => void run(status === null ? undefined : !status.enabled)}>
        <FileLock2 size={14} strokeWidth={2} aria-hidden className="cowriter-doc-tab-context-menu__item-icon" />
        <span>{busy ? "正在查询或更新记录…" : status === null ? "重试读取请求原文记录状态" : status.enabled ? "停止请求原文记录" : "开启请求原文记录"}</span>
      </button>
      <div className="conv-header-menu-capture-status" role="status" aria-live="polite">
        <div>{captureStatusText(status)}</div>
        {status?.expires_at ? <div>到期时间：{new Date(status.expires_at * 1000).toLocaleString()}</div> : null}
        {status?.max_requests ? <div>已记录 {status.recorded} / {status.max_requests} 次 · {(status.stored_bytes / 1048576).toFixed(1)} / {(status.max_bytes / 1048576).toFixed(0)} MiB</div> : null}
        {!conversation.encrypted ? <div>仅加密对话可开启。</div> : null}
        <div>原文加密保存；默认 24 小时 / 200 次 / 128 MiB。</div>
        <div>仅支持已注册的 Responses 通道（Codex / SIWC）；不支持 LiteLLM。</div>
        {notice ? <div>{notice}</div> : null}
        {error ? <div>{error}</div> : null}
      </div>
    </>
  );
}
