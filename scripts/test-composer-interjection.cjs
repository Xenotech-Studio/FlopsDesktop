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

    // 1. No saved preference (default = enter_interject):
    //    Windows: Enter interjects, Ctrl+Enter & Alt+Enter queue, held repeat consumed once.
    await setText('win default enter');
    assert.equal(await dispatch({}), true);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [1, 0, 0]);
    assert.equal(await dispatch({ repeat: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [1, 0, 0]);

    await setText('win default ctrl');
    assert.equal(await dispatch({ ctrlKey: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [1, 1, 0]);
    assert.equal(await dispatch({ altKey: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [1, 2, 0]);

    // Slash menu still takes plain Enter; Ctrl+Enter queues without colliding with slash selection
    await setText('/');
    await until('!!document.querySelector(".slash-skill-menu")');
    assert.equal(await dispatch({ ctrlKey: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [1, 3, 0]);

    await setText('line one');
    await until('!document.querySelector(".slash-skill-menu")');
    await dispatch({ shiftKey: true });
    await until('probe.snapshot.text.includes("\\n")');
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [1, 3, 0]);

    // IME composition must never interject, queue, or normal-send
    await setText('ime');
    await js(`document.querySelector('.composer-field--slate [contenteditable="true"]')
      .dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))`);
    await dispatch({});
    await dispatch({ ctrlKey: true });
    await js(`document.querySelector('.composer-field--slate [contenteditable="true"]')
      .dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '字' }))`);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [1, 3, 0]);

    // 2. macOS no saved preference (default = enter_interject): Enter interjects, Cmd+Enter queues
    await js(`probe.setPlatform('darwin')`);
    await delay(50);
    await setText('mac default');
    assert.equal(await dispatch({}), true);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [2, 3, 0]);
    assert.equal(await dispatch({ metaKey: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [2, 4, 0]);

    // 3. Explicit enter_queue preference is honored on macOS & Windows
    await js(`probe.setMode('enter_queue')`);
    await delay(50);
    await setText('mac explicit queue');
    assert.equal(await dispatch({}), true);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [2, 5, 0]);
    assert.equal(await dispatch({ metaKey: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [3, 5, 0]);

    await js(`probe.setPlatform('win32')`);
    await delay(50);
    await setText('win explicit queue');
    assert.equal(await dispatch({}), true);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [3, 6, 0]);
    assert.equal(await dispatch({ ctrlKey: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [4, 6, 0]);

    // 4. Explicit enter_interject preference
    await js(`probe.setMode('enter_interject')`);
    await delay(50);
    await setText('win explicit interject');
    assert.equal(await dispatch({}), true);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [5, 6, 0]);
    assert.equal(await dispatch({ ctrlKey: true }), true);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [5, 7, 0]);

    // 5. Claimed shortcut via defaultPrevented is respected
    await setText('claimed');
    await dispatch({}, `el.addEventListener('keydown', e => e.preventDefault(), { capture: true, once: true });`);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [5, 7, 0]);

    // 6. Idle / non-generating (loading=false): plain Enter sends normally under BOTH modes
    await js(`probe.setLoading(false)`);
    await delay(50);
    await setText('idle normal enter');
    assert.equal(await dispatch({}), true);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [5, 7, 1]);
    await js(`probe.setMode('enter_queue')`);
    await delay(50);
    await setText('idle normal enter queue mode');
    assert.equal(await dispatch({}), true);
    assert.deepEqual(await js('[probe.interjections, probe.queues, probe.normalSends]'), [5, 7, 2]);

    console.log('PASS composer interjection DOM: unset default, both explicit modes, Mac/Win, IME, Shift+Enter, slash menu, conflict, idle normal send');
    win.destroy();
    app.quit();
  }).catch(error => {
    console.error(error);
    win?.destroy();
    app.exit(1);
  });
}
