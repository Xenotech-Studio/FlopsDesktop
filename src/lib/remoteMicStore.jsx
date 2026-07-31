import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

/**
 * 跨设备语音输入（手机麦克风）的**全局单例**状态。
 *
 * 手机与账号绑定，不与某个对话绑定：一旦手机接受邀请建连，连接就是整个 Desktop
 * 唯一的一条。任何对话窗的 mic 按钮读同一份 remoteMic 态（同一个蓝色 mic），点任何
 * 一个都断开这条连接；灰字/听写文本总是流入**当前活跃对话窗**的 composer，而非当初
 * 发起邀请的那个。这取代了旧的「每个 pill 各持一份 remoteMic state、靠只有发起者有态
 * 来互相隔离」的模型（那会让每个对话都能独立建连、出现多个蓝色 mic）。
 *
 * - 连接态（phase/inviteId/sessionId/phoneName）、连接级 ref、SSE 事件机、邀请超时
 *   定时器全部提到这里，Provider 生命周期 = app 生命周期，单一 flopsRemoteDictation
 *   监听。
 * - 活跃 composer 由各 ChatConversationPanel 在 isActive 时经 setActiveComposer 注册；
 *   store 的 dictationBegin/Update/Commit/Cancel 一律打到它身上。
 * - index.js 已按 forward_device_id(=本机 device_id) 过滤后派发 flopsRemoteDictation，
 *   本就不带 conversation_id，故此处直接消费即为「推给当前活跃窗口」。
 */

const noop = () => {};

// 两套 context 刻意分开：
//  - State：remoteMic 态 + 交互动作，随手机按住阶段变化 → pill 订阅（渲染那个蓝色 mic）。
//  - Registry：注册「当前活跃 composer」的两个 setter，identity 恒稳 → panel 订阅但永不
//    因 remoteMic 变化而重渲染（ChatConversationPanel 极重，不能随每次 phase 翻动重跑）。
const DEFAULT_STATE = {
  remoteMic: null,
  remoteMicError: "",
  startRemoteInvite: async () => {},
  cancelRemoteInvite: noop,
  stopRemoteDictation: noop,
  handleRemoteMicClick: noop,
};
const DEFAULT_REGISTRY = {
  setActiveComposer: noop,
  clearActiveComposer: noop,
  getActiveComposer: () => null,
};

const RemoteMicStateContext = createContext(DEFAULT_STATE);
const RemoteMicRegistryContext = createContext(DEFAULT_REGISTRY);

/** pill 用：读 remoteMic 态 + 邀请/取消/断开动作 */
export function useRemoteMic() {
  return useContext(RemoteMicStateContext);
}

/** panel 用：注册当前活跃 composer（stable，订阅它不会因 remoteMic 变化而重渲染）。
 *  getActiveComposer 供本地听写 store（localDictationStore）读同一份活跃 composer。 */
export function useRemoteMicRegistry() {
  return useContext(RemoteMicRegistryContext);
}

