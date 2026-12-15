// ./node_modules/.bin/electron scripts/test-welcome-composer-layout-electron.cjs --user-data-dir="$(mktemp -d)"
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const webpack = require('webpack');
const config = require('../config/webpack.config');

const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile, 'Use a fresh --user-data-dir for this test');
app.dock?.hide();

// Run the real App, tab adoption and Slate submit. Hold the first SSE frame until
// the normal composer has mounted with an empty panelId.
function mockServices() {
  const base = 'https://probe.invalid';
  window.flopsCore = {
    runtimeBaseUrl: base,
    session: async () => ({ session: { user_id: 'probe', access_token: 'probe', server_base_url: base } }),
    runtimeInfo: async () => ({ ok: true, device: { device_id: 'probe' } }),
    getConversation: async id => ({ conversation: { id, messages: [{ role: 'user', content: 'hello' }] } }),
  };
  window.WebSocket = class extends EventTarget { send() {} close() {} };
  window.fetch = async (url, init = {}) => {
    if (url.endsWith('/conversation-pins')) {
      const ids = init.body ? ['first'] : [];
      return Response.json({ conversation_ids: ids, seq: ids.length, initialized: true, collapsed_ids: [] });
    }
    if (url.endsWith('/core/chat/inbox/stream')) return new Response(new ReadableStream());
    if (url.endsWith('/core/chat/stream')) {
      window.sent = JSON.parse(init.body);
      return new Response(new ReadableStream({
        start(controller) {
          window.emitFrame = frame => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'));
        },
      }));
    }
    return Response.json({ items: [], projects: [], devices: [], tabs: [] });
  };
}

app.whenReady().then(async () => {
  const out = fs.mkdtempSync(path.join(profile, 'welcome-'));
  const mocks = path.join(out, 'services.js');
  fs.writeFileSync(mocks, `(${mockServices})();`);
  await new Promise((resolve, reject) => webpack({
    ...config, mode: 'development', devtool: false,
    entry: { bundle: [mocks, config.entry.bundle] },
    output: { ...config.output, path: out },
  }, (error, stats) => {
    if (error || stats.hasErrors()) reject(error || Error(stats.toString('errors-only')));
    else resolve();
  }));

  setTimeout(() => { console.error('Welcome composer probe timed out'); app.exit(1); }, 30000).unref();
  const win = new BrowserWindow({
    show: false, useContentSize: true, width: 1280, height: 800,
    webPreferences: { offscreen: true, backgroundThrottling: false },
  });
  const wc = win.webContents;
  wc.session.webRequest.onBeforeRequest(({ url }, reply) => reply({ cancel: /^(https?|wss?):/.test(url) }));
  const js = code => wc.executeJavaScript(code);
  async function until(condition) {
    for (let i = 0; i < 150; i++) {
      if (await js(`Boolean(${condition})`)) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw Error('Timed out waiting for ' + condition);
  }
  async function checkAlignment(stage) {
    const [messages, composer] = await js(`['.chat-area-scroll-inner', '.chat-composer-wrap .composer-pill'].map(selector => {
      const rect = document.querySelector('.chat-panel-layer.is-active ' + selector).getBoundingClientRect();
      return [rect.left, rect.right];
    })`);
    console.log(stage, { messages, composer });
    assert.ok(messages[1] > messages[0], stage);
    assert.deepEqual(composer, messages, stage);
    return messages[1] - messages[0];
  }

  await win.loadFile(path.join(out, 'index.html'));
  const editor = '.chat-empty-stage [contenteditable=true]';
  await until(`document.querySelector('${editor}')`);
  await js(`document.querySelector('${editor}').focus()`);
  await wc.insertText('hello');
  await until("document.querySelector('.chat-empty-stage .send-button:enabled')");
  await js("document.querySelector('.chat-empty-stage .send-button').click()");
  await until("window.emitFrame && document.querySelector('.chat-composer-wrap')");
  assert.equal(await js('sent.message'), 'hello');
  assert.equal(await js('sent.conversation_id'), undefined);
  const wide = await checkAlignment('before ID');
  const maxWidth = await js("parseFloat(getComputedStyle(document.querySelector('.chat-area-scroll-inner')).maxWidth)");
  assert.equal(wide, maxWidth, 'wide window must reach the message column cap');
  await js("emitFrame({type:'conversation', conversation_id:'first'})");
  await until("document.querySelector('[data-tab-id=first].is-active')");
  assert.equal(await checkAlignment('after ID'), wide);
  await js('emitFrame({done:true})');
  await until("document.querySelector('.chat-composer-wrap .send-button:not(.is-stop)')");
  assert.equal(await checkAlignment('after stream'), wide);

  for (const width of [560, 1280]) {
    await js(`document.getElementById('root').style.width = '${width}px'`);
    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    const actual = await checkAlignment('resized to ' + width);
    assert.ok(width < wide ? actual < width : actual === wide);
  }
}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
