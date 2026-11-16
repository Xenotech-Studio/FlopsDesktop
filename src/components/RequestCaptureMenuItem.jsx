import { useCallback, useEffect, useRef, useState } from "react";
import { CircleHelp, FileText, Loader2 } from "lucide-react";
import { captureStatusText, changeRequestCapture, readRequestCapture } from "../lib/requestCapture.js";

/** Mounted only in the conversation's ⋯ menu, keyed by conversation ID. */
export default function RequestCaptureMenuItem({ conversation }) {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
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
      if (action !== undefined && next.enabled !== action) setError("状态未变更，请重试。");
    } catch (e) {
      if (!mounted.current) return;
      setStatus(null);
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
      <button type="button" role="menuitemcheckbox" className="webpage-header-subtab-dropdown__item"
        data-request-capture aria-checked={status === null ? "mixed" : status.enabled}
        aria-busy={busy} aria-label={busy ? "请求原文记录，正在查询或更新" : status === null ? "请求原文记录，状态未知，点击重试" : "请求原文记录"}
        aria-disabled={busy}
        title="请求原文以明文存入独立诊断库"
        onClick={() => { if (!busy) void run(status === null ? undefined : !status.enabled); }}>
        <FileText size={14} strokeWidth={2} aria-hidden className="cowriter-doc-tab-context-menu__item-icon" />
        <span>请求原文记录</span>
        <span className="conv-header-menu-capture-control" aria-hidden="true">
          {busy ? <Loader2 size={16} className="conv-header-menu-capture-loading" />
            : status === null ? <CircleHelp size={16} />
            : <span className={`startup-toggle${status.enabled ? " is-on" : ""}`}><span className="startup-toggle-thumb" /></span>}
        </span>
      </button>
      {error || (!busy && status && /到期|额度/.test(captureStatusText(status))) ? (
        <div className="conv-header-menu-capture-feedback" role="status" aria-live="polite" title={error || undefined}>
          {error ? `${status ? "" : "状态未知 · "}${error.split("：")[0]}` : captureStatusText(status).replace("请求原文记录：", "")}
        </div>
      ) : null}
    </>
  );
}