export function RemoteMicProvider({ session, children }) {
  // session 经 ref 读取：token/base/device 变化不触发下面这些 stable 回调重建，
  // 也就不重挂 SSE 监听（连接是长命的，重挂会丢事件）。
  const sessionRef = useRef(session);
  sessionRef.current = session;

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

  // 当前活跃对话窗的 composerRef（ref-of-ref）：灰字往这里灌
  const activeComposerRef = useRef(null);
  const getActiveComposer = useCallback(() => activeComposerRef.current?.current || null, []);

  const setActiveComposer = useCallback((ref) => {
    activeComposerRef.current = ref || null;
  }, []);
  const clearActiveComposer = useCallback((ref) => {
    if (activeComposerRef.current === ref) activeComposerRef.current = null;
  }, []);

  const [remoteMicError, setRemoteMicError] = useState("");
  const remoteMicErrorTimerRef = useRef(null);
  const flashRemoteMicError = useCallback((message) => {
    setRemoteMicError(message);
    if (remoteMicErrorTimerRef.current) clearTimeout(remoteMicErrorTimerRef.current);
    remoteMicErrorTimerRef.current = setTimeout(() => setRemoteMicError(""), 4000);
  }, []);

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

  const postRemoteMic = useCallback((path, body) => {
    const s = sessionRef.current || {};
    const base = String(s.server_base_url || "").trim().replace(/\/$/, "");
    const tok = String(s.access_token || "").trim();
    const dev = String(s.device_id || "").trim();
    const headers = { "Content-Type": "application/json" };
    if (tok) headers.Authorization = `Bearer ${tok}`;
    if (dev) headers["X-Flops-Device-Id"] = dev;
    return fetch(`${base}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body || {}),
    });
  }, []);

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
      if (reasonMsg) flashRemoteMicError(reasonMsg);
    },
    [postRemoteMic, clearRemoteMic, flashRemoteMicError],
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
      getActiveComposer()?.dictationCommit(remoteLastTextRef.current || "");
    }
    clearRemoteMic();
    requestAnimationFrame(() => getActiveComposer()?.focus?.());
  }, [postRemoteMic, clearRemoteMic, getActiveComposer]);

  /** mic 按钮点击 / chip 按钮的远程分支：邀请中 = 取消，已建连 = 断开 */
  const handleRemoteMicClick = useCallback(() => {
    const cur = remoteMicRef.current;
    if (!cur) return;
    if (cur.phase === "inviting" || cur.phase === "pending") cancelRemoteInvite();
    else stopRemoteDictation();
  }, [cancelRemoteInvite, stopRemoteDictation]);

  /** 选中某台手机 → POST invite → 手机接受后经 SSE 驱动 dictation 灰字。
   *  全局单例：已有邀请/会话进行中时忽略再次发起。conversationId 只作为邀请元数据传给
   *  服务端（手机侧展示 / 落库），不参与灰字路由——路由永远看当前活跃 composer。 */
  const startRemoteInvite = useCallback(
    async (phone, conversationId) => {
      if (remoteMicRef.current) return; // 已有邀请/会话进行中（全局唯一）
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
          // 新选择键：beacon device_id（Android 走这条；后端有 device_id 即优先新路径，
          // 由目标设备 beacon 在线态选 SSE / APNs 通道）。同时带 phone_token_hash 兜旧 iOS
          // token 记录（无 device_id 时后端回退老路径）。二者皆空后端会 400。
          device_id: String(phone?.device_id || ""),
          phone_token_hash: String(phone?.token_hash || ""),
          desktop_name: desktopName || "Flops Desktop",
          desktop_device_id: String(sessionRef.current?.device_id || ""),
          conversation_id: String(conversationId || ""),
        });
        d = r.ok ? await r.json() : null;
      } catch {
        d = null;
      }
      const inviteId = d && d.invite_id != null ? String(d.invite_id) : "";
      // 请求在途期间用户已点取消（或清理）→ 补发 cancel 作废这张已送达的邀请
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
        flashRemoteMicError(d?.reason ? `邀请未送达：${d.reason}` : "邀请未送达，请稍后重试");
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
    [postRemoteMic, clearRemoteMic, clearRemoteInviteTimer, cancelRemoteInvite, flashRemoteMicError],
  );

  // SSE remote_dictation（经 index.js 按 forward_device_id 过滤后派发，本就不带 conversation_id）。
  // 单条全局监听：命中的灰字全部打到当前活跃 composer。
  // per-press 事件流：连接级 accepted（手机进页，remote_mic.py）→ connected；每次按住一条
  // 新 WS（asr.py）：begin → recording（开灰字段）→ result 流入 → result.final 定稿
  // （finalizing）→ done commit 转正、回 connected；cancelled/error 也只结束这一次。
  // 连接级收尾：bye（手机关闭）清 chip；电脑自己断开走 stopRemoteDictation 本地清。
  useEffect(() => {
    const onRemoteDictation = (e) => {
      const detail = e?.detail || {};
      const cur = remoteMicRef.current;
      if (!cur) return; // 没有进行中的手机语音会话
      const composer = () => getActiveComposer();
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
          composer()?.dictationCommit(remoteLastTextRef.current || "");
        } else if (cur.phase === "finalizing") {
          // 上一次的 done 还没到、新的按住已开始：旧灰字就地转正
          composer()?.dictationCommit(remoteLastTextRef.current || "");
        }
        remoteLastTextRef.current = "";
        composer()?.dictationBegin();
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
          composer()?.dictationBegin();
          now = { ...now, phase: "recording", sessionId: String(detail.sessionId || "") };
          setPhase(now);
        }
        remoteLastTextRef.current = String(detail.text || "");
        composer()?.dictationUpdate(remoteLastTextRef.current);
        if (detail.final && now.phase === "recording") {
          // 这一次已定稿：mic 先回灰，commit 等紧随其后的 done
          setPhase({ ...now, phase: "finalizing" });
        }
      } else if (evName === "done") {
        // 这一次按住结束：灰字转正、chip 回已连接态（连接仍在，等下一次按住）
        if (inflight) {
          const finalText =
            typeof detail.text === "string" ? detail.text : remoteLastTextRef.current || "";
          composer()?.dictationCommit(finalText);
          remoteLastTextRef.current = "";
          setPhase({ ...cur, phase: "connected", sessionId: "" });
          requestAnimationFrame(() => composer()?.focus?.());
        }
      } else if (evName === "cancelled" || evName === "cancel") {
        // 这一次被放弃：在录灰字丢弃，连接与已转正的文本不受影响（cancel 为旧事件名兼容）
        if (inflight) {
          composer()?.dictationCancel();
          remoteLastTextRef.current = "";
          setPhase({ ...cur, phase: "connected", sessionId: "" });
        }
      } else if (evName === "error") {
        // 这一次出错：已有灰字转正保留，连接不断（手机侧同样回到待按住态）
        if (inflight) {
          composer()?.dictationCommit(remoteLastTextRef.current || "");
          remoteLastTextRef.current = "";
          setPhase({ ...cur, phase: "connected", sessionId: "" });
        }
        flashRemoteMicError(
          detail.message ? `手机语音输入出错：${detail.message}` : "手机语音输入出错",
        );
      } else if (evName === "bye") {
        // 手机关闭录音页：连接结束，清 chip（在途灰字防御性转正）
        if (inflight) {
          composer()?.dictationCommit(remoteLastTextRef.current || "");
        }
        clearRemoteMic();
        requestAnimationFrame(() => composer()?.focus?.());
      }
    };
    window.addEventListener("flopsRemoteDictation", onRemoteDictation);
    return () => window.removeEventListener("flopsRemoteDictation", onRemoteDictation);
  }, [getActiveComposer, clearRemoteInviteTimer, clearRemoteMic, flashRemoteMicError]);

  // Provider 卸载（≈ app 退出）时收尾一条在场连接：pending 作废邀请；已建连写 disconnected
  // 标记 + 打断在录的一次（fire-and-forget）。切对话不再卸载连接——这才是全局单例的意义。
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
      if (remoteMicErrorTimerRef.current) clearTimeout(remoteMicErrorTimerRef.current);
    };
  }, [postRemoteMic]);

  const stateValue = useMemo(
    () => ({
      remoteMic,
      remoteMicError,
      startRemoteInvite,
      cancelRemoteInvite,
      stopRemoteDictation,
      handleRemoteMicClick,
    }),
    [
      remoteMic,
      remoteMicError,
      startRemoteInvite,
      cancelRemoteInvite,
      stopRemoteDictation,
      handleRemoteMicClick,
    ],
  );

  // setter/getter 都是 useCallback([]) → 此 memo 恒不重算，registry identity 永远稳定
  const registryValue = useMemo(
    () => ({ setActiveComposer, clearActiveComposer, getActiveComposer }),
    [setActiveComposer, clearActiveComposer, getActiveComposer],
  );

  return (
    <RemoteMicRegistryContext.Provider value={registryValue}>
      <RemoteMicStateContext.Provider value={stateValue}>{children}</RemoteMicStateContext.Provider>
    </RemoteMicRegistryContext.Provider>
  );
}
