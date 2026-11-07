/**
 * 实时语音听写会话:麦克风 → 16k/16bit/mono PCM → WS /api/ws/asr(服务端中转火山)。
 *
 * 协议(见 backend/routers/asr.py):
 *   上行  二进制 PCM 分片(建议 200ms ≈ 6400 字节)、{"type":"finish"}、{"type":"cancel"}
 *   下行  {"type":"ready"} → {"type":"result","text",...,"last"} ... → {"type":"done"}
 *
 * 用法:
 *   const s = new VoiceDictationSession({ token, onResult, onDone, onError });
 *   await s.start();   // 申请麦克风 + 建立 WS;期间音频先攒着,ready 后冲刷
 *   s.stop();          // 说完了:停麦克风、发 finish,等最终 result(last=true)+done
 *   s.cancel();        // 放弃:发 cancel 并立即拆除
 */

import { lsGet, lsSet, lsRemove, LS_KEYS } from '../lib/localSettings.js';

const TARGET_SAMPLE_RATE = 16000;
const CHUNK_BYTES = 6400; // 200ms @ 16k/16bit/mono

// -------------------- 连续听写（锁定模式）的 VAD 参数 --------------------
// 连续（锁定）听写下麦克风常驻，ASR 连接按语音活动分段：静音 VAD_SILENCE_MS 收束当前段
// （挂断 WS、提交文字），再次说话开新段。既省识别连接（火山有单连接时长/静音上限），
// 也让每句话有干净的识别边界。VAD 只在 continuous 模式跑，不影响原「按一下说一段」路径。
const VAD_SILENCE_MS = 1500; // 说话后静音多久收束当前 ASR 段
const VAD_MIN_SPEECH_RMS = 0.008; // 说话判定绝对下限（防 AGC 把底噪抬过自适应阈值误判成说话）
const VAD_SPEECH_MULT = 3.2; // 自适应说话阈值 = 底噪 RMS × 此倍数
const VAD_PREROLL_CHUNKS = 2; // 开段前保留的 200ms 片数，补回 openLeg 之前的字头
// 底噪种子：让初始阈值恰好落在 VAD_MIN_SPEECH_RMS，避免冷启动第一帧恰是说话时把底噪抬过头
// 反而漏掉字头（随后底噪会在真实静音期自适应下探）。
const VAD_NOISE_SEED = VAD_MIN_SPEECH_RMS / VAD_SPEECH_MULT;

/** 读取上次选择的麦克风 deviceId（空串=系统默认） */
export function getPreferredMicDeviceId() {
  try {
    return lsGet(LS_KEYS.dictationMicDeviceId, '') || '';
  } catch {
    return '';
  }
}

/** 持久化麦克风选择；传空串还原为系统默认 */
export function setPreferredMicDeviceId(deviceId) {
  try {
    if (deviceId) lsSet(LS_KEYS.dictationMicDeviceId, deviceId);
    else lsRemove(LS_KEYS.dictationMicDeviceId);
  } catch {
    /* 隐私模式等：忽略 */
  }
}

/**
 * 枚举系统音频输入设备。label 仅在已授予麦克风权限后才可见；
 * requestPermission=true 时先做一次静默 getUserMedia 探针以解锁 label，随后立刻释放。
 * 返回 [{ deviceId, label }]，deviceId="" 代表系统默认项由调用方自行补充。
 */
