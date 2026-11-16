import { useCallback, useEffect, useRef, useState } from "react";
import { FileText } from "lucide-react";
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
      <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item"
        disabled={busy}
        title="请求原文以明文存入独立诊断库"
        onClick={() => void run(status === null ? undefined : !status.enabled)}>
        <FileText size={14} strokeWidth={2} aria-hidden className="cowriter-doc-tab-context-menu__item-icon" />
        <span>{busy ? "正在查询或更新记录…" : status === null ? "重试读取请求原文记录状态" : status.enabled ? "停止请求原文记录" : "开启请求原文记录"}</span>
      </button>
      {error || (!busy && status && /到期|额度/.test(captureStatusText(status))) ? (
        <div className="conv-header-menu-capture-feedback" role="status" aria-live="polite" title={error || undefined}>
          {error ? `${status ? "" : "状态未知 · "}${error.split("：")[0]}` : captureStatusText(status).replace("请求原文记录：", "")}
        </div>
      ) : null}
    </>
  );
}
