import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useLocalDictation } from "./localDictationStore.jsx";
import { useRemoteMic } from "./remoteMicStore.jsx";
import { getPreferredMicDeviceId } from "../utils/voiceDictation.js";
import { createWakeWordEngine } from "../utils/wakeWord/engine.js";
import { WakeWordListener } from "../utils/wakeWord/wakeWordListener.js";

/**
 * 待命 / 语音唤醒模式的**全局单例**（与 localDictationStore / remoteMicStore 同构，Provider 生命周期
 * = app 生命周期，切对话不断）。
 *
 * - 手动开启后常驻监听电脑麦克风，在本机跑唤醒词（utils/wakeWord）。命中前音频只在本机算，
 *   不建 ASR 连接、不发任何请求。
 * - 命中 → 提示音 + 状态变「已唤醒」→ localDictationStore.startWakeTurn 开一轮：说一句、VAD 断句、
 *   转写进当前活跃对话的输入框并自动发送，回复照常在该对话里流出。
 * - 一轮结束（发出 / 超时没开口 / 被手动打断）后**回到待命**，直到用户手动退出。
 * - 关闭 = 停监听（track / AudioContext / 采集节点全关，真正释放麦克风）+ 释放推理会话。
 * - 不持久化：每次启动默认关，避免一开应用就常驻开麦。
 *
 * status：off | loading（加载模型/开麦中）| listening（待命）| awake（命中后这一轮进行中）
 */

const noop = () => {};

const DEFAULT_STATE = {
  standbyStatus: "off",
  standbyError: "",
  standbyNotice: "",
  wakePhrase: "",
  enableStandby: async () => {},
  disableStandby: noop,
};

const WakeWordContext = createContext(DEFAULT_STATE);

export function useWakeWordStandby() {
  return useContext(WakeWordContext);
}

/** 唤醒提示音：两声上扬短音，用一次性 AudioContext 播完即关（不碰采集那条管线） */
function playWakeChime() {
  try {
    const ctx = new AudioContext();
    const t0 = ctx.currentTime + 0.01;
    [
      [880, 0],
      [1320, 0.09],
    ].forEach(([freq, at]) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, t0 + at);
      gain.gain.linearRampToValueAtTime(0.18, t0 + at + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + at + 0.12);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0 + at);
      osc.stop(t0 + at + 0.13);
    });
    setTimeout(() => ctx.close().catch(() => {}), 400);
  } catch {
    /* 无音频输出设备等：静默跳过，UI 状态仍会变 */
  }
}

export function WakeWordStandbyProvider({ children }) {
  const { dictationState, locked, startWakeTurn } = useLocalDictation();
  const { remoteMic } = useRemoteMic();

  // 命中回调在音频管线里触发，经 ref 读最新的听写/手机麦态与 startWakeTurn
  const busyRef = useRef(false);
  busyRef.current = dictationState !== "idle" || locked || Boolean(remoteMic);
  const startWakeTurnRef = useRef(startWakeTurn);
  startWakeTurnRef.current = startWakeTurn;

  const [standbyStatus, setStandbyStatus] = useState("off");
  const statusRef = useRef("off");
  const setStatus = useCallback((next) => {
    statusRef.current = next;
    setStandbyStatus(next);
  }, []);
  const [wakePhrase, setWakePhrase] = useState("");

  const [standbyError, setStandbyError] = useState("");
  const errorTimerRef = useRef(null);
  const flashError = useCallback((message) => {
    setStandbyError(message);
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
    errorTimerRef.current = setTimeout(() => setStandbyError(""), 4000);
  }, []);

  // 退出待命的短暂提示（chip 消失前留一句「已退出待命」，开/关都有明确反馈）
  const [standbyNotice, setStandbyNotice] = useState("");
  const noticeTimerRef = useRef(null);
  const flashNotice = useCallback((message) => {
    setStandbyNotice(message);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => setStandbyNotice(""), 1800);
  }, []);

  const engineRef = useRef(null);
  const listenerRef = useRef(null);
  const turnRef = useRef(null); // startWakeTurn 返回的 { cancel }
  // 每次开启自增；异步加载途中被关掉/重开时，旧那次的结果据此作废
  const generationRef = useRef(0);

  const releaseAll = useCallback(() => {
    listenerRef.current?.stop();
    listenerRef.current = null;
    const turn = turnRef.current;
    turnRef.current = null;
    turn?.cancel();
    const engine = engineRef.current;
    engineRef.current = null;
    void engine?.dispose();
  }, []);

  const disableStandby = useCallback(() => {
    if (statusRef.current === "off") return;
    generationRef.current += 1;
    releaseAll();
    setStatus("off");
    flashNotice("已退出待命，麦克风已释放");
  }, [releaseAll, setStatus, flashNotice]);

  const handleWake = useCallback(async () => {
    const listener = listenerRef.current;
    if (!listener || statusRef.current !== "listening") return;
    // 已有听写 / 锁定 / 手机麦在用：不抢
    if (busyRef.current) return;
    const gen = generationRef.current;
    listener.pause();
    setStatus("awake");
    playWakeChime();
    const backToStandby = () => {
      if (generationRef.current !== gen) return; // 期间已关闭/重开
      turnRef.current = null;
      listenerRef.current?.resume();
      setStatus("listening");
    };
    const turn = await startWakeTurnRef.current({ onEnd: backToStandby });
    if (generationRef.current !== gen) {
      turn?.cancel();
      return;
    }
    if (!turn) {
      // 没有活跃对话窗 / 开麦失败（onEnd 已回待命）等
      if (statusRef.current === "awake") {
        flashError("唤醒了，但当前没有可输入的对话");
        backToStandby();
      }
      return;
    }
    turnRef.current = turn;
  }, [setStatus, flashError]);

  const enableStandby = useCallback(async () => {
    if (statusRef.current !== "off") return;
    const gen = ++generationRef.current;
    setStandbyNotice("");
    setStatus("loading");
    let engine = null;
    try {
      engine = await createWakeWordEngine();
      if (generationRef.current !== gen) {
        void engine.dispose();
        return;
      }
      engineRef.current = engine;
      setWakePhrase(engine.phrase);
      const listener = new WakeWordListener({
        engine,
        deviceId: getPreferredMicDeviceId(),
        onWake: () => void handleWake(),
        onError: (message) => {
          if (generationRef.current !== gen) return;
          flashError(message);
          disableStandby();
        },
      });
      listenerRef.current = listener;
      await listener.start();
      if (generationRef.current !== gen) return;
      setStatus("listening");
    } catch (e) {
      if (generationRef.current !== gen) return;
      flashError(`待命模式开启失败：${e?.message || e}`);
      disableStandby();
    }
  }, [setStatus, handleWake, flashError, disableStandby]);

  useEffect(
    () => () => {
      generationRef.current += 1;
      releaseAll();
      if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    },
    [releaseAll],
  );

  const value = useMemo(
    () => ({ standbyStatus, standbyError, standbyNotice, wakePhrase, enableStandby, disableStandby }),
    [standbyStatus, standbyError, standbyNotice, wakePhrase, enableStandby, disableStandby],
  );

  return <WakeWordContext.Provider value={value}>{children}</WakeWordContext.Provider>;
}
