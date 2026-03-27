import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { CornerDownLeft } from "lucide-react";
import { streamChatMessage, withTimeout } from "../lib/streamChat.js";

const INPUT_PLACEHOLDER = "input for quick chat";
/** 首条发送前输入条最小宽度（与 DeskPetQuickChat.css --desk-pet-input-wrap-min-w 一致，写死 px） */
const MIN_COMPOSE_WRAP_PX = 220;

/** 折叠预览最大字符数，超过则显示「展开」 */
const PREVIEW_CHAR_LIMIT = 240;

function measureLongestLinePx(ctx, text) {
  const lines = String(text).split("\n");
  let w = 0;
  for (const line of lines) {
    const s = line.length > 0 ? line : " ";
    w = Math.max(w, ctx.measureText(s).width);
  }
  return w;
}

function previewText(full, expanded) {
  const t = String(full || "");
  if (expanded || t.length <= PREVIEW_CHAR_LIMIT) return t;
  return `${t.slice(0, PREVIEW_CHAR_LIMIT)}…`;
}

/**
 * @param {(expanded: boolean) => void} [props.onReplyExpandChange] 展开长回复时抬高悬浮窗
 * @param {'top' | 'bottom'} [props.stackInputPlacement] 输入在块顶/底，气泡朝另一方向延伸（行左右边 / 列顶底边）
 * @param {'tl' | 'tr' | 'bl' | 'br'} [props.bubbleTail] 小圆角朝向球（由布局推算）
 */
