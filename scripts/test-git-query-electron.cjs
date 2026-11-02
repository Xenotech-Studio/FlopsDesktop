// ./node_modules/.bin/electron scripts/test-git-query-electron.cjs --user-data-dir=/tmp/flops-probe-git-<unique>
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const webpack = require('webpack');
const config = require('../config/webpack.config');
const temp = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(temp.startsWith('/tmp/flops-probe-'));
app.setPath('userData', temp);
app.setPath('sessionData', temp);
const delay = ms => new Promise(r => setTimeout(r, ms));
app.whenReady().then(async () => {
  await new Promise((resolve, reject) => webpack({ ...config, mode: 'development', devtool: false,
    entry: path.join(__dirname, 'fixtures/gitQueryRenderer.jsx'), output: { path: temp, filename: 'fixture.js' }, plugins: [],
  }, (err, stats) => err || stats.hasErrors() ? reject(err || Error(stats.toString('errors-only'))) : resolve()));
  fs.writeFileSync(path.join(temp, 'index.html'), '<meta charset="utf-8"><div id="root"></div><script src="fixture.js"></script>');
  const win = new BrowserWindow({ show: false, width: 1200, height: 850, webPreferences: { sandbox: true } });
  const errors = [];
  win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  const js = code => win.webContents.executeJavaScript(code);
  async function until(code) {
    for (let i = 0; i < 100; i++) { if (await js(code)) return; await delay(50); }
    throw Error('Timed out: ' + code);
  }
  await win.loadFile(path.join(temp, 'index.html'));
  await until('document.body.textContent.includes("file.txt") && window.__gitFixture.calls.length === 3');
  assert.equal(await js('window.__gitFixture.calls.every(c=>c.url.endsWith("/git_query"))'), true);
  await js('document.querySelector("button[title=\\"Stage All\\"]").click()');
  await until('window.__gitFixture.state() === "staged" && window.__gitFixture.calls.filter(c=>c.url.endsWith("/git_query")).length === 5');
  await js(`{ const input = document.querySelector('.commit-input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'query smoke');
    input.dispatchEvent(new Event('input', { bubbles: true })); }`);
  await until('!document.querySelector(".commit-form-actions button").disabled');
  const before = await js('window.__gitFixture.calls.filter(c=>c.url.endsWith("/git_query")).length');
  await js('document.querySelector(".commit-form-actions button").click()');
  await until('window.__gitFixture.state() === "clean" && document.querySelector(".commit-input").value === ""');
  await delay(250);
  const after = await js('window.__gitFixture.calls.filter(c=>c.url.endsWith("/git_query")).length');
  assert.equal(after - before, 1, 'one combined refresh after commit; no duplicate local refresh');
  assert.equal(await js('document.querySelector(".local-changes-left").textContent.includes("file.txt")'), false);
  assert.deepEqual(errors, []);
  fs.writeFileSync(path.join(temp, 'git-query-smoke.png'), (await win.webContents.capturePage()).toPNG());
  console.log('PASS real Git UI: cold load/diff, stage state, commit state, one combined refresh, zero query shells');
  win.destroy(); app.quit();
}).catch(error => { console.error(error); app.exit(1); });
