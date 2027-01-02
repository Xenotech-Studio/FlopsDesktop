import {
  bindMessageAudioConversationReporter,
  createConversationAudioReporter,
} from './conversationAudio.js';
import { messageAudioController } from '../flops-chat-ui/tts/messageAudioController.js';
import { PcmStreamPlayer } from '../flops-chat-ui/tts/pcmStreamPlayer.js';
import {
  clampTtsSpeechRate,
  computeRelativePlaybackRate,
} from '../flops-chat-ui/tts/ttsSpeechRate.js';

/**
 * Desktop 全局 TTS 音频订阅者（单例）。
 *
 * 整个 app 只连一条 /api/ws/audio/global + 一个 AudioContext，底层 PCM 播放采用
 * 保音色 WSOLA `PcmStreamPlayer`（AudioWorklet + 测试回退），支持：
 * - 真暂停 / 继续（有界 60s PCM 缓冲上限 + 溢出优雅回退）
 * - 实时保音色变速（按 targetSpeechRate / baseSpeechRate 计算相对倍率）
 * - 压制 / 开麦互斥（立即清暂停态并停播，绝不叠音或补播旧段）
 */

const _RECONNECT_DELAYS = [1000, 2000, 5000];
const _LIVE_MAX_PAUSED_SAMPLES = 24000 * 60; // ~60s @ 24kHz (~2.88MB s16le) hard memory cap

export class GlobalVoiceAudio {
  constructor() {
    this.state = 'idle';
    this._stateCbs = new Set();
    this._wantConnected = false;
    this._reconnectTimer = null;
    this._reconnectAttempt = 0;
    this.token = '';
    this.serverBaseUrl = '';
    this.deviceId = '';
    this._ws = null;
    this._audioCtx = null;
    this._sampleRate = 24000;
    this._targetSpeechRate = 0;
    this._baseSpeechRate = 0;
    this._speechRateByConv = new Map();
    this._player = null;
    this._paused = false;
    this._pausedOverflow = false;

    this._interest = [];
    this._focusedConv = '';
    this._currentConv = null;
    this._currentRunId = null;
    this._currentSegIdx = 0;
    this._latchedRunConv = '';
    this._latchedRunId = '';
    this._syncUnits = [];
    this._syncRafId = 0;
    this._audible = false;
    this._burstEnded = false;
    this._audioSavedCbs = new Map();

    this._playing = false;
    this._playingConv = '';
    this._playingRun = null;
    this._playbackCbs = new Set();
    this._stopFallbackTimer = null;
    this._conversationAudioReporter = null;
    this._reporterConvId = '';

    this._suppressed = false;
    this._suppressedBy = '';
    this._statusCbs = new Set();

    this._micHolders = new Set();
    this._onWindowOnline = () => {
      if (this._wantConnected && this.state === 'disconnected') {
        this._clearReconnectTimer();
        this._reconnectAttempt = 0;
        this._beginConnect();
      }
    };
  }

