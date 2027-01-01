import { createConversationAudioReporter } from './conversationAudio.js';
import { messageAudioController } from '../flops-chat-ui/tts/messageAudioController.js';
import { getAudioOutputContextTime, resolveScheduledPcmPosition } from '../flops-chat-ui/tts/ttsPlaybackClock.js';

/**
 * Desktop 全局 TTS 音频订阅者（单例）。
 *
 * 取代原来「每个 ChatConversationPanel 各连一条 /api/ws/audio」的做法：整个 app 只连**一条**
 * /api/ws/audio/global（不绑 conversation_id）+ 一个 AudioContext。后端按优先级裁决把该用户
 * 「当前应出声的对话」的 PCM 推下来（Mobile 在场时后端根本不推给 Desktop）。
 *
 * 协议（见 backend/routers/tts.py 的 ws_audio_global）：
 *   连上先收 {"type":"ready",...}；本端**必须**发 register 声明身份，可随开关 tab 发 interest：
 *     ↑ {"type":"register","client":"desktop","conversation_ids":[...openTabIds]}
 *     ↑ {"type":"interest","conversation_ids":[...openTabIds]}
 *   下行 {"type":"speak_start","conversation_id","run_id","sample_rate"} → 二进制 PCM... →
 *        {"type":"speak_end",...} / {"type":"audio_saved","conversation_id","run_id","audio"}
 *   裸 PCM 无头，归属「最近 speak_start 的 conversation_id」（后端每用户 burst 串行，不交错）。
 *
 * 出声规则（decision ②）：后端按 openTabIds 投递（各 tab 的 audio_saved 都到、回放按钮即时亮），
 * 但**只播放 conversation_id === 当前聚焦 panel** 的 PCM，其余丢弃。
 *
 * 与 voiceSynthesis.js 的 PCM 无缝排程逻辑一致；差别是多路复用 + 聚焦过滤 + register/interest 上行。
 */

// WS 断线后自动重连的退避梯度（毫秒）；超过末项后固定用末项，直到连上或主动关闭。
const _RECONNECT_DELAYS = [1000, 2000, 5000];

export class GlobalVoiceAudio {
  constructor() {
    // idle=未开/主动关；connecting=正在连；open=已连；disconnected=意外断开、退避重连中。
    this.state = 'idle';
    this._stateCbs = new Set();   // Set<cb(state)>
    this._wantConnected = false;  // 是否「应当保持连接」（connect 置真 / disconnect 置假）→ 决定要不要重连
    this._reconnectTimer = null;
    this._reconnectAttempt = 0;   // 退避梯度下标；连上（收到 ready）后归零
    this.token = '';
    this.serverBaseUrl = '';
    this.deviceId = '';
    this._ws = null;
    this._audioCtx = null;
    this._sampleRate = 24000;
    this._byteCarry = new Uint8Array(0);
    this._playhead = 0;
    this._activeSources = new Set();

    this._interest = [];        // openTabIds（上报后端要订阅的对话集）
    this._focusedConv = '';     // speak_start 时用它判定本 burst 是否出声（锁存进 _audible）
    this._currentConv = null;   // 最近 speak_start 的对话（PCM 归属）
    this._currentRunId = null;
    this._currentSegIdx = 0;
    this._scheduledChunks = [];
    this._burstPcmMs = 0;
    this._syncUnits = [];
    this._syncRafId = 0;
    // 出声锁存：在 speak_start 时判定一次「本 burst 是否属于当时聚焦的对话」，之后一路播到
    // speak_end，中途切 tab（改 _focusedConv）不再影响——这样切走不打断已在播的语音。
    this._audible = false;
    this._burstEnded = false;   // 本 burst 已收到 speak_end（无更多 PCM），供尾音放完后落 _playing
    this._audioSavedCbs = new Map(); // conversationId -> Set<cb(runId, audio)>

    // 播放态（供回放按钮联动）：实时流式朗读某 run 时，那条消息的 MessageAudioButton 显示为播放中。
    this._playing = false;
    this._playingConv = '';
    this._playingRun = null;
    this._playbackCbs = new Set(); // Set<cb({playing, conversationId, runId})>
    this._stopFallbackTimer = null; // stop() 后等后端 speak_end 落态的兜底定时器
    this._conversationAudioReporter = null;

    // 压制状态：后端 channel_status 控制帧告知本端是否为获胜渠道。Mobile 在场时 Desktop 被压制
    // （连着但收不到音频），此时开关按钮该显示"被手机压制"。
    this._suppressed = false;
    this._suppressedBy = '';    // 'mobile_broadcast' | 'mobile_single' | 'desktop' | 'web' | ''
    this._statusCbs = new Set(); // Set<cb({suppressed, suppressedBy})>

    // 本机真实麦克风占用集合（引用计数）：开麦立即停播并丢弃期间全部朗读，关麦后不补播旧段。
    this._micHolders = new Set();
    this._onWindowOnline = () => {
      if (this._wantConnected && this.state === 'disconnected') {
        this._clearReconnectTimer();
        this._reconnectAttempt = 0;
        this._beginConnect();
      }
    };
  }