export async function enumerateMicDevices({ requestPermission = false } = {}) {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  let probe = null;
  try {
    if (requestPermission && navigator.mediaDevices.getUserMedia) {
      const needProbe = (await navigator.mediaDevices.enumerateDevices()).some(
        (d) => d.kind === 'audioinput' && !d.label,
      );
      if (needProbe) {
        try {
          probe = await navigator.mediaDevices.getUserMedia({ audio: true });
        } catch {
          /* 用户拒绝：仍返回无 label 的列表 */
        }
      }
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((d) => d.kind === 'audioinput')
      .map((d, i) => ({
        deviceId: d.deviceId,
        label: d.label || `麦克风 ${i + 1}`,
      }));
  } catch {
    return [];
  } finally {
    if (probe) {
      try { probe.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    }
  }
}

const DUCKING_KEY = 'uiState.dictationDuckingEnabled';
let captureStatus = { mode: 'idle', reason: '' };
const captureStatusListeners = new Set();
export function getDictationDuckingEnabled() { return String(lsGet(DUCKING_KEY, false)) === 'true'; }
export async function setDictationDuckingEnabled(enabled) {
  lsSet(DUCKING_KEY, Boolean(enabled));
  await window.flopsCore?.voiceCapture?.setEnabled?.(Boolean(enabled));
}
export function getDictationCaptureStatus() { return captureStatus; }
export function subscribeDictationCaptureStatus(callback) {
  captureStatusListeners.add(callback);
  return () => captureStatusListeners.delete(callback);
}
function reportCaptureStatus(mode, reason = '') {
  captureStatus = { mode, reason };
  for (const callback of captureStatusListeners) { try { callback(captureStatus); } catch {} }
}

// Chromium's default alias and the concrete device share a nonempty groupId.
// Never infer identity from a translated label or pass an opaque ID to CoreAudio.
export async function isSystemDefaultMic(deviceId) {
  if (!deviceId || deviceId === 'default') return true;
  try {
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
    const selected = devices.find(d => d.deviceId === deviceId);
    const system = devices.find(d => d.deviceId === 'default');
    return Boolean(selected?.groupId && selected.groupId === system?.groupId);
  } catch { return false; }
}

export function describeDictationCapture(status) {
  const labels = {
    idle: '待开始录音', starting: '正在启动原生麦克风', native: '原生录音 · 已启用音频压低',
    fallback: '普通录音 · 音频压低未生效', browser: '普通录音 · 未启用音频压低', failed: '录音不可用',
  };
  const reasons = {
    'helper-not-built': '原生采集组件缺失，请重新构建或安装应用',
    'microphone-permission-denied': '麦克风权限被拒绝，请在系统设置中允许此应用访问麦克风',
    'microphone-permission-required': '原生进程未获得麦克风权限，请检查系统隐私设置后重试',
    'unsupported-os': '音频压低需要 macOS 14 或更高版本',
    'helper-start-timeout': '原生麦克风启动超时，请重试',
  };
  const reason = Object.keys(reasons).find(key => status.reason?.includes(key));
  return (labels[status.mode] || status.mode) + (status.reason ? `：${reason ? reasons[reason] : status.reason}` : '');
}

const WORKLET_SOURCE = `
class FlopsAsrTap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && ch.length) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor('flops-asr-tap', FlopsAsrTap);
`;

/** Float32 [-1,1] → Int16,顺带从 fromRate 线性重采样到 16k */
function floatTo16kInt16(float32, fromRate) {
  if (fromRate === TARGET_SAMPLE_RATE) {
    const out = new Int16Array(float32.length);
    for (let i = 0; i < float32.length; i++) {
      const v = Math.max(-1, Math.min(1, float32[i]));
      out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    return out;
  }
  const ratio = fromRate / TARGET_SAMPLE_RATE;
  const outLen = Math.floor(float32.length / ratio);
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, float32.length - 1);
    const frac = pos - i0;
    const v = Math.max(-1, Math.min(1, float32[i0] * (1 - frac) + float32[i1] * frac));
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return out;
}

export class VoiceDictationSession {
  constructor({
    token,
    serverBaseUrl,
    deviceId,
    onResult,
    onDone,
    onError,
    // 连续（锁定）听写：麦克风常驻，ASR 按 VAD 分段自动挂断/重连。
    continuous = false,
    vadSilenceMs = VAD_SILENCE_MS,
    onSegmentStart, // continuous：检测到说话、开了新 ASR 段（store 据此开新灰字锚点）
    onSegmentEnd, // continuous：静音收束一段、拿到最终文本（store 据此把灰字转正、续跑）
    onVad, // continuous：VAD 说话/静音切换（仅供 UI 呼吸态，可选）
  } = {}) {
    this.token = token || '';
    this.serverBaseUrl = serverBaseUrl || '';
    this.deviceId = deviceId || '';
    this.onResult = onResult || (() => {});
    this.onDone = onDone || (() => {});
    this.onError = onError || (() => {});
    this.continuous = Boolean(continuous);
    this._vadSilenceMs = Number(vadSilenceMs) > 0 ? Number(vadSilenceMs) : VAD_SILENCE_MS;
    this.onSegmentStart = onSegmentStart || (() => {});
    this.onSegmentEnd = onSegmentEnd || (() => {});
    this.onVad = onVad || (() => {});
    this.state = 'idle'; // idle | starting | recording | finalizing | closed
    this.lastText = '';

    this._ws = null;
    this._wsReady = false;
    this._stream = null;
    this._audioCtx = null;
    this._sourceNode = null;
    this._tapNode = null;
    this._pendingBeforeReady = []; // ready 之前攒的 PCM ArrayBuffer
    this._byteCarry = new Uint8Array(0); // 不足一个 chunk 的尾巴
    this._doneTimer = null;

    // ---- continuous 专用 ----
    this._micLive = false; // 麦克风管线在跑（跨段常驻）
    this._leg = 'idle'; // 当前 ASR 段：idle（无连接）| active（在识别）| finalizing（已发 finish 等 done）
    this._legDoneTimer = null; // 段收束兜底：等不到 done 就按已有文本收尾
    this._finalizingSession = false; // stop() 触发的整会话收束中（done 时走 onDone 而非 onSegmentEnd）
    this._speaking = false; // VAD 当前判定：说话中
    this._silenceMs = 0; // 说话后累计静音时长
    this._noiseFloor = 0; // 自适应底噪 RMS（0=未初始化）
    this._preroll = []; // idle 期最近的 200ms 片，开段时冲刷补字头
  }

  async start() {
    if (this.state !== 'idle') return;
    this.state = 'starting';
    this._noiseFloor = VAD_NOISE_SEED;
    try {
      await this._openCapture();
      if (this.state !== 'starting') return;
      if (this.continuous) this._micLive = true;
      else this._openWebSocket();
      if (this.state === 'starting') this.state = 'recording';
    } catch (e) {
      if (this.state !== 'starting') return;
      reportCaptureStatus('failed', String(e?.message || e));
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      this._fail(denied ? '麦克风权限被拒绝' : `无法打开麦克风:${e?.message || e}`);
    }
  }

  async _openCapture() {
    const bridge = window.flopsCore?.voiceCapture;
    const wantsNative = window.flopsCore?.platform === 'darwin' && getDictationDuckingEnabled();
    const native = wantsNative && bridge;
    // Chromium deviceId is opaque. Until native mapping is verified, preserve the
    // user's explicit device selection using browser capture, never pass it as a UID.
    const useNative = native && (!this.deviceId || this.deviceId === 'default' || await isSystemDefaultMic(this.deviceId));
    if (this.state !== 'starting') return;
    if (useNative) {
      const session = crypto.randomUUID();
      const source = { session, bridge, draining: false, stopPromise: null };
      this._nativeCapture = source;
      source.offFrame = bridge.onFrame((frame) => {
        if (frame.session !== session || this._nativeCapture !== source) return;
        try {
          if (this.state === 'starting' || this.state === 'recording' || source.draining) {
            const bytes = new Uint8Array(frame.pcm);
            const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
            if (this.continuous && !source.draining) {
              this._vadFeed(Float32Array.from(pcm, (v) => v / 32768), TARGET_SAMPLE_RATE);
            }
            this._pushPcm(pcm);
          }
        } finally { bridge.ack(session, frame.sequence); }
      });
      source.offFailure = bridge.onFailure((failure) => {
        if (failure.session === session && this._nativeCapture === source && !source.stopPromise) {
          reportCaptureStatus('failed', failure.reason);
          // A mid-session gap must not masquerade as seamless dictation.
          this._fail('麦克风采集中断，请重新开始录音');
        }
      });
      reportCaptureStatus('starting');
      try {
        await bridge.start(session);
        if (this.state !== 'starting') { await this._stopNativeCapture(true); return; }
        reportCaptureStatus('native');
        return;
      } catch (error) {
        const released = await this._stopNativeCapture(true);
        if (this.state !== 'starting') return;
        // Main start rejects only after the child has closed. An IPC failure
        // cannot establish release, so fail closed instead of opening a second mic.
        if (!released.ok && !released.released) throw error;
        reportCaptureStatus('fallback', String(error?.message || error));
      }
    } else {
      reportCaptureStatus(wantsNative ? 'fallback' : 'browser', wantsNative
        ? (bridge ? '所选麦克风不是系统默认设备；请选择系统默认麦克风以启用压低' : '原生采集接口不可用，请重启或更新桌面应用') : '');
    }
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('当前浏览器不支持麦克风采集(需 HTTPS)');
      }
      const baseAudio = {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };
      try {
        this._stream = await navigator.mediaDevices.getUserMedia({
          audio: this.deviceId ? { ...baseAudio, deviceId: { exact: this.deviceId } } : baseAudio,
        });
      } catch (inner) {
        // 选定设备已拔出/不可用（Overconstrained/NotFound）→ 退回系统默认设备
        if (this.deviceId && (inner?.name === 'OverconstrainedError' || inner?.name === 'NotFoundError')) {
          this._stream = await navigator.mediaDevices.getUserMedia({ audio: baseAudio });
        } else {
          throw inner;
        }
      }

    if (this.state !== 'starting') { this._stopCapture(); return; }
    await this._openBrowserPipeline();
    if (this.state !== 'starting') this._stopCapture();
  }

  _stopNativeCapture(cancel = false) {
    const source = this._nativeCapture;
    if (!source) return Promise.resolve({ ok: true });
    if (!source.stopPromise) {
      source.draining = !cancel;
      source.stopPromise = source.bridge.stop(source.session, cancel).catch(error => ({ ok: false, reason: String(error) })).finally(() => {
        source.offFrame(); source.offFailure();
        if (captureStatus.mode === 'native' || captureStatus.mode === 'starting') {
          reportCaptureStatus('idle', captureStatus.mode === 'native' ? '上次使用原生压低，麦克风已释放' : '');
        }
        if (this._nativeCapture === source) this._nativeCapture = null;
      });
    }
    return source.stopPromise;
  }

  /** 说完了:停采集,把尾巴和 finish 发出去,等服务端回最终结果 */
  async stop() {
    if (this.state !== 'recording' && this.state !== 'starting') return;

    this.state = 'finalizing';
    const released = await this._stopCapture();
    if (this.state === 'closed') return;
    if (released && !released.ok) { this._fail('录音尾段未能完整排空，请重新录音'); return; }

    if (this.continuous) {
      // 锁定模式收尾（解锁/退出）:停麦克风常驻,把进行中的一段定稿后整会话 done。
      this.state = 'finalizing';
      this._finalizingSession = true;
      this._micLive = false;
      if (this._legDoneTimer) {
        clearTimeout(this._legDoneTimer);
        this._legDoneTimer = null;
      }
      if (this._leg === 'active' || this._leg === 'finalizing') {
        // 有在识别的一段:发 finish 等它最后一帧,done 时因 _finalizingSession 走 onDone。
        // 若已在 finalizing（解锁前刚好静音收束中），finish 早发过,别重发,只等 done。
        if (this._leg === 'active') {
          if (this._wsReady) {
            this._flushCarry();
            this._wsSendJson({ type: 'finish' });
          } else if (this._ws) {
            this._finishQueued = true;
          }
        }
        this._leg = 'finalizing';
        this._doneTimer = setTimeout(() => this._finishContinuous(), 8000);
      } else {
        // 静音空档解锁:没有待定稿的段,直接收会话
        this._finishContinuous();
      }
      return;
    }

    this.state = 'finalizing';
    if (!this._ws) { this._finish(); return; }
    if (this._wsReady) {
      this._flushCarry();
      this._wsSendJson({ type: 'finish' });
    } else if (this._ws) {
      // 还没 ready 就停:等 ready 回调里补发(见 _onWsMessage)
      this._finishQueued = true;
    }
    // 兜底:8s 等不到 done 就按已有文本收尾
    this._doneTimer = setTimeout(() => this._finish(), 8000);
  }

  /**
   * 锁定模式：用户已把当前灰字发出去（提交时读走），丢弃当前 ASR 段而不提交、不回调，
   * 让后续语音开新段重新识别——否则同一段识别会把已发文字续识别进来造成重复。
   */
  resetSegment() {
    if (!this.continuous || this.state === 'closed') return;
    if (this._legDoneTimer) {
      clearTimeout(this._legDoneTimer);
      this._legDoneTimer = null;
    }
    if (this._leg !== 'idle') {
      // 先发 cancel 让服务端丢弃这一段识别,再关连接(关连接本身也会让服务端放弃,cancel 是显式提示)
      this._wsSendJson({ type: 'cancel' });
      this._closeLegWs();
      this._leg = 'idle';
    }
    this.lastText = '';
    this._speaking = false; // 逼 VAD 重新做说话起点检测
    this._silenceMs = 0;
    this._preroll = []; // 丢掉旧字头,避免把已发音频重识别
    this._byteCarry = new Uint8Array(0);
  }

  cancel() {
    if (this.state === 'closed') return;
    const ws = this._ws;
    this._teardown();
    this.state = 'closed';
    try {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'cancel' }));
        ws.close();
      }
    } catch { /* 拆除路径,忽略 */ }
  }

  // -------------------- internal --------------------

  _openWebSocket() {
    let url;
    if (this.serverBaseUrl) {
      try {
        const u = new URL(this.serverBaseUrl);
        const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
        url = `${wsProto}//${u.host}/api/ws/asr?access_token=${encodeURIComponent(this.token)}`;
      } catch {
        this._fail('服务器地址无效');
        return;
      }
    } else {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      url = `${proto}//${window.location.host}/api/ws/asr?access_token=${encodeURIComponent(this.token)}`;
    }
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this._ws = ws;
    ws.onmessage = (ev) => this._onWsMessage(ev);
    ws.onerror = () => this._onLegWsError();
    ws.onclose = (ev) => this._onLegWsClose(ev);
  }

  // WS 掉线:非连续=整会话失败(原行为);连续=仅当前段失败,提交已识别文字后转 idle,
  // 由 VAD 在下次说话时重开段。登录态失效(4401)两种模式都视作致命。
  _onLegWsError() {
    if (this.state === 'closed') return;
    if (this.continuous) {
      if (this._leg === 'active' || this._leg === 'finalizing') this._completeLeg();
      return;
    }
    if (this.state === 'starting' || this.state === 'recording') this._fail('听写服务连接失败');
  }

  _onLegWsClose(ev) {
    if (this.state === 'closed') return;
    if (ev && ev.code === 4401) {
      this._fail('登录态失效,请重新登录');
      return;
    }
    if (this.continuous) {
      if (this._leg === 'active' || this._leg === 'finalizing') this._completeLeg();
      return;
    }
    if (this.state === 'starting' || this.state === 'recording') this._fail('听写连接中断');
  }

  _onWsMessage(ev) {
    if (typeof ev.data !== 'string') return;
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === 'ready') {
      this._wsReady = true;
      for (const buf of this._pendingBeforeReady) this._ws?.send(buf);
      this._pendingBeforeReady = [];
      if (this._finishQueued) {
        this._flushCarry();
        this._wsSendJson({ type: 'finish' });
        this._finishQueued = false;
      }
      return;
    }
    if (msg.type === 'result') {
      if (typeof msg.text === 'string' && (msg.text || msg.last)) {
        this.lastText = msg.text;
        this.onResult(msg.text, Boolean(msg.last));
      }
      return;
    }
    if (msg.type === 'done') {
      if (this._finalizingSession) {
        this._finishContinuous();
      } else if (this.continuous) {
        this._completeLeg();
      } else {
        this._finish();
      }
      return;
    }
    if (msg.type === 'error') {
      if (this.continuous && !this._finalizingSession) {
        // 连续模式下单段识别错误不炸整会话:收束该段,VAD 下次说话重开
        if (this._leg === 'active' || this._leg === 'finalizing') this._completeLeg();
        return;
      }
      this._fail(`识别服务错误:${msg.message || msg.code || '未知'}`);
    }
  }

  async _openBrowserPipeline() {
    let ctx;
    try {
      ctx = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE });
    } catch {
      ctx = new AudioContext(); // 浏览器不支持自定义采样率:用原生率,发送前重采样
    }
    this._audioCtx = ctx;
    if (ctx.state === 'suspended') {
      try { await ctx.resume(); } catch { /* 用户手势内调用,一般不会失败 */ }
    }
    if (this.state !== 'starting') return;
    this._sourceNode = ctx.createMediaStreamSource(this._stream);

    const onFloatChunk = (float32) => {
      if (this.state !== 'recording' && this.state !== 'starting') return;
      // 连续模式:先跑 VAD（可能开/收束当前段），再把这一帧按段状态路由到 WS 或 preroll。
      if (this.continuous) this._vadFeed(float32, ctx.sampleRate);
      this._pushPcm(floatTo16kInt16(float32, ctx.sampleRate));
    };

    if (ctx.audioWorklet?.addModule) {
      const blobUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }));
      try {
        await ctx.audioWorklet.addModule(blobUrl);
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
      if (this.state !== 'starting') return;
      const node = new AudioWorkletNode(ctx, 'flops-asr-tap', { numberOfOutputs: 0 });
      node.port.onmessage = (ev) => onFloatChunk(ev.data);
      this._sourceNode.connect(node);
      this._tapNode = node;
    } else {
      // 兜底:已废弃的 ScriptProcessor(旧 Safari);须接到 destination 才会触发回调,用 0 增益防回授
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      proc.onaudioprocess = (ev) => onFloatChunk(ev.inputBuffer.getChannelData(0));
      const mute = ctx.createGain();
      mute.gain.value = 0;
      this._sourceNode.connect(proc);
      proc.connect(mute);
      mute.connect(ctx.destination);
      this._tapNode = proc;
    }
  }

  /** 攒字节,凑满 CHUNK_BYTES 发一片 */
  _pushPcm(int16) {
    const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
    const merged = new Uint8Array(this._byteCarry.length + bytes.length);
    merged.set(this._byteCarry, 0);
    merged.set(bytes, this._byteCarry.length);
    let off = 0;
    while (merged.length - off >= CHUNK_BYTES) {
      this._sendAudio(merged.slice(off, off + CHUNK_BYTES).buffer);
      off += CHUNK_BYTES;
    }
    this._byteCarry = merged.slice(off);
  }

  _flushCarry() {
    if (this._byteCarry.length > 0) {
      this._sendAudio(this._byteCarry.slice(0).buffer);
      this._byteCarry = new Uint8Array(0);
    }
  }

  _sendAudio(arrayBuffer) {
    if (this.continuous && this._leg !== 'active') {
      // 段未开（idle）或已发 finish（finalizing）:不入 WS,只滚动留最近几片补字头
      this._preroll.push(arrayBuffer);
      if (this._preroll.length > VAD_PREROLL_CHUNKS) this._preroll.shift();
      return;
    }
    if (this._wsReady && this._ws?.readyState === WebSocket.OPEN) {
      if (this._ws.bufferedAmount > 320000) { this._fail('听写网络拥塞，录音已停止'); return; }
      this._ws.send(arrayBuffer);
    } else {
      if (this._pendingBeforeReady.length >= 50) { this._fail('听写服务未就绪，录音已停止'); return; }
      this._pendingBeforeReady.push(arrayBuffer);
    }
  }

  _wsSendJson(obj) {
    try {
      if (this._ws?.readyState === WebSocket.OPEN) this._ws.send(JSON.stringify(obj));
    } catch { /* 关闭竞态,忽略 */ }
  }

  // -------------------- 连续（锁定）模式:VAD + ASR 分段 --------------------

  /** 每帧算 RMS 驱动 VAD:自适应底噪阈值 + 说话后静音累计;据此开/收当前 ASR 段 */
  _vadFeed(float32, sampleRate) {
    const n = float32.length || 1;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = float32[i];
      sum += v * v;
    }
    const rms = Math.sqrt(sum / n);
    const chunkMs = (n / (sampleRate || TARGET_SAMPLE_RATE)) * 1000;

    // 自适应底噪:安静时快速贴近当前 RMS,有声时极慢上抬(跟持续背景又不被说话带偏)
    if (this._noiseFloor <= 0) {
      this._noiseFloor = VAD_NOISE_SEED;
    } else if (rms < this._noiseFloor) {
      this._noiseFloor = this._noiseFloor * 0.9 + rms * 0.1;
    } else {
      this._noiseFloor = this._noiseFloor * 0.995 + rms * 0.005;
    }
    const speechThreshold = Math.max(VAD_MIN_SPEECH_RMS, this._noiseFloor * VAD_SPEECH_MULT);

    const wasSpeaking = this._speaking;
    if (rms >= speechThreshold) {
      this._speaking = true;
      this._silenceMs = 0;
    } else if (this._speaking) {
      this._silenceMs += chunkMs;
      if (this._silenceMs >= this._vadSilenceMs) this._speaking = false;
    }
    if (this._speaking !== wasSpeaking) {
      try {
        this.onVad(this._speaking);
      } catch {
        /* UI 回调抛错不影响管线 */
      }
    }

    // 段驱动:说话且当前无段→开段;静音落定且段在识别→收束定稿
    if (this._speaking && this._leg === 'idle') {
      this._openLeg();
    } else if (!this._speaking && this._leg === 'active') {
      this._finalizeLeg();
    }
  }

  /** 开一段新 ASR:建 WS、把 preroll 字头塞进待发,回调让 store 开新灰字锚点 */
  _openLeg() {
    if (this._leg !== 'idle') return;
    this._leg = 'active';
    this.lastText = '';
    this._wsReady = false;
    this._finishQueued = false;
    // preroll(说话前最近几片)先入待发队列,ready 后随其它音频一起冲刷,补回字头
    this._pendingBeforeReady = this._preroll.slice();
    this._preroll = [];
    this._openWebSocket();
    try {
      this.onSegmentStart();
    } catch {
      /* store 回调抛错不影响管线 */
    }
  }

  /** 静音收束:发 finish、等最后一帧 result + done(见 _onWsMessage) */
  _finalizeLeg() {
    if (this._leg !== 'active') return;
    // 先趁 _leg 还是 active 把尾巴冲进 WS（改 finalizing 后 _sendAudio 会改路由到 preroll），再发 finish
    if (this._wsReady) {
      this._flushCarry();
      this._wsSendJson({ type: 'finish' });
    } else if (this._ws) {
      this._finishQueued = true;
    }
    this._leg = 'finalizing';
    if (this._legDoneTimer) clearTimeout(this._legDoneTimer);
    // 兜底:等不到 done 就按已识别文本收束这一段
    this._legDoneTimer = setTimeout(() => this._completeLeg(), 6000);
  }

  /** 一段结束(收到 done / WS 掉线 / 兜底):关这段 WS、回调定稿、若还在说话立即重开 */
  _completeLeg() {
    if (this._leg === 'idle') return;
    if (this._legDoneTimer) {
      clearTimeout(this._legDoneTimer);
      this._legDoneTimer = null;
    }
    const text = this.lastText;
    this._closeLegWs();
    this._leg = 'idle';
    this.lastText = '';
    try {
      this.onSegmentEnd(text);
    } catch {
      /* store 回调抛错不影响管线 */
    }
    // 掉线场景可能仍在说话:立刻重开段续接(preroll 补字头)
    if (this._speaking && this._micLive && this.state === 'recording') this._openLeg();
  }

  /** 只关当前段的 WS(不动麦克风),用于段切换/收束 */
  _closeLegWs() {
    const ws = this._ws;
    this._ws = null;
    this._wsReady = false;
    this._pendingBeforeReady = [];
    this._finishQueued = false;
    if (ws) {
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  /** 整个连续会话收尾(解锁/致命):拆麦克风与 WS,回调 onDone */
  _finishContinuous() {
    if (this.state === 'closed') return;
    const text = this.lastText;
    this._teardown();
    this.state = 'closed';
    this.onDone(text);
  }

  _finish() {
    if (this.state === 'closed') return;
    this._teardown();
    this.state = 'closed';
    this.onDone(this.lastText);
  }

  _fail(message) {
    if (this.state === 'closed') return;
    this._teardown();
    this.state = 'closed';
    this.onError(message);
  }

  _stopCapture(cancel = false) {
    const released = this._stopNativeCapture(cancel);
    try { this._stream?.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    try { this._tapNode?.disconnect(); } catch { /* ignore */ }
    try { this._sourceNode?.disconnect(); } catch { /* ignore */ }
    if (this._tapNode?.port) this._tapNode.port.onmessage = null;
    const ctx = this._audioCtx;
    this._audioCtx = null;
    if (ctx && ctx.state !== 'closed') ctx.close().catch(() => {});
    return released;
  }

  _teardown() {
    if (this._doneTimer) {
      clearTimeout(this._doneTimer);
      this._doneTimer = null;
    }
    if (this._legDoneTimer) {
      clearTimeout(this._legDoneTimer);
      this._legDoneTimer = null;
    }
    this._micLive = false;
    this._leg = 'idle';
    this._preroll = [];
    this._stopCapture(true).catch(() => {});
    const ws = this._ws;
    this._ws = null;
    this._wsReady = false;
    this._pendingBeforeReady = [];
    if (ws) {
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      } catch { /* ignore */ }
    }
  }
}
