/**
 * 待命监听：麦克风（与听写同一套采集，见 voiceDictation.openMicStream/openFloatTap）→ 16k int16
 * → 本地能量 VAD + 唤醒词引擎，命中回调 onWake。全程只在本机算，不建任何网络连接。
 *
 *   const l = new WakeWordListener({ engine, deviceId, onWake, onError });
 *   await l.start();  // 开麦克风（共享模式），开始监听
 *   l.pause();        // 唤醒后的那一轮对话期间：丢弃音频、不判定（麦克风不关，回待命免重开）
 *   l.resume();
 *   l.stop();         // 关 track / AudioContext / 采集节点，真正释放麦克风
 */
import {
  closeFloatTap,
  floatTo16kInt16,
  openFloatTap,
  openMicStream,
} from '../voiceDictation.js';

// 能量 VAD：自适应底噪（同 voiceDictation 连续听写那套思路），只用来给分类头把门——
// 近 SPEECH_RECENT_FRAMES 帧内没人说话就不认命中，压掉纯噪声/音乐里的偶发高分。
// mel/embedding 每帧照跑（流式上下文不能断），代价约 4ms/80ms 单核。
const VAD_MIN_SPEECH_RMS = 0.008;
const VAD_SPEECH_MULT = 3.2;
const SPEECH_RECENT_FRAMES = 25; // ≈2s @ 80ms
const COOLDOWN_FRAMES = 12; // 命中后约 1s 内不再判定
const MAX_QUEUE_FRAMES = 12; // 推理跟不上时最多积压 ≈1s，再多丢最旧的

export class WakeWordListener {
  constructor({ engine, deviceId, onWake, onError } = {}) {
    this.engine = engine;
    this.deviceId = deviceId || '';
    this.onWake = onWake || (() => {});
    this.onError = onError || (() => {});
    this.state = 'idle'; // idle | starting | listening | closed
    this.paused = false;
    this._capture = null; // { stream, ctx, sourceNode, tapNode }
    this._carry = new Int16Array(0);
    this._queue = [];
    this._busy = false;
    this._noiseFloor = VAD_MIN_SPEECH_RMS / VAD_SPEECH_MULT;
    this._framesSinceSpeech = Infinity;
    this._cooldown = 0;
  }

  async start() {
    if (this.state !== 'idle') return;
    this.state = 'starting';
    let stream = null;
    try {
      stream = await openMicStream(this.deviceId);
      if (this.state !== 'starting') throw new Error('stopped');
      const tap = await openFloatTap(stream, (f32, rate) => this._onAudio(f32, rate));
      this._capture = { stream, ...tap };
      if (this.state !== 'starting') {
        this.stop();
        return;
      }
      this.state = 'listening';
    } catch (e) {
      const stoppedMidway = this.state !== 'starting';
      closeFloatTap({ stream, ...(this._capture || {}) });
      this._capture = null;
      this.state = 'closed';
      if (stoppedMidway) return;
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      throw new Error(denied ? '麦克风权限被拒绝' : `无法打开麦克风:${e?.message || e}`);
    }
  }

  pause() {
    this.paused = true;
    this._queue = [];
    this._carry = new Int16Array(0);
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.engine.reset();
    this._framesSinceSpeech = Infinity;
    this._cooldown = COOLDOWN_FRAMES;
  }

  stop() {
    this.state = 'closed';
    const cap = this._capture;
    this._capture = null;
    if (cap) closeFloatTap(cap);
    this._queue = [];
    this._carry = new Int16Array(0);
  }

  _onAudio(float32, sampleRate) {
    if (this.state !== 'listening' || this.paused) return;
    const pcm = floatTo16kInt16(float32, sampleRate);
    const merged = new Int16Array(this._carry.length + pcm.length);
    merged.set(this._carry, 0);
    merged.set(pcm, this._carry.length);
    const size = this.engine.frameSamples;
    let off = 0;
    while (merged.length - off >= size) {
      this._queue.push(merged.slice(off, off + size));
      off += size;
    }
    this._carry = merged.slice(off);
    if (this._queue.length > MAX_QUEUE_FRAMES) this._queue.splice(0, this._queue.length - MAX_QUEUE_FRAMES);
    this._pump();
  }

  _vad(frame) {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) {
      const v = frame[i] / 32768;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / (frame.length || 1));
    if (rms < this._noiseFloor) this._noiseFloor = this._noiseFloor * 0.9 + rms * 0.1;
    else this._noiseFloor = this._noiseFloor * 0.995 + rms * 0.005;
    const threshold = Math.max(VAD_MIN_SPEECH_RMS, this._noiseFloor * VAD_SPEECH_MULT);
    this._framesSinceSpeech = rms >= threshold ? 0 : this._framesSinceSpeech + 1;
  }

  _pump() {
    if (this._busy) return;
    this._busy = true;
    (async () => {
      while (this._queue.length && this.state === 'listening' && !this.paused) {
        const frame = this._queue.shift();
        this._vad(frame);
        const score = await this.engine.process(frame);
        if (this.state !== 'listening' || this.paused) break;
        if (this._cooldown > 0) {
          this._cooldown -= 1;
          continue;
        }
        if (score >= this.engine.threshold && this._framesSinceSpeech <= SPEECH_RECENT_FRAMES) {
          this.engine.reset();
          this._cooldown = COOLDOWN_FRAMES;
          try {
            this.onWake({ score, engineId: this.engine.id });
          } catch {
            /* 上层回调抛错不影响监听 */
          }
        }
      }
    })()
      .catch((e) => {
        this.stop();
        this.onError(`唤醒词检测出错:${e?.message || e}`);
      })
      .finally(() => {
        this._busy = false;
      });
  }
}
