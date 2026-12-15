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

    // Default mode (enter_queue): Windows Ctrl+Enter & Alt+Enter interject, plain Enter queues
    await setText('windows ctrl');
    assert.equal(await dispatch({ ctrlKey: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [1, 0]);
    assert.equal(await dispatch({ ctrlKey: true, repeat: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [1, 0]);

    await setText('windows alt compat');
    assert.equal(await dispatch({ altKey: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [2, 0]);

    await setText('/');
    await until('!!document.querySelector(".slash-skill-menu")');
    assert.equal(await dispatch({ ctrlKey: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [3, 0]);

    await setText('plain enter');
    await until('!document.querySelector(".slash-skill-menu")');
    await dispatch({});
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [3, 1]);

    await setText('line one');
    await dispatch({ shiftKey: true });
    await until('probe.snapshot.text.includes("\\n")');
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [3, 1]);

    // IME composition must never interject or queue
    await setText('ime');
    await js(`document.querySelector('.composer-field--slate [contenteditable="true"]')
      .dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))`);
    await dispatch({ ctrlKey: true });
    await dispatch({});
    await js(`document.querySelector('.composer-field--slate [contenteditable="true"]')
      .dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '字' }))`);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [3, 1]);

    // macOS default enter_queue: Cmd+Enter interjects, Enter queues
    await js(`probe.setPlatform('darwin')`);
    await delay(50);
    await setText('mac default');
    assert.equal(await dispatch({ metaKey: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [4, 1]);
    assert.equal(await dispatch({}), true);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [4, 2]);

    // macOS enter_interject mode: Enter interjects, Cmd+Enter queues
    await js(`probe.setMode('enter_interject')`);
    await delay(50);
    await setText('mac swapped');
    assert.equal(await dispatch({}), true);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [5, 2]);
    assert.equal(await dispatch({ metaKey: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [5, 3]);

    // Windows enter_interject mode: Enter interjects, Ctrl+Enter queues
    await js(`probe.setPlatform('win32')`);
    await delay(50);
    await setText('win swapped');
    assert.equal(await dispatch({}), true);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [6, 3]);
    assert.equal(await dispatch({ ctrlKey: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [6, 4]);

    // Claimed shortcut via defaultPrevented is respected
    await setText('claimed');
    await dispatch({ ctrlKey: true }, `el.addEventListener('keydown', e => e.preventDefault(), { capture: true, once: true });`);
    assert.deepEqual(await js('[probe.interjections, probe.sends]'), [6, 4]);

    console.log('PASS composer interjection DOM: both shortcut modes, Win Ctrl/Alt, macOS Cmd, Enter/Shift+Enter, IME, slash menu, shortcut conflict');
    win.destroy();
    app.quit();
  }).catch(error => {
    console.error(error);
    win?.destroy();
    app.exit(1);
  });
}