  connect({ token, serverBaseUrl, deviceId } = {}) {
    const t = token || '';
    const base = serverBaseUrl || '';
    const dev = String(deviceId || '').trim();
    const targetChanged = t !== this.token || base !== this.serverBaseUrl || dev !== this.deviceId;
    this.token = t;
    this.serverBaseUrl = base;
    this.deviceId = dev;
    this._wantConnected = true;
    this._clearReconnectTimer();
    this._reconnectAttempt = 0;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', this._onWindowOnline);
    }
    if (!targetChanged && (this.state === 'connecting' || this.state === 'open')) {
      return;
    }
    if (targetChanged) this._teardownSocket();
    this._beginConnect();
  }

  disconnect() {
    this._wantConnected = false;
    this._clearReconnectTimer();
    this._reconnectAttempt = 0;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('online', this._onWindowOnline);
    }
    this._teardownSocket();
    this._closeAudioCtx();
    this._setState('idle');
  }

  notifyActive() {
    this._send({ type: 'activate' });
  }

  _clearLatchedRun(convId = '') {
    const cid = String(convId || '').trim();
    if (!cid || this._latchedRunConv === cid) {
      this._latchedRunConv = '';
      this._latchedRunId = '';
    }
  }

  _getActiveAudioConv() {
    if (this._playing || this._paused || Boolean(this._player?.hasAudio())) {
      return String(this._playingConv || this._currentConv || '');
    }
    return '';
  }

  setConversationSpeechRate(conversationId, rate) {
    const cid = String(conversationId || '').trim();
    const clamped = clampTtsSpeechRate(rate ?? 0);
    if (cid) {
      this._speechRateByConv.set(cid, clamped);
    }
    const activeConv = this._getActiveAudioConv();
    if (cid && activeConv && activeConv !== cid) {
      return;
    }
    if (cid && this._latchedRunConv && this._latchedRunConv !== cid) {
      return;
    }
    this._targetSpeechRate = clamped;
    if (this._player) {
      this._player.setRate(computeRelativePlaybackRate(this._targetSpeechRate, this._baseSpeechRate));
    }
  }

  setSpeechRate(rate, options = null) {
    const cid =
      options && typeof options === 'object' && options.conversationId
        ? String(options.conversationId).trim()
        : '';
    if (cid) {
      this.setConversationSpeechRate(cid, rate);
      return;
    }
    const clamped = clampTtsSpeechRate(rate ?? 0);
    this._targetSpeechRate = clamped;
    const activeConv = this._getActiveAudioConv();
    if (activeConv) {
      this._speechRateByConv.set(activeConv, clamped);
    }
    if (this._player) {
      this._player.setRate(computeRelativePlaybackRate(this._targetSpeechRate, this._baseSpeechRate));
    }
  }

  /** 真暂停当前实时朗读：冻结本地输出并继续有界缓存后续帧，绝不打断 AI 工作。 */
  pause() {
    if (!this._playing || !this._audible || !this._player) return false;
    if (this._paused) return true;
    this._paused = true;
    this._stopSyncLoop();
    this._player.pause();
    this._stopConversationAudioIndicator();
    const pos = this._player.getPlaybackPosition();
    if (this._currentConv && this._currentRunId) {
      messageAudioController.updateLiveStreaming({
        conversationId: this._currentConv,
        runId: this._currentRunId,
        segIdx: pos ? pos.segIdx : this._currentSegIdx,
        timeMs: pos ? pos.timeMs : 0,
        units: this._syncUnits,
        speechRate: this._baseSpeechRate,
        paused: true,
      });
    }
    const snap = this._playbackSnapshot();
    for (const cb of this._playbackCbs) { try { cb(snap); } catch { /* ignore */ } }
    return true;
  }

  /** 从暂停位置继续实时朗读；若缓冲溢出或已被压制/开麦，返回 false 交由控制器走缓存/按需续播。 */
  resume() {
    if (!this._paused) return false;
    if (this._suppressed || this.isMicActive() || this._pausedOverflow || !this._player) {
      const wasOverflow = this._pausedOverflow;
      this._haltPlayback();
      return wasOverflow ? { resumed: false, overflowed: true } : false;
    }
    this._paused = false;
    this._player.setRate(computeRelativePlaybackRate(this._targetSpeechRate, this._baseSpeechRate));
    this._player.resume();
    this._startConversationAudioIndicator();
    this._startSyncLoop();
    const snap = this._playbackSnapshot();
    for (const cb of this._playbackCbs) { try { cb(snap); } catch { /* ignore */ } }
    return true;
  }

  isMicActive() {
    return this._micHolders.size > 0;
  }

  acquireMicGuard(holderId) {
    const key = String(holderId || 'default');
    const wasActive = this._micHolders.size > 0;
    this._micHolders.add(key);
    if (wasActive) return;
    try { messageAudioController.stop(); } catch { /* ignore */ }
    const wasPlaying = this._playing || this._paused || Boolean(this._player?.hasAudio());
    const prevConv = this._playingConv || String(this._currentConv || '');
    this._clearLatchedRun();
    this._haltPlayback();
    if (wasPlaying && !this._suppressed && prevConv) {
      this._send({ type: 'stop_playback', conversation_id: prevConv });
    }
  }

  releaseMicGuard(holderId) {
    this._micHolders.delete(String(holderId || 'default'));
  }

  onStateChange(cb) {
    if (typeof cb !== 'function') return () => {};
    this._stateCbs.add(cb);
    try { cb(this.state); } catch { /* ignore */ }
    return () => { this._stateCbs.delete(cb); };
  }

  _setState(next) {
    if (next === this.state) return;
    this.state = next;
    for (const cb of this._stateCbs) { try { cb(next); } catch { /* ignore */ } }
  }

  _beginConnect() {
    this._setState('connecting');
    if (!this._audioCtx) {
      try {
        this._audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      } catch (e) {
        console.warn('[globalVoiceAudio] AudioContext init failed:', e?.message || e);
        this._scheduleReconnect();
        return;
      }
    }
    if (this._audioCtx.state === 'suspended') {
      try { this._audioCtx.resume(); } catch { /* 首帧再试 */ }
    }
    this._openWebSocket();
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
  }

  _scheduleReconnect() {
    if (!this._wantConnected) return;
    this._clearReconnectTimer();
    this._setState('disconnected');
    const delay = _RECONNECT_DELAYS[Math.min(this._reconnectAttempt, _RECONNECT_DELAYS.length - 1)];
    this._reconnectAttempt += 1;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._wantConnected) this._beginConnect();
    }, delay);
  }

  setInterest(conversationIds) {
    this._interest = Array.isArray(conversationIds) ? conversationIds.map(String) : [];
    this._send({ type: 'interest', conversation_ids: this._interest });
  }

  setFocusedConversation(conversationId) {
    const next = String(conversationId || '');
    if (next === this._focusedConv) return;
    this._focusedConv = next;
  }

  stopPlayback() {
    this._clearLatchedRun();
    this._haltPlayback();
  }

  /** 仅当目标对话正在播/暂停或处于同 run 锁存续播态时停播并清锁存，绝不误伤其他对话。 */
  stopForConversation(conversationId) {
    const cid = String(conversationId || '').trim();
    if (!cid) return;
    this._clearLatchedRun(cid);
    const activeConv = this._getActiveAudioConv();
    if (activeConv === cid) {
      this._haltPlayback();
      if (!this._suppressed) {
        this._send({ type: 'stop_playback', conversation_id: cid });
      }
    }
  }

  /** 彻底结束当前实时流式朗读：发 stop_playback 给后端 abort 并立刻本地落态（防陈旧 isLive 竞态）。 */
  stop() {
    const convId = this._playingConv || String(this._currentConv || '');
    this._clearLatchedRun();
    if (convId && !this._suppressed) {
      this._send({ type: 'stop_playback', conversation_id: convId });
    }
    this._haltPlayback();
  }

  _disposePlayer() {
    if (this._player) {
      try { this._player.dispose(); } catch { /* ignore */ }
      this._player = null;
    }
  }

  _haltPlayback() {
    this._audible = false;
    this._paused = false;
    this._pausedOverflow = false;
    this._burstEnded = true;
    this._stopSyncLoop();
    this._syncUnits = [];
    this._disposePlayer();
    this._setPlaying(false);
    this._stopConversationAudioIndicator();
    messageAudioController.clearLiveStreaming();
  }

  _stopSyncLoop() {
    if (this._syncRafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._syncRafId);
    }
    this._syncRafId = 0;
  }

  _startSyncLoop() {
    if (this._syncRafId || typeof requestAnimationFrame !== 'function') return;
    const tick = () => {
      if (!this._playing || this._paused || !this._audible || !this._player) {
        this._syncRafId = 0;
        return;
      }
      const pos = this._player.getPlaybackPosition();
      if (pos && this._currentConv && this._currentRunId) {
        messageAudioController.updateLiveStreaming({
          conversationId: this._currentConv,
          runId: this._currentRunId,
          segIdx: pos.segIdx,
          timeMs: pos.timeMs,
          units: this._syncUnits,
          speechRate: this._baseSpeechRate,
          paused: false,
        });
      }
      this._syncRafId = requestAnimationFrame(tick);
    };
    this._syncRafId = requestAnimationFrame(tick);
  }

  _startConversationAudioIndicator() {
    if (!this._audible || this._paused || !this._currentConv) return;
    const convId = String(this._currentConv);
    if (this._conversationAudioReporter && this._reporterConvId !== convId) {
      this._conversationAudioReporter.release();
      this._conversationAudioReporter = null;
      this._reporterConvId = '';
    }
    if (!this._conversationAudioReporter) {
      this._conversationAudioReporter = createConversationAudioReporter('tts', convId);
      this._reporterConvId = convId;
    }
    this._conversationAudioReporter.setAudible(true);
  }

  _stopConversationAudioIndicator() {
    this._conversationAudioReporter?.release();
    this._conversationAudioReporter = null;
    this._reporterConvId = '';
  }

  onPlaybackChange(cb) {
    if (typeof cb !== 'function') return () => {};
    this._playbackCbs.add(cb);
    try { cb(this._playbackSnapshot()); } catch { /* ignore */ }
    return () => { this._playbackCbs.delete(cb); };
  }

  _playbackSnapshot() {
    return {
      playing: this._playing && !this._paused,
      paused: this._paused,
      conversationId: this._playing ? this._playingConv : '',
      runId: this._playing ? this._playingRun : null,
    };
  }

  _setPlaying(playing) {
    if (!playing && this._stopFallbackTimer) {
      clearTimeout(this._stopFallbackTimer);
      this._stopFallbackTimer = null;
    }
    if (!playing && !this._paused) {
      this._stopSyncLoop();
      messageAudioController.clearLiveStreaming();
    }
    const conv = playing ? String(this._currentConv || '') : '';
    const run = playing ? this._currentRunId : null;
    if (playing === this._playing && conv === this._playingConv && run === this._playingRun) return;
    this._playing = playing;
    this._playingConv = conv;
    this._playingRun = run;
    const snap = this._playbackSnapshot();
    for (const cb of this._playbackCbs) { try { cb(snap); } catch { /* ignore */ } }
  }

  onStatusChange(cb) {
    if (typeof cb !== 'function') return () => {};
    this._statusCbs.add(cb);
    try { cb({ suppressed: this._suppressed, suppressedBy: this._suppressedBy }); } catch { /* ignore */ }
    return () => { this._statusCbs.delete(cb); };
  }

  _setSuppressed(suppressed, suppressedBy) {
    const by = suppressed ? (suppressedBy || '') : '';
    if (suppressed === this._suppressed && by === this._suppressedBy) return;
    this._suppressed = suppressed;
    this._suppressedBy = by;
    for (const cb of this._statusCbs) {
      try { cb({ suppressed: this._suppressed, suppressedBy: this._suppressedBy }); } catch { /* ignore */ }
    }
  }

  registerAudioSaved(conversationId, cb) {
    const key = String(conversationId || '');
    if (!key || typeof cb !== 'function') return () => {};
    let set = this._audioSavedCbs.get(key);
    if (!set) { set = new Set(); this._audioSavedCbs.set(key, set); }
    set.add(cb);
    return () => {
      const s = this._audioSavedCbs.get(key);
      if (s) { s.delete(cb); if (!s.size) this._audioSavedCbs.delete(key); }
    };
  }

  // -------------------- internal --------------------

  _send(obj) {
    const ws = this._ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify(obj)); return true; } catch { /* ignore */ }
    }
    return false;
  }

  _openWebSocket() {
    let url;
    const path = '/api/ws/audio/global';
    if (this.serverBaseUrl) {
      try {
        const u = new URL(this.serverBaseUrl);
        const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
        url = `${wsProto}//${u.host}${path}?access_token=${encodeURIComponent(this.token)}`;
      } catch {
        console.warn('[globalVoiceAudio] bad serverBaseUrl:', this.serverBaseUrl);
        this._scheduleReconnect();
        return;
      }
    } else {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      url = `${proto}//${window.location.host}${path}?access_token=${encodeURIComponent(this.token)}`;
    }
    let ws;
    try { ws = new WebSocket(url); }
    catch (e) { console.warn('[globalVoiceAudio] WS open failed:', e?.message || e); this._scheduleReconnect(); return; }
    ws.binaryType = 'arraybuffer';
    this._ws = ws;
    ws.onopen = () => {
      const reg = { type: 'register', client: 'desktop', conversation_ids: this._interest };
      if (this.deviceId) reg.device_id = this.deviceId;
      this._send(reg);
    };
    ws.onmessage = (ev) => this._onWsMessage(ev);
    ws.onerror = () => { /* 静默：真正的收尾在 onclose */ };
    ws.onclose = () => {
      this._ws = null;
      if (!this._wantConnected) return;
      this._teardownSocket();
      this._scheduleReconnect();
    };
  }

  _ensurePlayer() {
    if (this._player || !this._audioCtx) return this._player;
    this._player = new PcmStreamPlayer({
      audioCtx: this._audioCtx,
      sampleRate: this._sampleRate,
      rate: computeRelativePlaybackRate(this._targetSpeechRate, this._baseSpeechRate),
      maxBufferedSamples: _LIVE_MAX_PAUSED_SAMPLES,
      onDrained: () => {
        if (this._burstEnded && !this._paused) {
          this._setPlaying(false);
          this._stopConversationAudioIndicator();
        }
      },
      onOverflow: () => {
        this._pausedOverflow = true;
      },
    });
    return this._player;
  }

  _onWsMessage(ev) {
    if (typeof ev.data !== 'string') { this._enqueuePcm(ev.data); return; }
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'ready') {
      this._reconnectAttempt = 0;
      this._setState('open');
      if (Number(msg.sample_rate) > 0) this._sampleRate = Number(msg.sample_rate);
      return;
    }
    if (msg.type === 'speak_start') {
      const incomingConv = String(msg.conversation_id || '');
      const incomingRunId = msg.run_id != null && msg.run_id !== '' ? String(msg.run_id) : '';
      const incomingSegIdx = Number.isFinite(Number(msg.seg)) ? Number(msg.seg) : 0;
      const incomingSampleRate = Number(msg.sample_rate) > 0 ? Number(msg.sample_rate) : this._sampleRate;
      const incomingBaseRate = msg.speech_rate != null ? clampTtsSpeechRate(msg.speech_rate) : this._baseSpeechRate;

      if (this.isMicActive() || this._suppressed) {
        this._clearLatchedRun();
        this._audible = false;
        this._burstEnded = false;
        this._setPlaying(false);
        this._stopConversationAudioIndicator();
        return;
      }

      const isFocused = Boolean(incomingConv) && incomingConv === this._focusedConv;
      const isSameLatchedRun = Boolean(
        incomingConv &&
        incomingRunId &&
        this._latchedRunConv === incomingConv &&
        this._latchedRunId === incomingRunId,
      );
      const shouldBeAudible = isFocused || isSameLatchedRun;

      if (!shouldBeAudible) {
        // 新 run 覆盖了同一对话上原先锁存的旧 run 时清旧锁存；其他无关后台对话不污染原锁存。
        if (incomingConv && incomingConv === this._latchedRunConv && incomingRunId && incomingRunId !== this._latchedRunId) {
          this._clearLatchedRun(incomingConv);
        }
        this._audible = false;
        if (!this._paused && !this._player?.hasAudio()) {
          this._setPlaying(false);
          this._stopConversationAudioIndicator();
        }
        return;
      }

      // 归属原对话（聚焦启动或同 run 后续 burst 延续）：锁定本 (conv, runId) 与原对话语速。
      if (incomingRunId) {
        this._latchedRunConv = incomingConv;
        this._latchedRunId = incomingRunId;
      } else {
        this._clearLatchedRun();
      }
      if (this._speechRateByConv.has(incomingConv)) {
        this._targetSpeechRate = this._speechRateByConv.get(incomingConv);
      }

      const prevConv = String(this._currentConv || '');
      const prevRunId = this._currentRunId != null ? String(this._currentRunId) : '';
      const isSameRunAsCurrent = Boolean(
        incomingConv &&
        incomingRunId &&
        prevConv === incomingConv &&
        prevRunId === incomingRunId,
      );

      this._sampleRate = incomingSampleRate;
      this._baseSpeechRate = incomingBaseRate;

      if (!isSameRunAsCurrent) {
        this._paused = false;
        this._pausedOverflow = false;
        this._disposePlayer();
        this._syncUnits = [];
        this._stopConversationAudioIndicator();
      } else if (!this._paused) {
        // 同 run 后续 burst：若前段已播完或采样率变化则重建 player；仍在播前段则复用以衔接无截断。
        if (this._player && (!this._playing || this._player._drainedEmitted || this._player._sampleRate !== incomingSampleRate)) {
          this._disposePlayer();
        }
        if (this._player) {
          this._player.setRate(computeRelativePlaybackRate(this._targetSpeechRate, this._baseSpeechRate));
        }
      }

      this._currentConv = incomingConv;
      this._currentRunId = incomingRunId || null;
      this._currentSegIdx = incomingSegIdx;
      this._syncUnits = this._syncUnits.filter((u) => Number(u.seg ?? 0) !== this._currentSegIdx);
      this._audible = true;
      this._burstEnded = false;
      if (!this._paused) {
        this._setPlaying(Boolean(this._currentConv) && Boolean(this._currentRunId));
      }
      return;
    }
    if (msg.type === 'speak_sync') {
      const units = Array.isArray(msg.units) ? msg.units : [];
      if (units.length > 0 && this._audible && String(msg.conversation_id || '') === String(this._currentConv || '')) {
        this._syncUnits = [...this._syncUnits, ...units];
        if (!this._paused) this._startSyncLoop();
      }
      return;
    }
    if (msg.type === 'channel_status') {
      const suppressed = msg.active === false;
      this._setSuppressed(suppressed, msg.suppressed_by);
      if (suppressed) {
        this._clearLatchedRun();
        if (this._playing || this._paused || this._player?.hasAudio()) {
          this._haltPlayback();
        }
      }
      return;
    }
    if (msg.type === 'speak_end') {
      if (!this._audible) return;
      this._burstEnded = true;
      if (this._player) {
        this._player.markStreamEnded();
      } else if (!this._paused) {
        this._setPlaying(false);
        this._stopConversationAudioIndicator();
      }
      return;
    }
    if (msg.type === 'audio_saved') {
      const cid = String(msg.conversation_id || '');
      const set = this._audioSavedCbs.get(cid);
      if (set && msg.run_id) for (const cb of set) { try { cb(msg.run_id, msg.audio || null); } catch { /* ignore */ } }
      return;
    }
  }

  _enqueuePcm(arrayBuffer) {
    if (!this._audioCtx) return;
    if (!this._audible || this.isMicActive()) {
      return;
    }
    const player = this._ensurePlayer();
    if (!player) return;
    player.setSampleRate(this._sampleRate);
    player.enqueuePcm(new Uint8Array(arrayBuffer), this._currentSegIdx);
    this._startConversationAudioIndicator();
    if (this._syncUnits.length > 0 && !this._paused) this._startSyncLoop();
  }

  _teardownSocket() {
    this._clearLatchedRun();
    this._haltPlayback();
    this._currentConv = null;
    this._currentRunId = null;
    this._setSuppressed(false, '');
    const ws = this._ws;
    this._ws = null;
    if (ws) {
      ws.onopen = null; ws.onmessage = null; ws.onerror = null; ws.onclose = null;
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      } catch { /* ignore */ }
    }
  }

  stopIfPlaying() {
    this._clearLatchedRun();
    if (!this._playing && !this._paused && !this._player?.hasAudio()) return;
    const prevConv = this._playingConv || String(this._currentConv || '');
    this._haltPlayback();
    if (!this._suppressed && prevConv) {
      this._send({ type: 'stop_playback', conversation_id: prevConv });
    }
  }

  _closeAudioCtx() {
    const ctx = this._audioCtx;
    this._audioCtx = null;
    if (ctx && ctx.state !== 'closed') ctx.close().catch(() => {});
  }
}

export const globalVoiceAudio = new GlobalVoiceAudio();
messageAudioController.registerLiveStopper(() => {
  globalVoiceAudio.stopIfPlaying();
});
messageAudioController.registerLiveControls({
  pause: () => globalVoiceAudio.pause(),
  resume: () => globalVoiceAudio.resume(),
  stop: () => globalVoiceAudio.stopIfPlaying(),
  stopForConversation: (cid) => globalVoiceAudio.stopForConversation(cid),
  setSpeechRate: (rate, opts) => globalVoiceAudio.setSpeechRate(rate, opts),
});
bindMessageAudioConversationReporter(messageAudioController);
