// Real DesktopChatComposerPill + Slate DOM; no user services or production app process.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const out = process.env.FLOPS_COMPOSER_INTERJECTION_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'flops-composer-interjection-'));

if (!process.versions.electron) {
  const config = require('../config/webpack.config');
  require('webpack')({
    ...config,
    mode: 'development',
    devtool: false,
    entry: path.join(__dirname, 'fixtures/composer-interjection-renderer.jsx'),
    output: { path: out, filename: 'bundle.js' },
    plugins: [],
  }, (error, stats) => {
    if (error || stats.hasErrors()) {
      console.error(error || stats.toString('errors-only'));
      process.exitCode = 1;
      return;
    }
    fs.writeFileSync(path.join(out, 'index.html'), '<meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>');
    const env = { ...process.env, FLOPS_COMPOSER_INTERJECTION_OUT: out };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = require('node:child_process').spawn(require('electron'), [__filename], { env, stdio: 'inherit' });
    child.on('exit', code => { process.exitCode = code || 0; });
  });
} else {
  const { app, BrowserWindow } = require('electron');
  app.setPath('userData', path.join(out, 'profile'));
  let win;
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  app.whenReady().then(async () => {
    win = new BrowserWindow({ width: 900, height: 440, show: false });
    const js = code => win.webContents.executeJavaScript(code);
    const until = async code => {
      for (let i = 0; i < 100; i++) {
        if (await js(code)) return;
        await delay(30);
      }
      throw new Error(`Timeout: ${code}`);
    };
    await win.loadFile(path.join(out, 'index.html'));
    await until('!!window.probe?.composer');
    const dispatch = (init, before = '') => js(`(() => {
      const el = document.querySelector('.composer-field--slate [contenteditable="true"]');
      ${before}
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', ...${JSON.stringify(init)} });
      el.dispatchEvent(event);
      return event.defaultPrevented;
    })()`);
    const setText = async text => {
      await js(`probe.composer.setPlainText(${JSON.stringify(text)}); probe.composer.focus()`);
      await until(`probe.snapshot.text === ${JSON.stringify(text)}`);
    };

    await setText('windows');
    assert.equal(await dispatch({ altKey: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [1, 0]);
    assert.equal(await dispatch({ altKey: true, repeat: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [1, 0]);

    await setText('/');
    await until('!!document.querySelector(".slash-skill-menu")');
    assert.equal(await dispatch({ altKey: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [2, 0]);

    await setText('legacy control');
    await dispatch({ ctrlKey: true });
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [2, 1]);

    await setText('plain enter');
    await dispatch({});
    assert.equal(await js('probe.sends'), 2);
    await setText('line one');
    await dispatch({ shiftKey: true });
    await until('probe.snapshot.text.includes("\\n")');
    assert.equal(await js('probe.interjections'), 2);

    await setText('ime');
    await js(`document.querySelector('.composer-field--slate [contenteditable="true"]')
      .dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))`);
    await dispatch({ altKey: true });
    await js(`document.querySelector('.composer-field--slate [contenteditable="true"]')
      .dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '字' }))`);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [2, 2]);

    await js(`probe.setPlatform('darwin')`);
    await delay(50);
    await setText('mac');
    assert.equal(await dispatch({ metaKey: true }), true);
    assert.equal(await js('probe.interjections'), 3);

    await js(`probe.setPlatform('win32')`);
    await delay(50);
    await setText('claimed');
    await dispatch({ altKey: true }, `el.addEventListener('keydown', e => e.preventDefault(), { capture: true, once: true });`);
    assert.equal(await js('probe.interjections'), 3);

    console.log('PASS composer interjection DOM: Windows Alt once/repeat/slash menu, old Ctrl no interject, Enter/Shift+Enter, IME, macOS Command, shortcut conflict');
    win.destroy();
    app.quit();
  }).catch(error => {
    console.error(error);
    win?.destroy();
    app.exit(1);
  });
}
