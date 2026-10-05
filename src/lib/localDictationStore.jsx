import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useRemoteMicRegistry } from "./remoteMicStore.jsx";
import { VoiceDictationSession, getPreferredMicDeviceId } from "../utils/voiceDictation.js";
import {
  WAKE_TURN_MAX_MS,
  WAKE_TURN_NO_SPEECH_MS,
  WAKE_TURN_SEGMENT_SILENCE_MS,
} from "../utils/wakeWord/turnConfig.js";
import { decideWakeSegment } from "../utils/wakeWord/endCommand.js";

/**
 * 本地（内置电脑麦克风）语音听写的**全局单例**状态，与 remoteMicStore（手机麦克风）同构。
 *
 * 旧模型：每个 DesktopChatComposerPill 各持一份 VoiceDictationSession + dictationState，
 * 切对话时 pill 卸载/重挂，cleanup 里 cancel 掉会话 → mic 熄灭、听写中断。用户要的是相反：
 * 切对话时 mic 保持红、光标移到新对话的 composer、听写继续。
 *
 * 新模型（本 store）：
 * - 会话实例 / dictationState（idle/starting/recording/finalizing）/ 错误提到这里，
 *   Provider 生命周期 = app 生命周期，切对话不再卸载会话。
 * - 活跃 composer 复用 remoteMicStore 的同一套注册（各 ChatConversationPanel 在 isActive 时
 *   经 setActiveComposer 注册；本 store 经 useRemoteMicRegistry().getActiveComposer 读取）——
 *   手机语音与本地听写共用一份「当前活跃 composer」，无需第二套 registry。
 * - 灰字/听写文本一律打到当前活跃 composer 的 dictationBegin/Update/Commit/Cancel。切对话时
 *   活跃 composer 句柄变化被侦测到（面板常驻 → 句柄按面板恒稳，仅切对话时变），旧窗在途灰字
 *   丢弃、新窗开新锚点续接，session 不断。
 */

const noop = () => {};

const DEFAULT_STATE = {
  dictationState: "idle",
  dictationError: "",
  locked: false,
  dictationSpeaking: false,
  startLocalDictation: async () => {},
  stopLocalDictation: noop,
  cancelLocalDictation: noop,
  lockDictation: noop,
  unlockDictation: noop,
  flushDictationForSend: noop,
  startWakeTurn: async () => null,
};

// 锁定模式下会话意外失败（非主动解锁）时的自动重启上限：连续这么多次仍拉不起就放弃锁定，
// 避免麦克风权限被永久拒绝等情形下无限重连。
const RELOCK_MAX_ATTEMPTS = 3;
const RELOCK_DELAY_MS = 500;
// 待命唤醒后一轮的分段 / 久未开口 / 总时长 / 结束词参数见 utils/wakeWord/turnConfig.js（与普通听写分开）。

const LocalDictationContext = createContext(DEFAULT_STATE);

/** pill 用：读本地听写态 + 启停动作 */
export function useLocalDictation() {
  return useContext(LocalDictationContext);
}

