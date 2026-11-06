import { VoiceDictationSession, getDictationCaptureStatus } from '../../src/utils/voiceDictation.js';

document.body.innerHTML = '<h1>语音压低真机验证</h1><button id="start">开始录音</button> <button id="stop">停止录音</button><pre id="status">待开始</pre>';
let session;
window.voiceProbe = { events: [], status: () => ({ state: session?.state, capture: getDictationCaptureStatus() }) };
function event(type, detail = '') {
  window.voiceProbe.events.push({ type, detail, time: Date.now() });
  document.querySelector('#status').textContent = `${type}\n${detail}`;
}
document.querySelector('#start').onclick = async () => {
  session = new VoiceDictationSession({
    serverBaseUrl: new URL(location.href).searchParams.get('server'),
    onResult: text => event('识别结果', text),
    onDone: text => event('录音结束', text),
    onError: error => event('错误', error),
  });
  event('正在启动');
  await session.start();
  if (session.state === 'recording') event('正在录音');
};
document.querySelector('#stop').onclick = () => { event('正在停止'); session?.stop(); };
