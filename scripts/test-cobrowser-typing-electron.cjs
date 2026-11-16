// Standalone Chromium regression: no Flops shell, core, network, or persistent browser session.
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { app, BrowserWindow } = require('electron');
const { safeType } = require('../main/cobrowserTyping');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile.startsWith(path.join(os.tmpdir(), 'flops-probe-')));
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.on('window-all-closed', () => {});
let win;
app.whenReady().then(async () => {
  win = new BrowserWindow({ show: false, webPreferences: { partition: 'typing-regression' } });
  const wc = win.webContents;
  await wc.loadURL('data:text/html,<title>isolated typing regression</title>');
  wc.debugger.attach('1.3');
  const js = code => wc.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
  const fixture = html => js(`document.body.innerHTML=${JSON.stringify(html)}; true`);
  const value = () => js('document.body.firstElementChild.value ?? document.body.firstElementChild.textContent');
  const type = args => safeType({
    selector: 'document.body.firstElementChild', js, ready: async () => true,
    insert: text => wc.debugger.sendCommand('Input.insertText', { text }), ...args,
  });
  let checks = 0;
  async function check(name, fn) { await fn(); console.log('PASS', name); checks++; }
  await check('empty and missing text preserve existing Chromium input', async () => {
    await fixture('<input value="existing">');
    for (const args of [{}, { text: '' }, { text: null }]) assert.equal((await type(args)).ok, false);
    assert.equal(await value(), 'existing');
  });
  await check('CDP replacement has no intermediate delete/input event', async () => {
    await fixture('<input value="existing">');
    await js('globalThis.seen=[]; document.querySelector("input").oninput=e=>seen.push(e.target.value); true');
    assert.equal((await type({ text: 'new' })).ok, true);
    assert.equal(await value(), 'new');
    assert.deepEqual(await js('seen'), ['new']);
  });
  await check('explicit clear', async () => {
    assert.equal((await type({ action: 'clear' })).ok, true);
    assert.equal(await value(), '');
  });
  await check('placeholder is never an actual value', async () => {
    await fixture('<input placeholder="choose">');
    assert.equal((await type({ text: '' })).ok, false);
    assert.equal(await value(), '');
    assert.equal((await type({ text: 'actual' })).ok, true);
    assert.equal(await js('document.querySelector("input").placeholder'), 'choose');
  });
  await check('editable combobox filters only; readonly/select targets rejected', async () => {
    await fixture('<input role="combobox" value="chosen">');
    assert.equal((await type({ text: '' })).ok, false);
    assert.equal(await value(), 'chosen');
    const result = await type({ text: 'filter' });
    assert.equal(result.ok, true); assert.equal(result.selection_completed, false);
    for (const html of ['<input readonly value="chosen">', '<select><option>chosen</option></select>']) {
      await fixture(html);
      assert.equal((await type({ text: 'filter' })).ok, false);
      assert.equal((await type({ action: 'clear' })).ok, false);
      assert.equal(await value(), 'chosen');
    }
  });
  await check('contenteditable and textarea replace through Chromium', async () => {
    for (const html of ['<div contenteditable="true">existing</div>', '<textarea>existing</textarea>']) {
      await fixture(html);
      assert.equal((await type({ text: 'new' })).ok, true);
      assert.equal(await value(), 'new');
      assert.equal((await type({ action: 'clear' })).ok, true);
      assert.equal(await value(), '');
    }
  });
  await check('email replacement verifies Chromium selection without selectionStart', async () => {
    await fixture('<input type="email" value="old@example.test">');
    const result = await type({ text: 'new@example.test' });
    assert.equal(result.ok, true);
    assert.equal(await value(), 'new@example.test');
  });
  await check('CDP session failure after selection preserves old value', async () => {
    await fixture('<input value="existing">');
    const result = await type({ text: 'new', insert: async () => {
      wc.debugger.detach();
      return wc.debugger.sendCommand('Input.insertText', { text: 'new' });
    } });
    assert.equal(result.error, 'input_dispatch_failed');
    assert.equal(await value(), 'existing');
    wc.debugger.attach('1.3');
  });
  await check('late successful CDP command reports unknown rather than retry', async () => {
    await fixture('<input value="existing">');
    const result = await type({ text: 'new', insert: async text => {
      await wc.debugger.sendCommand('Input.insertText', { text });
      return { __timeout: true };
    } });
    assert.equal(result.error, 'input_outcome_unknown');
    assert.equal(await value(), 'new');
  });
  console.log(`${checks} Chromium typing checks passed`);
  win.destroy(); app.exit(0);
}).catch(error => { console.error(error); if (win) win.destroy(); app.exit(1); });
