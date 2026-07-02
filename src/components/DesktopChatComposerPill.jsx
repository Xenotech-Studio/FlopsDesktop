import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ComposerAttachWithFlowdoc from "./ComposerAttachWithFlowdoc.jsx";
import { useComposerStackedForSlate } from "../utils/useComposerStackedForSlate.js";
import MiniSlateComposer from "./MiniSlateComposer.jsx";
import { VoiceDictationSession } from "../utils/voiceDictation.js";

/**
 * 桌面端 composer：与 FlopsWeb 对齐的 Slate 内联 ref/skill pill + 加号菜单 + 发送。
 * 发送键空闲时（没字、没附件、没跑动）化身麦克风按钮，点击启动实时语音听写。
 */
export default function DesktopChatComposerPill({
  composerRef,
  composerSnapshot,
  onComposerChange,
  onSubmit,
  onComposerKeyDown,
  onStop,
  loading = false,
  canSend,
  disabled = false,
  textareaDisabled,
  attachmentInputRef,
  onAttachmentSelected,
  getAuthHeaders,
  token = "",
  serverBaseUrl = "",
  flowdocTxBase,
  getConversationId,
  onPickFlowDocRef,
  onPasteText,
  placeholder = "Type a message",
  showStopButton = true,
  className,
  pendingAttachments = [],
  conversationId,
}) {
  const formRef = useRef(null);
  const textareaDisabledFinal = typeof textareaDisabled === "boolean" ? textareaDisabled : disabled;
  const composerStacked = useComposerStackedForSlate({
    isEmpty: composerSnapshot.isEmpty,
    isMultiline: composerSnapshot.isMultiline,
  });

  const isEmpty = Boolean(composerSnapshot.isEmpty);

  // -------------------- skill 斜杠菜单（与 FlopsWeb Chat.jsx 同源） --------------------
  // 输入首行 `/xxx` 触发下拉，懒加载 /api/global-skills（native + 用户全局），键盘/鼠标选中后
  // 经 composer.insertSkillPillFromSlash 插入 skill-pill（发送时序列化为 `/slug\n`）。
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [slashQuery, setSlashQuery] = useState("");
  const [slashMenuActiveIdx, setSlashMenuActiveIdx] = useState(0);
  const [slashMenuSkills, setSlashMenuSkills] = useState([]);
  const [slashMenuLoading, setSlashMenuLoading] = useState(false);
  const slashMenuRef = useRef(null);

  const loadSlashSkills = useCallback(async () => {
    if (slashMenuLoading || slashMenuSkills.length > 0) return;
    setSlashMenuLoading(true);
    try {
      const base = String(serverBaseUrl || "").trim().replace(/\/$/, "");
      const r = await fetch(`${base}/api/global-skills`, {
        headers: typeof getAuthHeaders === "function" ? getAuthHeaders() : {},
      });
      if (!r.ok) return;
      const d = await r.json();
      const native = (Array.isArray(d.native_skills) ? d.native_skills : []).map((s) => ({
        ...s,
        _isNative: true,
        _label: s.description || s.slug,
      }));
      const user = (Array.isArray(d.global_skills) ? d.global_skills : []).map((s) => ({
        ...s,
        _isNative: false,
        _label: s.description || s.slug,
      }));
      setSlashMenuSkills([...native, ...user]);
    } catch {
      /* ignore */
    } finally {
      setSlashMenuLoading(false);
    }
  }, [slashMenuLoading, slashMenuSkills.length, serverBaseUrl, getAuthHeaders]);

  // 检测首行 `/xxx`：已有 skill-pill（skillSlug）时收起；否则据当前查询开合并更新过滤。
  useEffect(() => {
    const snap = composerSnapshot || {};
    if (snap.skillSlug) {
      if (slashMenuOpen) setSlashMenuOpen(false);
      return;
    }
    const firstLine = (snap.text || "").split("\n", 1)[0] || "";
    const m = firstLine.match(/^\/([^\s]*)$/);
    if (m) {
      setSlashQuery(m[1]);
      setSlashMenuActiveIdx(0);
      if (!slashMenuOpen) {
        setSlashMenuOpen(true);
        void loadSlashSkills();
      }
    } else if (slashMenuOpen) {
      setSlashMenuOpen(false);
    }
  }, [composerSnapshot, slashMenuOpen, loadSlashSkills]);

  const slashMenuFiltered = useMemo(() => {
    const q = slashQuery.toLowerCase().trim();
    if (!q) return slashMenuSkills;
    return slashMenuSkills.filter(
      (s) =>
        String(s.slug || "").toLowerCase().includes(q) ||
        String(s._label || "").toLowerCase().includes(q),
    );
  }, [slashMenuSkills, slashQuery]);
  // ref 供 keydown 同步读取（闭包问题）
  const slashMenuFilteredRef = useRef(slashMenuFiltered);
  slashMenuFilteredRef.current = slashMenuFiltered;

  const handleSlashSelect = useCallback(
    (skill) => {
      const slug = String(skill?.slug || "").trim();
      if (!slug) return;
      composerRef.current?.insertSkillPillFromSlash(slug);
      setSlashMenuOpen(false);
      setSlashQuery("");
      requestAnimationFrame(() => composerRef.current?.focus());
    },
    [composerRef],
  );

  const scrollSlashMenuItemIntoView = useCallback((idx) => {
    requestAnimationFrame(() => {
      const menu = slashMenuRef.current;
      if (!menu) return;
      const item = menu.querySelectorAll(".slash-skill-menu__item")[idx];
      if (item) item.scrollIntoView({ block: "nearest" });
    });
  }, []);

  // 斜杠菜单打开时拦截导航键；未打开（或非导航键）时透传给宿主的 onComposerKeyDown。
  // Cmd/Ctrl+Enter 不在选中分支内 → 让 send_queue 穿插路径继续走宿主 handler，两者不冲突。
  const handleComposerKeyDownWithSlash = useCallback(
    (e) => {
      if (slashMenuOpen) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSlashMenuActiveIdx((i) => {
            const next = Math.min(i + 1, slashMenuFilteredRef.current.length - 1);
            scrollSlashMenuItemIntoView(next);
            return next < 0 ? 0 : next;
          });
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSlashMenuActiveIdx((i) => {
            const next = Math.max(i - 1, 0);
            scrollSlashMenuItemIntoView(next);
            return next;
          });
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setSlashMenuOpen(false);
          return;
        }
        if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
          // Tab / Enter（无 shift、无 Cmd/Ctrl）= 选中当前高亮项；preventDefault 同时阻止 composer 默认的 Enter→send
          e.preventDefault();
          const skill = slashMenuFilteredRef.current[slashMenuActiveIdx];
          if (skill) handleSlashSelect(skill);
          return;
        }
      }
      if (typeof onComposerKeyDown === "function") onComposerKeyDown(e);
    },
    [slashMenuOpen, slashMenuActiveIdx, handleSlashSelect, scrollSlashMenuItemIntoView, onComposerKeyDown],
  );

  const handleComposerSend = useCallback(() => {
    if (loading) {
      if (isEmpty) return;
      formRef.current?.requestSubmit();
      return;
    }
    if (!canSend) return;
    formRef.current?.requestSubmit();
  }, [loading, canSend, isEmpty]);

  const isStopMode = Boolean(loading && showStopButton && isEmpty);

  // -------------------- 语音听写 --------------------
  const [dictationState, setDictationState] = useState("idle");
  const [dictationError, setDictationError] = useState("");
  const dictationSessionRef = useRef(null);
  const dictationErrorTimerRef = useRef(null);

  const flashDictationError = useCallback((message) => {
    setDictationError(message);
    if (dictationErrorTimerRef.current) clearTimeout(dictationErrorTimerRef.current);
    dictationErrorTimerRef.current = setTimeout(() => setDictationError(""), 4000);
  }, []);

  const stopDictationSession = useCallback(
    (commit) => {
      const session = dictationSessionRef.current;
      if (!session) return;
      if (commit) {
        session.stop();
        setDictationState("finalizing");
      } else {
        session.cancel();
        dictationSessionRef.current = null;
        composerRef.current?.dictationCancel();
        setDictationState("idle");
      }
    },
    [composerRef],
  );

  const onMicClick = useCallback(async () => {
    if (dictationState === "finalizing") return;
    if (dictationState === "recording" || dictationState === "starting") {
      stopDictationSession(true);
      return;
    }
    setDictationState("starting");
    composerRef.current?.dictationBegin();
    const session = new VoiceDictationSession({
      token,
      serverBaseUrl,
      onResult: (text) => {
        composerRef.current?.dictationUpdate(text);
      },
      onDone: (finalText) => {
        if (dictationSessionRef.current === session) dictationSessionRef.current = null;
        composerRef.current?.dictationCommit(finalText || "");
        setDictationState("idle");
        requestAnimationFrame(() => composerRef.current?.focus());
      },
      onError: (message) => {
        if (dictationSessionRef.current === session) dictationSessionRef.current = null;
        composerRef.current?.dictationCommit(session.lastText || "");
        setDictationState("idle");
        flashDictationError(message);
      },
    });
    dictationSessionRef.current = session;
    await session.start();
    if (dictationSessionRef.current === session && session.state === "recording") {
      setDictationState("recording");
    }
  }, [dictationState, stopDictationSession, composerRef, token, serverBaseUrl, flashDictationError]);

  // 切换对话 / 卸载时放弃进行中的听写
  useEffect(() => {
    return () => {
      if (dictationSessionRef.current) {
        dictationSessionRef.current.cancel();
        dictationSessionRef.current = null;
      }
      if (dictationErrorTimerRef.current) clearTimeout(dictationErrorTimerRef.current);
    };
  }, [conversationId]);

  const dictationActive = dictationState !== "idle";
  const composerMicMode =
    !dictationActive && !loading && isEmpty && pendingAttachments.length === 0;

  return (
    <form ref={formRef} onSubmit={onSubmit} className={className || "chat-composer-inline-form"}>
      <div className={`composer-pill${composerStacked ? " composer-pill--stacked" : ""}`}>
        <input
          ref={attachmentInputRef}
          type="file"
          accept="*/*"
          multiple
          className="hidden-file-input"
          onChange={onAttachmentSelected}
        />
        <ComposerAttachWithFlowdoc
          disabled={disabled}
          attachmentInputRef={attachmentInputRef}
          getAuthHeaders={getAuthHeaders}
          flowdocTxBase={flowdocTxBase}
          getConversationId={getConversationId}
          onPickFlowDocRef={onPickFlowDocRef}
          composerRef={composerRef}
        />
        <div className="composer-input-wrap">
          <MiniSlateComposer
            ref={composerRef}
            disabled={textareaDisabledFinal}
            placeholder={placeholder}
            onChange={onComposerChange}
            onSend={handleComposerSend}
            onKeyDown={handleComposerKeyDownWithSlash}
            onPasteText={onPasteText}
          />
        </div>
        {slashMenuOpen ? (
          <div className="slash-skill-menu" role="listbox" aria-label="选择技能" ref={slashMenuRef}>
            {slashMenuLoading && slashMenuSkills.length === 0 ? (
              <div className="slash-skill-menu__loading">加载中…</div>
            ) : slashMenuFiltered.length === 0 ? (
              <div className="slash-skill-menu__empty">无匹配技能</div>
            ) : (
              slashMenuFiltered.map((skill, idx) => (
                <button
                  key={skill.slug}
                  type="button"
                  role="option"
                  aria-selected={idx === slashMenuActiveIdx}
                  className={`slash-skill-menu__item${idx === slashMenuActiveIdx ? " is-active" : ""}`}
                  onMouseDown={(e) => {
                    /* 用 mousedown 而非 click，防止 editor blur 先触发 */
                    e.preventDefault();
                    handleSlashSelect(skill);
                  }}
                  onMouseEnter={() => setSlashMenuActiveIdx(idx)}
                >
                  <span className="slash-skill-menu__slug">/{skill.slug}</span>
                  {skill._isNative ? <span className="slash-skill-menu__badge">内置</span> : null}
                  {skill._label && skill._label !== skill.slug ? (
                    <span className="slash-skill-menu__desc">{skill._label.slice(0, 60)}</span>
                  ) : null}
                </button>
              ))
            )}
          </div>
        ) : null}
        {dictationError ? (
          <div className="composer-dictation-error" role="alert">
            {dictationError}
          </div>
        ) : null}
        <button
          type={dictationActive || composerMicMode ? "button" : isStopMode ? "button" : "submit"}
          onClick={
            dictationActive || composerMicMode
              ? onMicClick
              : isStopMode
                ? onStop
                : undefined
          }
          disabled={
            dictationActive
              ? dictationState === "finalizing"
              : composerMicMode
                ? disabled
                : isStopMode
                  ? false
                  : loading
                    ? isEmpty
                    : !canSend
          }
          className={`send-button${isStopMode && !dictationActive ? " is-stop" : ""}${
            dictationActive ? " is-dictation" : ""
          }${dictationState === "finalizing" ? " is-finalizing" : ""}`}
          aria-label={
            dictationActive
              ? dictationState === "finalizing"
                ? "正在定稿…"
                : "结束语音输入"
              : composerMicMode
                ? "语音输入"
                : isStopMode
                  ? "Stop"
                  : "Send"
          }
          title={
            dictationActive ? "结束语音输入" : composerMicMode ? "语音输入" : undefined
          }
        >
          {dictationActive || composerMicMode ? (
            <svg viewBox="0 0 24 24" fill="none" className="mic-icon" aria-hidden="true">
              <rect x="9" y="3" width="6" height="11" rx="3" stroke="currentColor" strokeWidth="1.5" />
              <path
                d="M5.5 11.5a6.5 6.5 0 0 0 13 0"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
              <path d="M12 18v3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          ) : isStopMode ? (
            "■"
          ) : (
            "↑"
          )}
        </button>
      </div>
    </form>
  );
}
