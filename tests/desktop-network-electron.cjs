const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const input = JSON.parse(process.env.FLOPS_GATEWAY_PROBE);
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  const html = path.join(input.directory, 'probe.html');
  fs.writeFileSync(html, '<!doctype html><meta charset="UTF-8"><title>Flops gateway probe</title>');
  await win.loadFile(html);
  const baseline = !input.gateway;
  let mainStatus = null;
  if (input.real) {
    const business = require('../main/businessNetwork');
    business.configureGateway(async () => input.gateway);
    const state = await business.initialize();
    if (state.gui_effective !== true) throw new Error('Probe did not apply the Core network preference');
    const url = 'https://flops.xenotech.studio/api/cobrowser/executor_windows?' +
      new URLSearchParams({ executor_id: input.device });
    const options = { headers: { Authorization: 'Bearer ' + input.token }, signal: AbortSignal.timeout(6000) };
    const call = baseline ? require('electron').session.defaultSession.fetch.bind(require('electron').session.defaultSession) :
      business.businessFetch;
    mainStatus = await call(url, options).then(async res => {
      const body = await res.json();
      return res.status === 200 && Array.isArray(body.window_ids) ? res.status : false;
    }, () => null);
  }
  const outcome = await win.webContents.executeJavaScript(`(async () => {
    const input = ${JSON.stringify(input)};
    if (input.gateway) {
      const { installDesktopNetwork } = await import(${JSON.stringify(pathToFileURL(path.join(__dirname, '../src/lib/desktopNetwork.mjs')).href)});
      installDesktopNetwork(input.gateway);
    }
    const token = input.token || 'isolated-fixture';
    const response = await fetch('https://flops.xenotech.studio' + (input.real ? '/api/conversations?limit=1' : '/api/conversations/fixture/meta'),
      { headers: {Authorization: 'Bearer ' + token}, signal: AbortSignal.timeout(6000) })
      .then(async res => ({status: res.status, body: res.ok ? await res.json() : (await res.text()).slice(0, 400)}), () => null);
    const terminal = await new Promise(resolve => {
      const params = new URLSearchParams({ access_token: token });
      if (input.real) { params.set('device_id', input.device); params.set('term_id', input.term); }
      const ws = new WebSocket('wss://flops.xenotech.studio/api/ws/terminal?' + params);
      const timer = setTimeout(() => { ws.close(); resolve(null); }, 7500);
      const send = data_b64 => ws.send(JSON.stringify({ type: 'term_input', data_b64 }));
      if (!input.real) ws.onopen = () => send('eA==');
      let output = '';
      ws.onmessage = ({data}) => {
        const message = JSON.parse(data);
        if (input.real) {
          if (message.type === 'term_ready') {
            send(input.input);
            return;
          }
          if (message.type === 'term_output') {
            output += atob(message.data_b64 || '');
            if (!output.includes('flops_gateway_ok')) return;
            ws.send(JSON.stringify({type: 'term_kill'}));
          } else if (message.type !== 'term_error') return;
        }
        clearTimeout(timer); ws.close(); resolve(message);
      };
      ws.onerror = () => { clearTimeout(timer); resolve(null); };
    });
    const thirdParty = new WebSocket('ws://127.0.0.1:9/non-flops');
    thirdParty.addEventListener('error', () => {});
    const thirdPartyUrl = thirdParty.url;
    thirdParty.close();
    return { response, terminal, thirdPartyUrl };
  })()`);
  if (input.real && outcome.response?.status === 200) outcome.response.body = 'authorized session list';
  console.log(JSON.stringify({ ...outcome, mainStatus }));
  const expected = baseline ? (!outcome.response && !outcome.terminal) :
    outcome.response?.status === 200 && (input.real ? outcome.terminal?.type === 'term_output' :
      outcome.response?.body?.origin === input.expected && outcome.terminal?.origin === input.expected &&
      outcome.terminal?.data_b64 === 'eA==');
  app.exit(expected && (!input.real || mainStatus === (baseline ? null : 200)) &&
    outcome.thirdPartyUrl === 'ws://127.0.0.1:9/non-flops' ? 0 : 1);
}).catch(error => { console.error(error); app.exit(1); });
