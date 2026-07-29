import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import ComposerAttachWithFlowdoc from "./ComposerAttachWithFlowdoc.jsx";
import { useComposerStackedForSlate } from "../utils/useComposerStackedForSlate.js";
import MiniSlateComposer from "./MiniSlateComposer.jsx";
import {
  VoiceDictationSession,
  enumerateMicDevices,
  getPreferredMicDeviceId,
  setPreferredMicDeviceId,
} from "../utils/voiceDictation.js";

const MIC_LONG_PRESS_MS = 450;

/**
 * 桌面端 composer：与 FlopsWeb 对齐的 Slate 内联 ref/skill pill + 加号菜单 + 发送。
 * 发送键旁独立的麦克风按钮（无背景纯 icon，风格同左侧加号），点击启动/结束实时语音听写；
 * 发送键本身只负责发送/停止，不再化身麦克风。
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
  onOpenCoplanner,
  onOpenCocoder,
  onPasteText,
  placeholder = "Type a message",
  showStopButton = true,
  className,
  pendingAttachments = [],
  conversationId,
  desktopDeviceId = "",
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
  useEscClaim(slashMenuOpen);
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

  // 手机语音会话进行中时点 mic 的分支实现在远程区块里赋值（那些回调声明在后面，经 ref 调用）
  const remoteMicClickRef = useRef(() => {});

  const onMicClick = useCallback(async () => {
    if (remoteMicRef.current) {
      // 手机语音邀请/会话进行中：点 mic = 断开（已建连）/ 取消邀请（等待中），与 chip 按钮等价
      remoteMicClickRef.current();
      return;
    }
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
      deviceId: selectedMicIdRef.current,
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

  // -------------------- 跨设备语音输入（手机麦克风） --------------------
  // 长按菜单里的「手机麦克风」分组：选中手机 → POST invite → 手机接受后经 inbox SSE
  // （index.js 过滤 forward_device_id 后派发 flopsRemoteDictation）驱动 dictation 灰字。
  // 手机不是本机音频设备，刻意不写入 setPreferredMicDeviceId 持久化。
  const [phoneMics, setPhoneMics] = useState([]);
  const [phoneMicsLoading, setPhoneMicsLoading] = useState(false);
  // null | { phase, inviteId, sessionId, phoneName }
  // phase: 'inviting'（POST 在途）| 'pending'（邀请已送达等手机）| 'connected'（手机在录音页、
  //        按住间空闲，mic 灰）| 'recording'（按住中，mic 蓝、灰字流入）| 'finalizing'
  //        （松手已定稿 result.final，等 done commit）。per-press：手机每次按住新开一条
  //        ASR WS（sessionId 每次都换），done 只结束这一次、chip 回 connected；连接级
  //        生命周期走控制面 accepted/bye SSE + /invite/{id}/disconnect。
  const [remoteMic, setRemoteMic] = useState(null);
  const remoteMicRef = useRef(null);
  remoteMicRef.current = remoteMic;
  const remoteLastTextRef = useRef(""); // 最近一次 result 灰字，done/error 缺 text 时兜底
  const remoteInviteTimerRef = useRef(null);

  const clearRemoteInviteTimer = useCallback(() => {
    if (remoteInviteTimerRef.current) {
      clearTimeout(remoteInviteTimerRef.current);
      remoteInviteTimerRef.current = null;
    }
  }, []);

  const clearRemoteMic = useCallback(() => {
    clearRemoteInviteTimer();
    remoteLastTextRef.current = "";
    remoteMicRef.current = null;
    setRemoteMic(null);
  }, [clearRemoteInviteTimer]);

  const postRemoteMic = useCallback(
    (path, body) => {
      const base = String(serverBaseUrl || "").trim().replace(/\/$/, "");
      return fetch(`${base}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(typeof getAuthHeaders === "function" ? getAuthHeaders() : {}),
        },
        body: JSON.stringify(body || {}),
      });
    },
    [serverBaseUrl, getAuthHeaders],
  );

  const loadPhoneMics = useCallback(async () => {
    setPhoneMicsLoading(true);
    try {
      const base = String(serverBaseUrl || "").trim().replace(/\/$/, "");
      const r = await fetch(`${base}/api/remote_mic/phones`, {
        headers: typeof getAuthHeaders === "function" ? getAuthHeaders() : {},
      });
      if (!r.ok) {
        setPhoneMics([]);
        return;
      }
      const d = await r.json();
      const list = Array.isArray(d) ? d : Array.isArray(d?.phones) ? d.phones : [];
      setPhoneMics(list.filter((p) => p && p.token_hash));
    } catch {
      setPhoneMics([]);
    } finally {
      setPhoneMicsLoading(false);
    }
  }, [serverBaseUrl, getAuthHeaders]);

  /** pending/inviting 态的取消：通知服务端作废邀请并回到本机 mic（可带提示文案，如超时） */
  const cancelRemoteInvite = useCallback(
    (reasonMsg) => {
      const cur = remoteMicRef.current;
      if (!cur) return;
      if (cur.inviteId) {
        void postRemoteMic(`/api/remote_mic/invite/${encodeURIComponent(cur.inviteId)}/cancel`).catch(
          () => {},
        );
      }
      clearRemoteMic();
      if (reasonMsg) flashDictationError(reasonMsg);
    },
    [postRemoteMic, clearRemoteMic, flashDictationError],
  );

  /** 已建连态的「断开」：写 disconnected 标记（手机下次按住前轮询发现）；在录的那一次
   *  另发 session stop 即时打断（remote_stop）；在途灰字就地转正（按住间空闲没有灰字段） */
  const stopRemoteDictation = useCallback(() => {
    const cur = remoteMicRef.current;
    if (!cur) return;
    if (cur.sessionId) {
      void postRemoteMic(`/api/remote_mic/session/${encodeURIComponent(cur.sessionId)}/stop`).catch(
        () => {},
      );
    }
    if (cur.inviteId) {
      void postRemoteMic(
        `/api/remote_mic/invite/${encodeURIComponent(cur.inviteId)}/disconnect`,
      ).catch(() => {});
    }
    if (cur.phase === "recording" || cur.phase === "finalizing") {
      composerRef.current?.dictationCommit(remoteLastTextRef.current || "");
    }
    clearRemoteMic();
    requestAnimationFrame(() => composerRef.current?.focus());
  }, [postRemoteMic, clearRemoteMic, composerRef]);

  // mic 按钮点击的远程分支（onMicClick 声明在前，经 ref 晚绑定）
  remoteMicClickRef.current = () => {
    const cur = remoteMicRef.current;
    if (!cur) return;
    if (cur.phase === "inviting" || cur.phase === "pending") cancelRemoteInvite();
    else stopRemoteDictation();
  };

  const handleSelectPhoneMic = useCallback(
    async (phone) => {
      setMicMenuOpen(false);
      if (remoteMicRef.current) return; // 已有邀请/会话进行中
      const phoneName = String(phone?.device_name || "").trim() || "手机";
      // ref 与 state 同步写：防连点二次进入（state 尚未 flush 时 ref 已占位）
      const initState = { phase: "inviting", inviteId: "", sessionId: "", phoneName };
      remoteMicRef.current = initState;
      setRemoteMic(initState);
      // desktop_name 用执行端配置里用户可改的设备名（与 Cocoder 设备列表同源），拿不到再兜底
      let desktopName = "";
      try {
        const cfg = await window.flopsCore?.getExecutorConfig?.();
        desktopName = String(cfg?.config?.device_name || "").trim();
      } catch {
        /* ignore */
      }
      let d = null;
      try {
        const r = await postRemoteMic("/api/remote_mic/invite", {
          phone_token_hash: phone.token_hash,
          desktop_name: desktopName || "Flops Desktop",
          desktop_device_id: String(desktopDeviceId || ""),
          conversation_id: String(conversationId || ""),
        });
        d = r.ok ? await r.json() : null;
      } catch {
        d = null;
      }
      const inviteId = d && d.invite_id != null ? String(d.invite_id) : "";
      // 请求在途期间用户已点取消（或组件清理）→ 补发 cancel 作废这张已送达的邀请
      if (!remoteMicRef.current) {
        if (inviteId) {
          void postRemoteMic(`/api/remote_mic/invite/${encodeURIComponent(inviteId)}/cancel`).catch(
            () => {},
          );
        }
        return;
      }
      if (!d || d.delivered !== true) {
        clearRemoteMic();
        flashDictationError(d?.reason ? `邀请未送达：${d.reason}` : "邀请未送达，请稍后重试");
        return;
      }
      // 极快的手机可能在 HTTP 响应前就 begin 了（phase 已建连）：只补 inviteId，不回退 phase
      {
        const cur = remoteMicRef.current;
        const next =
          cur.phase === "inviting"
            ? { ...cur, phase: "pending", inviteId }
            : cur.inviteId
              ? cur
              : { ...cur, inviteId };
        remoteMicRef.current = next;
        setRemoteMic(next);
      }
      clearRemoteInviteTimer();
      remoteInviteTimerRef.current = setTimeout(() => {
        remoteInviteTimerRef.current = null;
        if (remoteMicRef.current?.phase === "pending") {
          cancelRemoteInvite("手机长时间未响应，已取消邀请");
        }
      }, 60000);
    },
    [
      postRemoteMic,
      desktopDeviceId,
      conversationId,
      clearRemoteMic,
      clearRemoteInviteTimer,
      cancelRemoteInvite,
      flashDictationError,
    ],
  );

  // SSE remote_dictation（经 index.js 按 forward_device_id 过滤后派发）。多面板各挂一份监听，
  // 靠「只有发起邀请的 pill 才有 remoteMic 态」互相隔离；按住中再按 session_id 精确匹配。
  // per-press 事件流：连接级 accepted（手机进页，remote_mic.py）→ connected；每次按住一条
  // 新 WS（asr.py）：begin → recording（开灰字段）→ result 流入 → result.final 定稿
  // （finalizing）→ done commit 转正、回 connected；cancelled/error 也只结束这一次。
  // 连接级收尾：bye（手机关闭）清 chip；电脑自己断开走 stopRemoteDictation 本地清。
  useEffect(() => {
    const onRemoteDictation = (e) => {
      const detail = e?.detail || {};
      const cur = remoteMicRef.current;
      if (!cur) return; // 本 pill 没有进行中的手机语音会话
      const evName = String(detail.event || "");
      const setPhase = (next) => {
        remoteMicRef.current = next;
        setRemoteMic(next);
      };
      const inflight = cur.phase === "recording" || cur.phase === "finalizing";
      if (evName === "accepted") {
        // 手机进了录音页：pending→connected（清 60s 邀请定时器），chip 变「已连接」
        if (cur.phase !== "inviting" && cur.phase !== "pending") return;
        if (detail.inviteId && cur.inviteId && detail.inviteId !== cur.inviteId) return; // 别张邀请
        clearRemoteInviteTimer();
        remoteLastTextRef.current = "";
        setPhase({ ...cur, phase: "connected", sessionId: "" });
        return;
      }
      if (evName === "begin") {
        // 手机按住：新的一次听写开始（sessionId 每次都换，取 begin 带来的新值）
        const sid = String(detail.sessionId || "");
        if (cur.phase === "inviting" || cur.phase === "pending") {
          // 漏掉 accepted（或旧手机 App 建连即录）：begin 兼职建连信号
          if (detail.inviteId && cur.inviteId && detail.inviteId !== cur.inviteId) return;
          clearRemoteInviteTimer();
        } else if (cur.phase === "recording") {
          if (!sid || sid === cur.sessionId) return; // 同一次按住的重复 begin
          // 新的一次抢先到达（上一次的终态帧还在路上）：旧灰字就地转正
          composerRef.current?.dictationCommit(remoteLastTextRef.current || "");
        } else if (cur.phase === "finalizing") {
          // 上一次的 done 还没到、新的按住已开始：旧灰字就地转正
          composerRef.current?.dictationCommit(remoteLastTextRef.current || "");
        }
        remoteLastTextRef.current = "";
        composerRef.current?.dictationBegin();
        setPhase({ ...cur, phase: "recording", sessionId: sid });
        return;
      }
      // 其余事件都要求已建连；带 sessionId 的按 session 匹配（滤掉上一次按住的迟到帧）
      if (cur.phase === "inviting" || cur.phase === "pending") return;
      if (detail.sessionId && cur.sessionId && detail.sessionId !== cur.sessionId) return;
      if (evName === "result") {
        let now = cur;
        if (now.phase === "connected") {
          // 兜底：begin 帧丢失时首个 result 隐式开录
          composerRef.current?.dictationBegin();
          now = { ...now, phase: "recording", sessionId: String(detail.sessionId || "") };
          setPhase(now);
        }
        remoteLastTextRef.current = String(detail.text || "");
        composerRef.current?.dictationUpdate(remoteLastTextRef.current);
        if (detail.final && now.phase === "recording") {
          // 这一次已定稿：mic 先回灰，commit 等紧随其后的 done
          setPhase({ ...now, phase: "finalizing" });
        }
      } else if (evName === "done") {
        // 这一次按住结束：灰字转正、chip 回已连接态（连接仍在，等下一次按住）
        if (inflight) {
          const finalText =
            typeof detail.text === "string" ? detail.text : remoteLastTextRef.current || "";
          composerRef.current?.dictationCommit(finalText);
          remoteLastTextRef.current = "";
          setPhase({ ...cur, phase: "connected", sessionId: "" });
          requestAnimationFrame(() => composerRef.current?.focus());
        }
      } else if (evName === "cancelled" || evName === "cancel") {
        // 这一次被放弃：在录灰字丢弃，连接与已转正的文本不受影响（cancel 为旧事件名兼容）
        if (inflight) {
          composerRef.current?.dictationCancel();
          remoteLastTextRef.current = "";
          setPhase({ ...cur, phase: "connected", sessionId: "" });
        }
      } else if (evName === "error") {
        // 这一次出错：已有灰字转正保留，连接不断（手机侧同样回到待按住态）
        if (inflight) {
          composerRef.current?.dictationCommit(remoteLastTextRef.current || "");
          remoteLastTextRef.current = "";
          setPhase({ ...cur, phase: "connected", sessionId: "" });
        }
        flashDictationError(
          detail.message ? `手机语音输入出错：${detail.message}` : "手机语音输入出错",
        );
      } else if (evName === "bye") {
        // 手机关闭录音页：连接结束，清 chip（在途灰字防御性转正）
        if (inflight) {
          composerRef.current?.dictationCommit(remoteLastTextRef.current || "");
        }
        clearRemoteMic();
        requestAnimationFrame(() => composerRef.current?.focus());
      }
    };
    window.addEventListener("flopsRemoteDictation", onRemoteDictation);
    return () => window.removeEventListener("flopsRemoteDictation", onRemoteDictation);
  }, [composerRef, clearRemoteInviteTimer, clearRemoteMic, flashDictationError]);

  // 切换对话 / 卸载：pending 作废邀请；已建连写 disconnected 标记 + 打断在录的一次
  // （fire-and-forget），本地态清空
  useEffect(() => {
    return () => {
      const cur = remoteMicRef.current;
      if (!cur) return;
      if (cur.phase === "inviting" || cur.phase === "pending") {
        if (cur.inviteId) {
          void postRemoteMic(
            `/api/remote_mic/invite/${encodeURIComponent(cur.inviteId)}/cancel`,
          ).catch(() => {});
        }
      } else {
        if (cur.sessionId) {
          void postRemoteMic(
            `/api/remote_mic/session/${encodeURIComponent(cur.sessionId)}/stop`,
          ).catch(() => {});
        }
        if (cur.inviteId) {
          void postRemoteMic(
            `/api/remote_mic/invite/${encodeURIComponent(cur.inviteId)}/disconnect`,
          ).catch(() => {});
        }
      }
      clearRemoteMic();
    };
  }, [conversationId, postRemoteMic, clearRemoteMic]);

  // -------------------- 麦克风设备选择（长按弹出，向上展开） --------------------
  const [selectedMicId, setSelectedMicId] = useState(() => getPreferredMicDeviceId());
  const selectedMicIdRef = useRef(selectedMicId);
  selectedMicIdRef.current = selectedMicId;
  const [micMenuOpen, setMicMenuOpen] = useState(false);
  useEscClaim(micMenuOpen);
  const [micDevices, setMicDevices] = useState([]);
  const [micDevicesLoading, setMicDevicesLoading] = useState(false);
  const micWrapRef = useRef(null);
  const micLongPressTimerRef = useRef(null);
  const micLongPressFiredRef = useRef(false);
  const micPressedRef = useRef(false);

  const openMicMenu = useCallback(async () => {
    setMicMenuOpen(true);
    setMicDevicesLoading(true);
    // 本机设备枚举与手机列表并行加载，各自更新自己的 loading 态，互不拖慢
    await Promise.allSettled([
      (async () => {
        try {
          const devices = await enumerateMicDevices({ requestPermission: true });
          setMicDevices(devices);
        } finally {
          setMicDevicesLoading(false);
        }
      })(),
      loadPhoneMics(),
    ]);
  }, [loadPhoneMics]);

  const clearMicLongPressTimer = useCallback(() => {
    if (micLongPressTimerRef.current) {
      clearTimeout(micLongPressTimerRef.current);
      micLongPressTimerRef.current = null;
    }
  }, []);

  // 松手/离开/取消：标记未按下并清计时器，同时释放指针捕获
  const endMicPress = useCallback(
    (e) => {
      micPressedRef.current = false;
      clearMicLongPressTimer();
      try {
        if (e?.pointerId != null) e.currentTarget?.releasePointerCapture?.(e.pointerId);
      } catch {
        /* ignore */
      }
    },
    [clearMicLongPressTimer],
  );

  const onMicPointerDown = useCallback(
    (e) => {
      // 关键：只在“真正按下”时启动长按计时。hover / pointermove 的 e.buttons 为 0，直接忽略；
      // 非主键（右键/中键）也忽略。捕获指针以保证之后一定能收到 pointerup。
      if (e.buttons === 0) return; // 无按压位 = 悬停，绝不触发
      if (e.button != null && e.button !== 0) return; // 非主键
      if (disabled) return;
      micPressedRef.current = true;
      micLongPressFiredRef.current = false;
      try {
        e.currentTarget?.setPointerCapture?.(e.pointerId);
      } catch {
        /* ignore */
      }
      clearMicLongPressTimer();
      micLongPressTimerRef.current = setTimeout(() => {
        micLongPressTimerRef.current = null;
        if (!micPressedRef.current) return; // 计时到点时已松开 → 不弹菜单
        micLongPressFiredRef.current = true;
        void openMicMenu();
      }, MIC_LONG_PRESS_MS);
    },
    [disabled, clearMicLongPressTimer, openMicMenu],
  );

  const handleMicButtonClick = useCallback(() => {
    if (micLongPressFiredRef.current) {
      micLongPressFiredRef.current = false; // 这是长按，不当作点击
      return;
    }
    void onMicClick();
  }, [onMicClick]);

  const handleSelectMic = useCallback(
    (deviceId) => {
      setSelectedMicId(deviceId);
      setPreferredMicDeviceId(deviceId);
      setMicMenuOpen(false);
      requestAnimationFrame(() => composerRef.current?.focus());
    },
    [composerRef],
  );

  // 菜单打开时：Esc / 点击外部关闭
  useEffect(() => {
    if (!micMenuOpen) return undefined;
    const onKey = (e) => {
      if (e.key === "Escape") setMicMenuOpen(false);
    };
    const onDown = (e) => {
      const el = micWrapRef.current;
      if (!el || el.contains(e.target)) return;
      setMicMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [micMenuOpen]);

  useEffect(() => () => clearMicLongPressTimer(), [clearMicLongPressTimer]);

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
          onOpenCoplanner={onOpenCoplanner}
          onOpenCocoder={onOpenCocoder}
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
        {/* 邀请 chip 只在 inviting/pending 显示；accepted 后撤下，连接状态全由 mic 图标
            蓝色表达（静态蓝=已连接空闲、脉冲蓝=手机按住中，点击即断开） */}
        {remoteMic && (remoteMic.phase === "inviting" || remoteMic.phase === "pending") ? (
          <div className="composer-remote-mic-chip" role="status">
            <span className="composer-remote-mic-chip__icon" aria-hidden="true">
              📱
            </span>
            <span className="composer-remote-mic-chip__text">
              {remoteMic.phase === "inviting"
                ? `正在邀请 ${remoteMic.phoneName}…`
                : `已发送邀请到 ${remoteMic.phoneName}…`}
            </span>
            <button
              type="button"
              className="composer-remote-mic-chip__action"
              onMouseDown={(e) => {
                /* mousedown 防 editor blur，与菜单项一致 */
                e.preventDefault();
                cancelRemoteInvite();
              }}
            >
              取消
            </button>
          </div>
        ) : null}
        <div className="composer-mic-wrap" ref={micWrapRef}>
          <button
            type="button"
            onClick={handleMicButtonClick}
            onPointerDown={onMicPointerDown}
            onPointerUp={endMicPress}
            onPointerLeave={endMicPress}
            onPointerCancel={endMicPress}
            onContextMenu={(e) => e.preventDefault()}
            disabled={disabled || dictationState === "finalizing"}
            aria-pressed={dictationActive}
            aria-haspopup="menu"
            aria-expanded={micMenuOpen}
            className={`composer-mic-button${dictationActive ? " is-dictation" : ""}${
              dictationState === "finalizing" ? " is-finalizing" : ""
            }${
              remoteMic
                ? remoteMic.phase === "recording"
                  ? " is-remote-recording"
                  : remoteMic.phase === "connected" || remoteMic.phase === "finalizing"
                    ? " is-remote-idle"
                    : "" // inviting/pending：邀请 chip 在场，图标保持默认色
                : ""
            }`}
            aria-label={
              remoteMic
                ? remoteMic.phase === "inviting" || remoteMic.phase === "pending"
                  ? "取消手机邀请"
                  : `${remoteMic.phoneName} 已连接 · 点击断开`
                : dictationActive
                  ? dictationState === "finalizing"
                    ? "正在定稿…"
                    : "结束语音输入"
                  : "语音输入（长按选择麦克风）"
            }
            title={
              remoteMic
                ? remoteMic.phase === "inviting" || remoteMic.phase === "pending"
                  ? "取消手机邀请"
                  : `${remoteMic.phoneName} 已连接 · 点击断开`
                : dictationActive
                  ? "结束语音输入"
                  : "语音输入（长按选择麦克风）"
            }
          >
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
          </button>
          {micMenuOpen ? (
            <div className="composer-mic-menu" role="menu" aria-label="选择麦克风设备">
              <div className="composer-mic-menu__header">麦克风设备</div>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!selectedMicId}
                className={`composer-mic-menu__item${!selectedMicId ? " is-selected" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  handleSelectMic("");
                }}
              >
                <span className="composer-mic-menu__check" aria-hidden="true">
                  {!selectedMicId ? "✓" : ""}
                </span>
                <span className="composer-mic-menu__label">系统默认</span>
              </button>
              {micDevicesLoading && micDevices.length === 0 ? (
                <div className="composer-mic-menu__hint">正在获取设备…</div>
              ) : micDevices.length === 0 ? (
                <div className="composer-mic-menu__hint">未找到可用麦克风</div>
              ) : (
                micDevices.map((d) => (
                  <button
                    key={d.deviceId || d.label}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selectedMicId === d.deviceId}
                    className={`composer-mic-menu__item${
                      selectedMicId === d.deviceId ? " is-selected" : ""
                    }`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      handleSelectMic(d.deviceId);
                    }}
                  >
                    <span className="composer-mic-menu__check" aria-hidden="true">
                      {selectedMicId === d.deviceId ? "✓" : ""}
                    </span>
                    <span className="composer-mic-menu__label">{d.label}</span>
                  </button>
                ))
              )}
              <div className="composer-mic-menu__divider" role="separator" />
              <div className="composer-mic-menu__header">手机麦克风</div>
              {phoneMicsLoading && phoneMics.length === 0 ? (
                <div className="composer-mic-menu__hint">正在获取手机…</div>
              ) : phoneMics.length === 0 ? (
                <div className="composer-mic-menu__hint">没有可用的手机</div>
              ) : (
                phoneMics.map((p) => {
                  const offline = p.availability === "offline";
                  return (
                    <button
                      key={p.token_hash}
                      type="button"
                      role="menuitem"
                      disabled={offline}
                      className={`composer-mic-menu__item composer-mic-menu__item--phone${
                        offline ? " is-offline" : ""
                      }`}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        void handleSelectPhoneMic(p);
                      }}
                    >
                      <span className="composer-mic-menu__check" aria-hidden="true" />
                      <span className="composer-mic-menu__label">
                        {String(p.device_name || "").trim() || "手机"}
                      </span>
                      <span className="composer-mic-menu__badge">
                        {offline ? "离线" : p.availability === "wakeable" ? "可唤醒" : "在线"}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          ) : null}
        </div>
        <button
          type={isStopMode ? "button" : "submit"}
          onClick={isStopMode ? onStop : undefined}
          disabled={isStopMode ? false : loading ? isEmpty : !canSend}
          className={`send-button${isStopMode ? " is-stop" : ""}`}
          aria-label={isStopMode ? "Stop" : "Send"}
        >
          {isStopMode ? "■" : "↑"}
        </button>
      </div>
    </form>
  );
}