  /** 幂等连接。须在用户手势内首次调用（AudioContext）。token/serverBaseUrl/deviceId 变化会重连。
   *  外部每次调用都重置重连退避（视作用户明确想连）。 */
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
    this._reconnectAttempt = 0; // 外部 connect：重置退避
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', this._onWindowOnline);
    }
    if (!targetChanged && (this.state === 'connecting' || this.state === 'open')) {
      return; // 已连 / 正在连同一目标
    }
    if (targetChanged) this._teardownSocket(); // 目标变了：拆旧 socket（保留 audioCtx 复用）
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

  /** 窗口聚焦时上报活跃：仅在同优先级桌面端间切换胜出者，绝不越级覆盖手机端。 */
  notifyActive() {
    this._send({ type: 'activate' });
  }

  isMicActive() {
    return this._micHolders.size > 0;
  }

  /** 真实麦克风开启时登记占用：立即停播本机正在播放的朗读，期间屏蔽新朗读，不主动断连。 */
  acquireMicGuard(holderId) {
    const key = String(holderId || 'default');
    const wasActive = this._micHolders.size > 0;
    this._micHolders.add(key);
    if (wasActive) return;
    try { messageAudioController.stop(); } catch { /* ignore */ }
    const wasPlaying = this._playing || this._activeSources.size > 0;
    const prevConv = this._playingConv || String(this._currentConv || '');
    this._haltPlayback();
    // 仅当本机当前确为获胜且正在朗读的一方时，提前释放服务端本对话说话档，绝不误伤其他设备。
    if (wasPlaying && !this._suppressed && prevConv) {
      this._send({ type: 'stop_playback', conversation_id: prevConv });
    }
  }

  /** 真实麦克风关闭/拆除时释放占用：绝不把开麦期间已屏蔽的旧 burst 翻回出声，等关麦后新 speak_start 恢复。 */
  releaseMicGuard(holderId) {
    this._micHolders.delete(String(holderId || 'default'));
  }

  /** 订阅连接状态变化（idle/connecting/open/disconnected）。立即回调一次当前态；返回取消函数。 */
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

  /** 建 AudioContext（缺则建，重连复用旧的）+ 开 WS。失败纳入退避重连。 */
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

  /** 意外断开 → 置 disconnected（UI 显示断连）+ 按退避梯度定时重连。主动关闭（!_wantConnected）不重连。 */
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

  /** 更新兴趣集（openTabIds）。连着就即时上报；重连后 register 里也会带。 */
  setInterest(conversationIds) {
    this._interest = Array.isArray(conversationIds) ? conversationIds.map(String) : [];
    this._send({ type: 'interest', conversation_ids: this._interest });
  }

  /** 设置当前聚焦对话。仅影响「下一个 speak_start 是否出声」的判定；不打断已在播的 burst
   *  —— 切 tab 时旧对话的语音在后台自然播完（出声与否已在 speak_start 锁存进 _audible）。 */
  setFocusedConversation(conversationId) {
    const next = String(conversationId || '');
    if (next === this._focusedConv) return;
    this._focusedConv = next;
  }

  /** 静音当前正在播放的音频，但保持 WS 订阅（后续 run 仍会播）。用户主动发新消息 / 点停止时调。 */
  stopPlayback() {
    this._haltPlayback();
  }

  /** 打断当前实时流式朗读（回放按钮点「停止」时调）。
   *  纯服务端闭环：只发 stop_playback 控制帧触发后端 abort。
   *  后端 abort 后补发 speak_end → 前端据此消音+落态（server-driven，不走本地消音）。
   *  WS 不可用才本地兜底。 */
  stop() {
    const convId = this._playingConv || String(this._currentConv || '');
    const sent = this._send({ type: 'stop_playback', conversation_id: convId });
    if (!sent) {
      // WS 不可用：纯本地兜底
      this._audible = false;
      this._stopActiveSources();
      this._haltPlayback();
      return;
    }
    // 发帧后立刻挡后续 PCM + 清 AudioContext 排程 backlog → 即时消音。
    // 若 speak_end 已经到了（尾音播放中被打断）：后端不会再发新的 speak_end，
    // 且 onended 已被 _stopActiveSources() 干掉 → 唯一落态路径没了，必须立刻落。
    // 若 speak_end 还没到（流式中途打断）：落态等后端 abort 触发的 speak_end 自然驱动，
    // 给 audio_saved 留出到达窗口（segments 先被填上，speak_end 后平滑翻 ▶）。
    this._audible = false;
    this._stopActiveSources();
    if (this._burstEnded) {
      this._haltPlayback();
      return;
    }
    if (this._stopFallbackTimer) clearTimeout(this._stopFallbackTimer);
    this._stopFallbackTimer = setTimeout(() => {
      this._stopFallbackTimer = null;
      this._haltPlayback();
    }, 5000);
  }

  /** 停当前音源 + 降下 _audible（否则本 burst 后续 PCM 会重新出声）+ 落 _playing。 */
  _haltPlayback() {
    this._audible = false;
    this._burstEnded = true;
    this._stopSyncLoop();
    this._scheduledChunks = [];
    this._burstPcmMs = 0;
    this._syncUnits = [];
    this._stopActiveSources();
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
      if (!this._playing || !this._audible || !this._audioCtx) {
        this._syncRafId = 0;
        return;
      }
      const outTime = getAudioOutputContextTime(this._audioCtx);
      while (
        this._scheduledChunks.length > 2 &&
        this._scheduledChunks[1].endCtxTime < outTime - 1.5
      ) {
        this._scheduledChunks.shift();
      }
      const pos = resolveScheduledPcmPosition(this._scheduledChunks, outTime);
      if (pos && this._currentConv && this._currentRunId) {
        messageAudioController.updateLiveStreaming({
          conversationId: this._currentConv,
          runId: this._currentRunId,
          segIdx: pos.segIdx,
          timeMs: pos.timeMs,
          units: this._syncUnits,
        });
      }
      this._syncRafId = requestAnimationFrame(tick);
    };
    this._syncRafId = requestAnimationFrame(tick);
  }

  _startConversationAudioIndicator() {
    if (!this._audible || !this._currentConv) return;
    if (!this._conversationAudioReporter) {
      this._conversationAudioReporter = createConversationAudioReporter('tts', String(this._currentConv));
    }
    this._conversationAudioReporter.setAudible(true);
  }

  _stopConversationAudioIndicator() {
    this._conversationAudioReporter?.release();
    this._conversationAudioReporter = null;
  }

  /** 订阅播放态变化（实时流式朗读到某 conv/run）。立即用当前态回调一次；返回取消函数。 */
  onPlaybackChange(cb) {
    if (typeof cb !== 'function') return () => {};
    this._playbackCbs.add(cb);
    try { cb(this._playbackSnapshot()); } catch { /* ignore */ }
    return () => { this._playbackCbs.delete(cb); };
  }

  _playbackSnapshot() {
    return { playing: this._playing, conversationId: this._playingConv, runId: this._playingRun };
  }

  _setPlaying(playing) {
    // 播放态落 false（无论后端 speak_end 还是本地兜底触发）→ 清掉 stop 的兜底定时器。
    if (!playing && this._stopFallbackTimer) {
      clearTimeout(this._stopFallbackTimer);
      this._stopFallbackTimer = null;
    }
    if (!playing) {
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

  /** 订阅压制状态变化（后端 channel_status）。立即用当前状态回调一次；返回取消函数。 */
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

  /** panel 注册自己的 audio_saved 处理（按对话路由）；返回取消函数。 */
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
      // 声明身份 + 设备 id + 首次兴趣集（register 自带 conversation_ids，避免与 interest 竞态）
      const reg = { type: 'register', client: 'desktop', conversation_ids: this._interest };
      if (this.deviceId) reg.device_id = this.deviceId;
      this._send(reg);
    };
    ws.onmessage = (ev) => this._onWsMessage(ev);
    ws.onerror = () => { /* 静默：真正的收尾在 onclose */ };
    ws.onclose = () => {
      this._ws = null;
      if (!this._wantConnected) return; // 主动 disconnect：不重连
      this._teardownSocket();           // 清播放/压制态（ws 已置空，幂等）
      this._scheduleReconnect();        // 意外断开 → 退避重连
    };
  }

  _onWsMessage(ev) {
    if (typeof ev.data !== 'string') { this._enqueuePcm(ev.data); return; }
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'ready') {
      this._reconnectAttempt = 0; // 连上：重置退避
      this._setState('open');
      if (Number(msg.sample_rate) > 0) this._sampleRate = Number(msg.sample_rate);
      return;
    }
    if (msg.type === 'speak_start') {
      if (Number(msg.sample_rate) > 0) this._sampleRate = Number(msg.sample_rate);
      // 换 run/对话：清掉旧排程（改口 / 切对话），避免叠音
      if (this._currentRunId && msg.run_id && msg.run_id !== this._currentRunId) {
        this._stopActiveSources();
        this._syncUnits = [];
      }
      this._stopConversationAudioIndicator();
      this._currentConv = String(msg.conversation_id || '');
      this._currentRunId = msg.run_id || null;
      this._currentSegIdx = Number.isFinite(Number(msg.seg)) ? Number(msg.seg) : 0;
      this._scheduledChunks = [];
      this._burstPcmMs = 0;
      this._syncUnits = this._syncUnits.filter((u) => Number(u.seg ?? 0) !== this._currentSegIdx);
      // 麦克风开启期间新产生的朗读：直接屏蔽丢弃，不排程也不置播放态，关麦后不补播。
      if (this.isMicActive()) {
        this._audible = false;
        this._burstEnded = false;
        this._setPlaying(false);
        return;
      }
      // 出声判定锁存一次：只在 burst 开始时按当时聚焦对话决定 PCM 要不要排程出声。之后切 tab 不改。
      this._audible = Boolean(this._currentConv) && this._currentConv === this._focusedConv;
      this._burstEnded = false;
      // 「点亮回放按钮」与「是否出声」解耦：只要本端被选为出声渠道在朗读某 run，就点亮该 run 的
      // 按钮（显示 ⏹/可打断），跟当前聚焦哪个 tab 无关——否则焦点没对上时按钮不显示播放态。
      this._setPlaying(Boolean(this._currentConv) && Boolean(this._currentRunId));
      return;
    }
    if (msg.type === 'speak_sync') {
      const units = Array.isArray(msg.units) ? msg.units : [];
      if (units.length > 0 && this._audible && String(msg.conversation_id || '') === String(this._currentConv || '')) {
        this._syncUnits = [...this._syncUnits, ...units];
        this._startSyncLoop();
      }
      return;
    }
    if (msg.type === 'channel_status') {
      // 后端优先级裁决结果：active=false 表示本端被更高优先级或其他活跃设备压制，暂不出声。
      const suppressed = msg.active === false;
      this._setSuppressed(suppressed, msg.suppressed_by);
      if (suppressed && (this._playing || this._activeSources.size > 0)) {
        this._haltPlayback();
      }
      return;
    }
    if (msg.type === 'speak_end') {
      // 让尾音自然播完：无更多 PCM，等最后一个音源 onended 落 _playing；已放空则立刻落。
      this._burstEnded = true;
      if (this._activeSources.size === 0) {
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

  /** 收到一段 PCM：只有本 burst 在 speak_start 时被判定为出声（_audible）且未开麦才排程播放，否则丢弃。 */
  _enqueuePcm(arrayBuffer) {
    if (!this._audioCtx) return;
    // 出声过滤：非出声 burst（背景 tab 起的 / 被压制 / 开麦期间）的音频不排程（后端仍投递以点亮 audio_saved）。
    if (!this._audible || this.isMicActive()) {
      this._byteCarry = new Uint8Array(0); // 丢弃残留，避免跨 burst 拼接
      return;
    }
    const incoming = new Uint8Array(arrayBuffer);
    const merged = new Uint8Array(this._byteCarry.length + incoming.length);
    merged.set(this._byteCarry, 0);
    merged.set(incoming, this._byteCarry.length);
    const usable = merged.length - (merged.length % 2);
    this._byteCarry = merged.slice(usable);
    if (usable <= 0) return;

    const int16 = new Int16Array(merged.buffer, 0, usable / 2);
    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 0x8000;

    const ctx = this._audioCtx;
    const buffer = ctx.createBuffer(1, float32.length, this._sampleRate);
    buffer.getChannelData(0).set(float32);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    const now = ctx.currentTime;
    if (this._playhead < now + 0.05) this._playhead = now + 0.05;
    const startAt = this._playhead;
    const endAt = startAt + buffer.duration;
    const pcmStartMs = this._burstPcmMs;
    const pcmEndMs = pcmStartMs + buffer.duration * 1000;
    this._burstPcmMs = pcmEndMs;
    this._scheduledChunks.push({
      segIdx: this._currentSegIdx,
      startCtxTime: startAt,
      endCtxTime: endAt,
      pcmStartMs,
      pcmEndMs,
    });
    if (this._syncUnits.length > 0) this._startSyncLoop();
    this._activeSources.add(src);
    this._startConversationAudioIndicator();
    src.onended = () => {
      this._activeSources.delete(src);
      // 尾音放完（speak_end 已到且音源全空）→ 落播放态，回放按钮从 ⏹ 变回 ▶。
      if (this._burstEnded && this._activeSources.size === 0) {
        this._setPlaying(false);
        this._stopConversationAudioIndicator();
      }
    };
    try { src.start(startAt); } catch { /* ctx 已关 */ }
    this._playhead = endAt;
  }

  _stopActiveSources() {
    for (const src of this._activeSources) {
      try { src.onended = null; src.stop(); } catch { /* ignore */ }
    }
    this._activeSources.clear();
    this._stopConversationAudioIndicator();
    this._byteCarry = new Uint8Array(0);
    this._playhead = this._audioCtx ? this._audioCtx.currentTime : 0;
  }

  /** 拆 socket + 清播放/压制态，但保留 audioCtx 供重连复用（意外断开 / 换目标都走这里）。 */
  _teardownSocket() {
    this._stopActiveSources();
    this._audible = false;
    this._burstEnded = false;
    this._setPlaying(false); // 断连：回放按钮回落 ▶
    this._stopConversationAudioIndicator();
    this._currentConv = null;
    this._currentRunId = null;
    // 断连后压制状态未知：回落为"未压制"（重连后后端会重发 channel_status 校正）。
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

  /** 仅当本机当前确在播报实时朗读时停止（供按需历史/选区播放互斥调用，绝不误伤被压制/他端）。 */
  stopIfPlaying() {
    if (!this._playing && this._activeSources.size === 0) return;
    const prevConv = this._playingConv || String(this._currentConv || '');
    this._haltPlayback();
    if (!this._suppressed && prevConv) {
      this._send({ type: 'stop_playback', conversation_id: prevConv });
    }
  }

  /** 关 AudioContext（仅主动 disconnect 时；重连不关，复用）。 */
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
