// Manual opt-in only. Do not run unattended; opens the real microphone.
if (process.env.FLOPS_ALLOW_MIC_TEST !== '1') throw new Error('仅供用户在场验收：需显式设置 FLOPS_ALLOW_MIC_TEST=1；静默测试请运行 test:voice-capture');
// Real microphone + system volume + production preload/VoiceDictationSession.
// Local WS validates transport only; it does NOT certify speech recognition.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, systemPreferences } = require('electron');
const { WebSocketServer } = require('ws');
const { registerSystemVolume } = require('../main/systemVolume');
const temp = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(temp.startsWith('/tmp/flops-probe-'));
fs.mkdirSync(temp, { recursive: true });
app.setPath('userData', temp);
app.setPath('sessionData', temp);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let window, server, volumeTimer;
const volumeApi = require(`../native/system-volume/bin/${process.arch}/system_volume.node`);
const chunks = [];
const evidence = { events: [], pcmBytes: 0, finish: false };
const mark = type => { evidence.events.push({ type, time: Date.now() }); console.log(type); };
registerSystemVolume({ app, ipcMain, systemPreferences });
ipcMain.on('native-scroll:available', event => { event.returnValue = false; });
ipcMain.on('localSettings:hydrate', event => { event.returnValue = {}; });
async function waitFor(code, label) {
  for (let i = 0; i < 200; i++) {
    if (await window.webContents.executeJavaScript(code)) return;
    await delay(50);
  }
  throw new Error(`timeout: ${label}`);
}
async function click(selector) {
  const point = await window.webContents.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
  window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
  window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
}
app.whenReady().then(async () => {
  const config = require('../config/webpack.config');
  await new Promise((resolve, reject) => require('webpack')({ ...config, mode: 'development', devtool: false,
    entry: path.join(__dirname, 'fixtures/voice-capture-renderer.js'),
    output: { path: temp, filename: 'fixture.js' }, plugins: [],
  }, (error, stats) => error || stats.hasErrors() ? reject(error || new Error(stats.toString('errors-only'))) : resolve()));
  fs.writeFileSync(path.join(temp, 'index.html'), '<meta charset="utf-8"><script defer src="fixture.js"></script>');
  server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => server.once('listening', resolve));
  server.on('connection', socket => {
    socket.send(JSON.stringify({ type: 'ready' }));
    socket.on('message', (data, binary) => {
      if (binary) { assert.equal(data.length % 2, 0); chunks.push(data); evidence.pcmBytes += data.length; }
      else if (JSON.parse(data).type === 'finish') {
        evidence.finish = true; mark('ws-finish');
        // Hold recognition finalization to verify the mic was already released.
        setTimeout(() => socket.send(JSON.stringify({ type: 'done' })), 2500);
      }
    });
  });
  window = new BrowserWindow({ show: true, width: 680, height: 400,
    webPreferences: { preload: path.join(__dirname, '../bridge/preload.js'), contextIsolation: true, sandbox: true } });
  await window.loadFile(path.join(temp, 'index.html'), { query: { server: `http://127.0.0.1:${server.address().port}` } });
  await waitFor('!!window.voiceProbe', 'renderer');
  mark('window-ready');
  await delay(1500);
  evidence.volumeTransitions = [];
  const sampleVolume = () => {
    const scalar = volumeApi.snapshot().find(d => d.default)?.value;
    if (evidence.volumeTransitions.at(-1)?.scalar !== scalar) evidence.volumeTransitions.push({ time: Date.now(), scalar });
  };
  sampleVolume(); volumeTimer = setInterval(sampleVolume, 5);
  mark('click-start'); await click('#start');
  await waitFor('window.voiceProbe.status().state === "recording"', 'recording');
  assert.equal((await window.webContents.executeJavaScript('window.voiceProbe.status()')).capture.mode, 'browser');
  mark('recording');
  await delay(Number(process.env.FLOPS_VOICE_PROBE_MS || 2000));
  mark('click-stop'); await click('#stop');
  await waitFor('window.voiceProbe.status().state === "closed"', 'closed');
  clearInterval(volumeTimer); sampleVolume();
  const scalars = evidence.volumeTransitions.map(s => s.scalar);
  assert.deepEqual(scalars, [scalars[0], Math.fround(scalars[0] / 4), scalars[0]]);
  assert.ok(evidence.pcmBytes >= 32000);
  assert.ok(evidence.finish);
  const pcm = Buffer.concat(chunks);
  let power = 0, peak = 0;
  for (let i = 0; i < pcm.length; i += 2) { const value = pcm.readInt16LE(i) / 32768; power += value * value; peak = Math.max(peak, Math.abs(value)); }
  evidence.rms = Math.sqrt(power / (pcm.length / 2)); evidence.peak = peak;
  assert.ok(evidence.rms > 0);
  evidence.scope = '真实麦克风与生产录音模块；本地 WebSocket 验证 PCM 传输，不代表云端语音识别准确率';
  evidence.soundPlayed = false;
  evidence.renderer = await window.webContents.executeJavaScript('window.voiceProbe.events');
  // No raw microphone audio is retained.
  fs.writeFileSync(path.join(__dirname, '../docs/system-volume-pcm-validation.json'), JSON.stringify(evidence, null, 2));
  console.log('PASS real microphone → getUserMedia → AudioWorklet → _pushPcm → WebSocket; evidence:', temp);
  window.destroy(); server.close(); app.quit();
}).catch(error => { console.error(error); clearInterval(volumeTimer); window?.destroy(); server?.close(); process.exitCode = 1; app.quit(); });
