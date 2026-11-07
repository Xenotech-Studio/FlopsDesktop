// Silent transport fixture: executes the actual module with deterministic media/WS seams.
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
function fixture({source, continuous = true, platform = 'darwin'} = {}) {
  source ||= fs.readFileSync(process.env.FLOPS_DICTATION_SOURCE || path.join(__dirname, '../../src/utils/voiceDictation.js'), 'utf8');
  const sockets = [], errors = [], segments = [], done = [], volume = [], timers = new Map();
  let timerId = 0;
  class Socket {
    static OPEN = 1; static CONNECTING = 0;
    constructor() { this.readyState = 1; this.bufferedAmount = 0; this.messages = []; sockets.push(this); }
    send(data) { this.messages.push(typeof data === 'string' ? JSON.parse(data) : Buffer.from(data)); }
    close() { this.readyState = 3; }
    receive(message) { this.onmessage?.({data: JSON.stringify(message)}); }
    ready() { this.receive({type: 'ready'}); }
    finish(text = '') { this.receive({type: 'result', text, last: true}); this.receive({type: 'done'}); }
    pcm() { return Buffer.concat(this.messages.filter(Buffer.isBuffer)); }
  }
  const context = {console, URL, crypto: require('node:crypto'), Uint8Array, Int16Array, Float32Array, ArrayBuffer,
    WebSocket: Socket, lsGet: (_key, fallback) => fallback,
    setTimeout: (fn, ms) => {const id = ++timerId; timers.set(id, {fn, ms}); return id;}, clearTimeout: id => timers.delete(id),
    navigator: {mediaDevices: {getUserMedia: async () => ({getTracks: () => [{stop() {}}]})}},
    window: {location: {protocol: 'http:', host: 'localhost'}, flopsCore: {platform, systemVolume: {
      start: async () => volume.push('start'), stop: async () => volume.push('stop'),
    }}},
  };
  vm.runInNewContext(source.replace(/^import .*;$/gm, '').replace(/export /g, '') + '\nthis.Session = VoiceDictationSession; this.convert = floatTo16kInt16;', context);
  const session = new context.Session({continuous, onError: e => errors.push(e), onSegmentEnd: t => segments.push(t), onDone: t => done.push(t)});
  session._openBrowserPipeline = session._openAudioPipeline = async () => {};
  function feed(samples) {
    for (let i = 0; i < samples.length; i += 128) {
      if (!['starting', 'recording'].includes(session.state)) break;
      const f = samples.subarray(i, i + 128);
      if (continuous) session._vadFeed(f, 16000);
      session._pushPcm(context.convert(f, 16000));
    }
  }
  const tone = (ms, amplitude = .03) => feed(new Float32Array(ms * 16).fill(amplitude));
  return {session, sockets, errors, segments, done, volume, timers, feed, tone};
}
module.exports = {fixture};