export function LocalDictationProvider({ session, children }) {
  // session 经 ref 读取：token/base 变化不触发下面 stable 回调重建。
  const sessionRef = useRef(session);
  sessionRef.current = session;

  // 复用 remoteMicStore 的活跃 composer 注册（panel 已在那儿注册；此处只读）。
  const { getActiveComposer, getActiveSender } = useRemoteMicRegistry();

  const [dictationState, setDictationState] = useState("idle");
  const dictationStateRef = useRef("idle");
  const setDictation = useCallback((next) => {
    dictationStateRef.current = next;
    setDictationState(next);
  }, []);

  // 锁定（连续免手）态：mic 常驻、发送不停、VAD 自动分段（见 voiceDictation.js continuous）。
  const [locked, setLocked] = useState(false);
  const lockedRef = useRef(false);
  const setLockedState = useCallback((v) => {
    lockedRef.current = v;
    setLocked(v);
  }, []);
  // VAD 说话/静音（锁定时供 mic 图标呼吸态），非锁定恒 false。
  const [dictationSpeaking, setDictationSpeaking] = useState(false);
  // 锁定会话意外失败后的自动重启计数/定时器。
  const relockRef = useRef({ count: 0, timer: null });
  // 打破 createSession ↔ startSession 互引用：重启走 ref 读最新 startSession。
  const startSessionRef = useRef(null);

  // 当前进行中的 VoiceDictationSession（null=空闲）。
  const sessionInstanceRef = useRef(null);
  // 最近一次 dictationBegin 打在哪个 composer 句柄上——用于侦测切对话时的换绑。
  const boundComposerRef = useRef(null);
  // 进行中的待命唤醒一轮的收尾函数（见 startWakeTurn）；会话被别的路径拆掉时据此通知待命层。
  const wakeTurnEndRef = useRef(null);

  const [dictationError, setDictationError] = useState("");
  const dictationErrorTimerRef = useRef(null);
  const flashDictationError = useCallback((message) => {
    setDictationError(message);
    if (dictationErrorTimerRef.current) clearTimeout(dictationErrorTimerRef.current);
    dictationErrorTimerRef.current = setTimeout(() => setDictationError(""), 4000);
  }, []);

  // 取当前活跃 composer；若它与上次 begin 的不同（切了对话），旧窗在途灰字丢弃、新窗开新
  // 锚点续接，后续 result 灌到新窗。mic 不断、session 续跑。
  const bindActiveComposer = useCallback(() => {
    const composer = getActiveComposer();
    if (!composer) return null;
    if (boundComposerRef.current !== composer) {
      const prev = boundComposerRef.current;
      if (prev) {
        try {
          prev.dictationCancel();
        } catch {
          /* 旧窗已卸载/无锚点：忽略 */
        }
      }
      composer.dictationBegin();
      boundComposerRef.current = composer;
    }
    return composer;
  }, [getActiveComposer]);

  const clearRelockTimer = useCallback(() => {
    if (relockRef.current.timer) {
      clearTimeout(relockRef.current.timer);
      relockRef.current.timer = null;
    }
  }, []);

  // 立即拆除会话（不等服务端最后一帧）。keepText=true：把在途灰字（session.lastText，即最近
  // 一帧 onResult 的文本）就地转正留在 composer 里；false：丢弃灰字。
  //
  // 注意：传给 dictationCommit/dictationCancel 的文本只是**兜底**。灰字锚点是活的 Slate 节点，
  // 用户可以直接在上面改字；composer 侧会回读锚点实际内容，判定用户手改过就原地转正保留他的
  // 版本，忽略这里这份（识别侧的、已过时的）lastText。见 MiniSlateComposer.isDictationEdited。
  const teardownLocalDictation = useCallback(
    (keepText) => {
      const s = sessionInstanceRef.current;
      if (!s) return;
      // 先读再 cancel：cancel 会拆掉会话，lastText 之后不再更新。
      const interim = keepText ? String(s.lastText || "") : "";
      s.cancel();
      sessionInstanceRef.current = null;
      if (keepText) {
        // 与 onDone 同构：切过对话则先换绑（旧窗灰字丢弃、新窗开锚点）再转正。
        bindActiveComposer()?.dictationCommit(interim);
      } else {
        getActiveComposer()?.dictationCancel();
      }
      boundComposerRef.current = null;
      setDictationSpeaking(false);
      setDictation("idle");
      wakeTurnEndRef.current?.("interrupted");
    },
    [getActiveComposer, bindActiveComposer, setDictation],
  );

  const stopLocalDictation = useCallback(
    (commit) => {
      const s = sessionInstanceRef.current;
      if (!s) return;
      if (commit) {
        // 说完了：停采集、发 finish，等最终 result+done 由 onDone 转正（state→finalizing→idle）。
        // 连续会话下 stop() 会同时拆掉常驻麦克风并把进行中的一段定稿（= 解锁收尾）。
        s.stop();
        setDictation("finalizing");
      } else {
        // 发送路径：不等火山引擎最后一帧（mic 立即变灰），但已识别的灰字必须先转正成正文，
        // 否则随后的 requestSubmit 读 composer 时语音内容已被 dictationCancel 抹掉。
        teardownLocalDictation(true);
      }
    },
    [teardownLocalDictation, setDictation],
  );

  // 真·放弃：在途灰字一并丢弃（当前无调用方，保留给「取消听写」类入口）。
  const cancelLocalDictation = useCallback(
    () => teardownLocalDictation(false),
    [teardownLocalDictation],
  );

  // 建会话：continuous=false 为「按一下说一段」（原行为），=true 为锁定连续（mic 常驻、VAD 分段）。
  // onResult/onSegment*/onDone/onError 全走当前活跃 composer 的灰字锚点，切对话由 bindActiveComposer 换绑。
  const createSession = useCallback(
    (continuous) => {
      const s0 = sessionRef.current || {};
      const session = new VoiceDictationSession({
        token: String(s0.access_token || ""),
        serverBaseUrl: String(s0.server_base_url || ""),
        deviceId: getPreferredMicDeviceId(),
        continuous,
        onResult: (text) => {
          // 每帧取当前活跃 composer：切了对话则换绑到新窗后再灌灰字。
          bindActiveComposer()?.dictationUpdate(text);
        },
        // 连续：新一段开始（检测到说话）→ 在当前活跃 composer 开一个全新灰字锚点。
        onSegmentStart: () => {
          const composer = getActiveComposer();
          if (composer) {
            composer.dictationBegin();
            boundComposerRef.current = composer;
          }
        },
        // 连续：一段静音收束（拿到最终文本）→ 灰字转正、清锚点让下段重开；会话继续、mic 不断。
        onSegmentEnd: (finalText) => {
          bindActiveComposer()?.dictationCommit(finalText || "");
          boundComposerRef.current = null;
          setDictationSpeaking(false);
          requestAnimationFrame(() => getActiveComposer()?.focus?.());
        },
        onVad: (speaking) => setDictationSpeaking(speaking),
        onDone: (finalText) => {
          if (sessionInstanceRef.current === session) sessionInstanceRef.current = null;
          bindActiveComposer()?.dictationCommit(finalText || "");
          boundComposerRef.current = null;
          setDictationSpeaking(false);
          setDictation("idle");
          requestAnimationFrame(() => getActiveComposer()?.focus?.());
        },
        onError: (message) => {
          if (sessionInstanceRef.current === session) sessionInstanceRef.current = null;
          bindActiveComposer()?.dictationCommit(session.lastText || "");
          boundComposerRef.current = null;
          setDictationSpeaking(false);
          setDictation("idle");
          flashDictationError(message);
          // 锁定中的非主动失败（网络抖动/识别错误）：保持锁定并自动重启，让 mic 续命。
          // 连续失败到上限则放弃锁定，避免权限被拒等情形无限重连。
          if (continuous && lockedRef.current) {
            const r = relockRef.current;
            r.count += 1;
            if (r.count > RELOCK_MAX_ATTEMPTS) {
              r.count = 0;
              setLockedState(false);
              return;
            }
            clearRelockTimer();
            r.timer = setTimeout(() => {
              r.timer = null;
              if (lockedRef.current) void startSessionRef.current?.(true);
            }, RELOCK_DELAY_MS);
          }
        },
      });
      return session;
    },
    [getActiveComposer, bindActiveComposer, flashDictationError, setDictation, setLockedState, clearRelockTimer],
  );

  // 拉起一路会话：先干净拆掉旧会话（不定稿，避免抢锚点），再按模式建新会话。
  const startSession = useCallback(
    async (continuous) => {
      if (sessionInstanceRef.current) {
        try {
          sessionInstanceRef.current.cancel();
        } catch {
          /* ignore */
        }
        sessionInstanceRef.current = null;
        wakeTurnEndRef.current?.("interrupted");
      }
      setDictation("starting");
      const composer = getActiveComposer();
      if (continuous) {
        // 连续：静音期无灰字，锚点等 onSegmentStart（检测到说话）再开。
        boundComposerRef.current = null;
      } else {
        composer?.dictationBegin();
        boundComposerRef.current = composer || null;
      }
      const session = createSession(continuous);
      sessionInstanceRef.current = session;
      await session.start();
      if (sessionInstanceRef.current === session && session.state === "recording") {
        setDictation("recording");
        relockRef.current.count = 0; // 成功拉起：清零自动重启计数
      }
    },
    [getActiveComposer, createSession, setDictation],
  );
  startSessionRef.current = startSession;

  const startLocalDictation = useCallback(async () => {
    if (dictationStateRef.current === "finalizing") return;
    // 锁定态下 mic 由 unlockDictation 收，普通点击不在此启停（pill 会走 unlock 分支）。
    if (lockedRef.current) return;
    if (dictationStateRef.current === "recording" || dictationStateRef.current === "starting") {
      // 再点一次 = 结束并定稿（与旧 pill 行为一致）。
      stopLocalDictation(true);
      return;
    }
    await startSession(false);
  }, [stopLocalDictation, startSession]);

  // 锁定：进入连续免手听写。取消任何在跑会话后以 continuous 拉起（长按滑动锁定触发）。
  const lockDictation = useCallback(() => {
    relockRef.current.count = 0;
    clearRelockTimer();
    setLockedState(true);
    void startSession(true);
  }, [setLockedState, clearRelockTimer, startSession]);

  // 解锁：退出连续态并把进行中的一段定稿（stop→onDone→转正+idle）。
  const unlockDictation = useCallback(() => {
    setLockedState(false);
    setDictationSpeaking(false);
    clearRelockTimer();
    const s = sessionInstanceRef.current;
    if (s) {
      s.stop();
      setDictation("finalizing");
    } else {
      setDictation("idle");
    }
  }, [setLockedState, clearRelockTimer, setDictation]);

  // 发送时调用（仅锁定态）：提交已把当前灰字读走，这里丢弃当前 ASR 段并清锚点，
  // 让后续语音开新段重识别，避免同段把已发文字续识别造成重复。mic/会话不断。
  const flushDictationForSend = useCallback(() => {
    const s = sessionInstanceRef.current;
    if (s && s.continuous) s.resetSegment();
    boundComposerRef.current = null;
    setDictationSpeaking(false);
  }, []);

  /**
   * 待命唤醒后的一轮对话（wakeWordStore 命中唤醒词后调用）：开一路连续会话，静音只用来给识别分段，
   * 每段定稿的文字转正、累积进当前活跃 composer，用户中途停多久都行。某段定稿文字的**结尾**是结束词
   * （「发送」「完毕」，见 turnConfig / endCommand）时剥掉结束词，并经活跃面板的发送入口（与手机端
   * 「发送」同一个 = 用户点发送）发出去，随即收会话；剥完输入框为空则不发、继续听。
   * 回车手动发送、长按退出待命照常可用（分别走 interrupted / cancelled）。ASR 连接只在唤醒之后才建。
   *
   * 返回 { cancel } 句柄；没有活跃对话窗、或已有听写在跑时直接返回 null（不开麦，也不回调 onEnd）。
   * 一旦开了会话，onEnd(outcome) 恰好调用一次（开麦失败也算：先回调 error 再返回 null）：
   * sent | timeout（久未开口 / 超过总时长上限，文字留在输入框不发）| stopped（用户点 mic 结束）|
   * error | interrupted（被发送键 / 锁定 / 新听写等其它路径拆掉）| cancelled（调 cancel）。
   */
  const startWakeTurn = useCallback(
    async ({ onEnd } = {}) => {
      if (sessionInstanceRef.current || lockedRef.current || dictationStateRef.current !== "idle") return null;
      if (!getActiveComposer()) return null;

      let session = null;
      let ended = false;
      let noSpeechTimer = null;
      let maxTimer = null;
      let segmentOpen = false; // VAD 判定在说话、当前有一段在识别
      let heardSpeech = false; // 已有一段识别出字：之后不再计「久未开口」，只受总时长上限约束
      const clearNoSpeech = () => {
        if (noSpeechTimer) clearTimeout(noSpeechTimer);
        noSpeechTimer = null;
      };
      const end = (outcome) => {
        if (ended) return;
        ended = true;
        clearNoSpeech();
        if (maxTimer) clearTimeout(maxTimer);
        if (wakeTurnEndRef.current === end) wakeTurnEndRef.current = null;
        // 只在会话仍归本轮时动共享态；已被别的路径拆掉/替换的就别把人家的 dictationState 打回 idle
        if (sessionInstanceRef.current === session) {
          // 超时 / 退出待命时还有在识别的一段：在途灰字转正留在输入框（不发送），别随会话一起丢
          if (boundComposerRef.current) bindActiveComposer()?.dictationCommit(session?.lastText || "");
          sessionInstanceRef.current = null;
          boundComposerRef.current = null;
          setDictationSpeaking(false);
          setDictation("idle");
        }
        session?.cancel();
        try {
          onEnd?.(outcome);
        } catch {
          /* 待命层回调抛错不影响收尾 */
        }
      };
      const armNoSpeech = () => {
        clearNoSpeech();
        if (heardSpeech) return;
        noSpeechTimer = setTimeout(() => {
          // 正在识别一段就别打断，等它收束
          if (!segmentOpen) end("timeout");
        }, WAKE_TURN_NO_SPEECH_MS);
      };

      const s0 = sessionRef.current || {};
      session = new VoiceDictationSession({
        token: String(s0.access_token || ""),
        serverBaseUrl: String(s0.server_base_url || ""),
        deviceId: getPreferredMicDeviceId(),
        continuous: true,
        // 静音只分段、不决定发送（发送靠结束词）；分段越短，结束词说完后发得越快
        vadSilenceMs: WAKE_TURN_SEGMENT_SILENCE_MS,
        onResult: (text) => {
          bindActiveComposer()?.dictationUpdate(text);
        },
        onSegmentStart: () => {
          segmentOpen = true;
          clearNoSpeech();
          const composer = getActiveComposer();
          if (composer) {
            composer.dictationBegin();
            boundComposerRef.current = composer;
          }
        },
        onSegmentEnd: (finalText) => {
          segmentOpen = false;
          // 只认定稿文字：中间结果可能是「把这个发送」而人还没说完「…给他」，按它触发会误发
          const { action, commitText } = decideWakeSegment(finalText);
          const composer = bindActiveComposer();
          composer?.dictationCommit(commitText);
          boundComposerRef.current = null;
          if (action === "noise") {
            // 只录到提示音/杂音：本轮继续等人开口
            armNoSpeech();
            return;
          }
          heardSpeech = true;
          clearNoSpeech();
          if (action !== "send") return; // 没说结束词：文字已累积进输入框，继续听
          if (!composer || composer.isEmpty?.()) return; // 剥完结束词什么都没有：不发空消息，继续听
          end("sent");
          // 与手机端「发送」同路径：等 Slate 写入落定后的下一帧再触发面板发送
          requestAnimationFrame(() => getActiveSender()?.());
        },
        onVad: (speaking) => setDictationSpeaking(speaking),
        onDone: (finalText) => {
          // 用户在本轮中点了 mic（stop）：定稿但不自动发送
          bindActiveComposer()?.dictationCommit(finalText || "");
          end("stopped");
        },
        onError: (message) => {
          bindActiveComposer()?.dictationCommit(session.lastText || "");
          flashDictationError(message);
          end("error");
        },
      });
      sessionInstanceRef.current = session;
      boundComposerRef.current = null;
      wakeTurnEndRef.current = end;
      setDictation("starting");
      await session.start();
      if (ended) return null;
      if (sessionInstanceRef.current === session && session.state === "recording") {
        setDictation("recording");
        armNoSpeech();
        maxTimer = setTimeout(() => end("timeout"), WAKE_TURN_MAX_MS); // 文字留在输入框、不发
      }
      return { cancel: () => end("cancelled") };
    },
    [getActiveComposer, getActiveSender, bindActiveComposer, flashDictationError, setDictation],
  );

  // Provider 卸载（≈ app 退出）时放弃进行中的听写。切对话不再卸载——这才是全局单例的意义。
  useEffect(() => {
    const relock = relockRef.current;
    return () => {
      if (sessionInstanceRef.current) {
        sessionInstanceRef.current.cancel();
        sessionInstanceRef.current = null;
      }
      if (dictationErrorTimerRef.current) clearTimeout(dictationErrorTimerRef.current);
      if (relock.timer) clearTimeout(relock.timer);
    };
  }, []);

  const value = useMemo(
    () => ({
      dictationState,
      dictationError,
      locked,
      dictationSpeaking,
      startLocalDictation,
      stopLocalDictation,
      cancelLocalDictation,
      lockDictation,
      unlockDictation,
      flushDictationForSend,
      startWakeTurn,
    }),
    [
      dictationState,
      dictationError,
      locked,
      dictationSpeaking,
      startLocalDictation,
      stopLocalDictation,
      cancelLocalDictation,
      lockDictation,
      unlockDictation,
      flushDictationForSend,
      startWakeTurn,
    ],
  );

  return <LocalDictationContext.Provider value={value}>{children}</LocalDictationContext.Provider>;
}