export default function DeskPetQuickChatPanel({ onReplyExpandChange, stackInputPlacement, bubbleTail = "bl" }) {
  const core = typeof window !== "undefined" ? window.flopsCore : null;
  const [sessionOk, setSessionOk] = useState(null);
  const [input, setInput] = useState("");
  const [assistantText, setAssistantText] = useState("");
  const [replyExpanded, setReplyExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [bannerError, setBannerError] = useState("");
  /** 当前输入区是否可视单行（含软换行前）：控制 ↵ 与文字垂直居中 vs 贴底对齐 */
  const [inputSingleVisualRow, setInputSingleVisualRow] = useState(true);
  const abortRef = useRef(null);
  const asideRef = useRef(null);
  const inputWrapRef = useRef(null);
  const textareaRef = useRef(null);
  const measureCanvasRef = useRef(null);

  /** 一旦出现助手侧内容（思考中 / 流式 / 成文），气泡始终带底；输入框从此不再带底 */
  const hasAssistantContent = busy || assistantText.length > 0;
  const bubbleChrome = hasAssistantContent;
  const inputChrome = !hasAssistantContent;

  useEffect(() => {
    if (typeof onReplyExpandChange !== "function") return;
    onReplyExpandChange(replyExpanded);
  }, [replyExpanded, onReplyExpandChange]);

  useEffect(() => {
    if (!core || typeof core.session !== "function") {
      setSessionOk(false);
      return undefined;
    }
    let cancelled = false;
    core
      .session()
      .then((r) => {
        if (!cancelled) setSessionOk(Boolean(r?.session));
      })
      .catch(() => {
        if (!cancelled) setSessionOk(false);
      });
    return () => {
      cancelled = true;
      if (abortRef.current) {
        try {
          abortRef.current.abort();
        } catch (_e) {}
        abortRef.current = null;
      }
    };
  }, [core]);

  const runSend = useCallback(async () => {
    const text = input.trim();
    if (!text || busy) return;
    if (!core?.runtimeBaseUrl) {
      setBannerError("无法连接本地 Core。");
      return;
    }
    if (sessionOk === false) {
      setBannerError("请先在主窗口登录 FlopsDesktop。");
      return;
    }
    if (sessionOk !== true) {
      setBannerError("正在检查登录状态…");
      return;
    }

    setBannerError("");
    setAssistantText("");
    setReplyExpanded(false);
    setBusy(true);
    setInput("");

    const ac = new AbortController();
    abortRef.current = ac;

    let agentId = "";
    try {
      if (typeof core.getAgentIds === "function") {
        const res = await core.getAgentIds();
        const ids = Array.isArray(res?.agent_ids) ? res.agent_ids.map(String) : [];
        agentId = String(ids[0] || "").trim();
      }
    } catch (_e) {}

    const streamPayload = {
      message: text,
      ...(agentId ? { bound_agent_id: agentId } : {}),
    };

    let accumulated = "";

    try {
      await withTimeout(
        streamChatMessage(
          core.runtimeBaseUrl,
          streamPayload,
          (ev) => {
            if (ev && ev.error) {
              throw new Error(ev.error);
            }
            if (ev && ev.type === "safety_confirmation_required") {
              throw new Error("需要在主窗口完成安全确认后才能继续。");
            }
            if (typeof ev?.content === "string" && ev.content.length > 0) {
              accumulated += ev.content;
              setAssistantText(accumulated);
            }
          },
          ac.signal,
        ),
        900000,
        "响应超时，请重试。",
      );
      const finalText = accumulated.trim() ? accumulated.trim() : "（无文字回复）";
      setAssistantText(finalText);
    } catch (e) {
      if (e?.name === "AbortError") {
        return;
      }
      setAssistantText("");
      setInput(text);
      setBannerError(e?.message || String(e));
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  }, [busy, core, input, sessionOk]);

  const onKeyDown = useCallback(
    (e) => {
      if (e.key !== "Enter") return;
      if (e.shiftKey) return;
      if (e.isComposing || e.nativeEvent?.isComposing) return;
      e.preventDefault();
      runSend();
    },
    [runSend],
  );

  /** 主菜单 Edit 曾缺 selectAll；托盘模式可能无菜单。此处保证 Cmd/Ctrl+A 能全选。 */
  const onTextareaKeyDown = useCallback(
    (e) => {
      if (busy) return;
      if (e.isComposing || e.nativeEvent?.isComposing) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && (e.key === "a" || e.key === "A")) {
        e.preventDefault();
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.select();
        }
        return;
      }
      onKeyDown(e);
    },
    [busy, onKeyDown],
  );

  const syncInputLayout = useCallback(() => {
    const aside = asideRef.current;
    const wrap = inputWrapRef.current;
    const ta = textareaRef.current;
    if (!wrap || !ta) return;

    const maxAside = Math.max(1, aside?.clientWidth ?? 280);
    const cs = getComputedStyle(ta);
    const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;

    if (!measureCanvasRef.current) {
      measureCanvasRef.current = document.createElement("canvas");
    }
    const ctx = measureCanvasRef.current.getContext("2d");
    if (!ctx) return;
    ctx.font = font;

    const raw = ta.value;
    const canvasPlaceholderW = measureLongestLinePx(ctx, INPUT_PLACEHOLDER);
    const contentW = measureLongestLinePx(ctx, raw);
    const longestLinePx = Math.max(contentW, canvasPlaceholderW);

    const icon = wrap.querySelector(".desk-pet-quick-chat__input-return");
    const iconW = icon?.getBoundingClientRect().width ?? 16;
    const wrapCS = getComputedStyle(wrap);
    const pl = parseFloat(wrapCS.paddingLeft) || 0;
    const pr = parseFloat(wrapCS.paddingRight) || 0;
    const gapRaw = wrapCS.gap || wrapCS.columnGap || "4px";
    const gap = parseFloat(gapRaw) || 4;
    const reserve = pl + pr + gap + iconW;

    const innerMax = Math.max(24, maxAside - reserve);
    const hasNewline = raw.includes("\n");
    const oneLineTooWide = longestLinePx > innerMax + 0.5;
    const useFullWidth = !inputChrome || oneLineTooWide;

    const lineHeightPx = (() => {
      const lh = parseFloat(cs.lineHeight);
      if (Number.isFinite(lh) && lh > 0) return lh;
      const fs = parseFloat(cs.fontSize);
      return Number.isFinite(fs) && fs > 0 ? fs * 1.35 : 20;
    })();

    if (!inputChrome) {
      wrap.style.width = "";
      wrap.style.maxWidth = "";
    } else if (useFullWidth) {
      wrap.style.width = "100%";
      wrap.style.maxWidth = "100%";
    } else {
      const desiredWrap = Math.ceil(longestLinePx) + reserve;
      const w = Math.min(maxAside, Math.max(MIN_COMPOSE_WRAP_PX, desiredWrap));
      wrap.style.width = `${w}px`;
      wrap.style.maxWidth = "100%";
    }

    ta.style.overflow = "hidden";

    if (!inputChrome || useFullWidth) {
      ta.style.whiteSpace = "pre-wrap";
    } else {
      ta.style.whiteSpace = hasNewline ? "pre-wrap" : "nowrap";
    }

    ta.style.height = "auto";
    ta.style.minHeight = "";
    ta.style.height = `${Math.max(ta.scrollHeight, lineHeightPx)}px`;

    const padV = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const singleVisualRowThreshold = lineHeightPx + padV + 8;
    setInputSingleVisualRow(ta.scrollHeight <= singleVisualRowThreshold);
  }, [input, inputChrome]);

  useLayoutEffect(() => {
    syncInputLayout();
  }, [syncInputLayout]);

  useLayoutEffect(() => {
    const el = asideRef.current;
    if (!el || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const ro = new ResizeObserver(() => {
      syncInputLayout();
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, [syncInputLayout]);

  const bubblePlaceholder = !assistantText && !busy && !bannerError;
  const bubbleBody = busy && !assistantText ? "思考中…" : previewText(assistantText, replyExpanded);
  const needsExpandToggle = assistantText.length > PREVIEW_CHAR_LIMIT;
  const showExpandRow = needsExpandToggle && hasAssistantContent && !bubblePlaceholder;
  const bubbleClamped = needsExpandToggle && !replyExpanded && hasAssistantContent && !bubblePlaceholder;

  const tail = bubbleTail === "tl" || bubbleTail === "tr" || bubbleTail === "bl" || bubbleTail === "br" ? bubbleTail : "bl";
  const bubbleClass = [
    "desk-pet-quick-chat__bubble",
    `desk-pet-quick-chat__bubble--tail-${tail}`,
    bubbleChrome ? "desk-pet-quick-chat__bubble--chrome" : "",
    bubbleClamped ? "desk-pet-quick-chat__bubble--clamped" : "desk-pet-quick-chat__bubble--expanded",
    busy && assistantText ? "desk-pet-quick-chat__bubble--streaming" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const inputWrapClass = [
    "desk-pet-quick-chat__input-wrap",
    inputChrome ? "desk-pet-quick-chat__input-wrap--chrome" : "",
    inputChrome ? "desk-pet-quick-chat__input-wrap--composing" : "",
    inputSingleVisualRow ? "desk-pet-quick-chat__input-wrap--single-row" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const inputEl = (
    <div ref={inputWrapRef} className={inputWrapClass}>
      <textarea
        ref={textareaRef}
        className="desk-pet-quick-chat__input"
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={onTextareaKeyDown}
        placeholder={INPUT_PLACEHOLDER}
        disabled={busy}
        autoComplete="off"
        spellCheck
        rows={1}
        aria-label={INPUT_PLACEHOLDER}
      />
      <span className="desk-pet-quick-chat__input-return" aria-hidden="true">
        <CornerDownLeft className="desk-pet-quick-chat__input-return-icon" size={16} strokeWidth={2} aria-hidden />
      </span>
    </div>
  );

  const errorEl = bannerError ? (
    <p className="desk-pet-quick-chat__error" role="alert">
      {bannerError}
    </p>
  ) : null;

  const bubbleBlock = (
    <div className="desk-pet-quick-chat__bubble-wrap">
      <p className={bubbleClass} aria-live="polite">
        {bubblePlaceholder ? null : bubbleBody}
      </p>
      {showExpandRow ? (
        <button
          type="button"
          className="desk-pet-quick-chat__expand"
          onClick={() => setReplyExpanded((v) => !v)}
          aria-expanded={replyExpanded}
        >
          {replyExpanded ? "收起" : "展开完整消息"}
        </button>
      ) : null}
    </div>
  );

  const asideClass = [
    "desk-pet-quick-chat",
    stackInputPlacement === "top" ? "desk-pet-quick-chat--stack-input-top" : "",
    stackInputPlacement === "bottom" ? "desk-pet-quick-chat--stack-input-bottom" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <aside ref={asideRef} className={asideClass} aria-label="桌宠快捷对话">
      {stackInputPlacement === "top" ? (
        <>
          {errorEl}
          {inputEl}
          {bubbleBlock}
        </>
      ) : (
        <>
          {errorEl}
          {bubbleBlock}
          {inputEl}
        </>
      )}
    </aside>
  );
}
