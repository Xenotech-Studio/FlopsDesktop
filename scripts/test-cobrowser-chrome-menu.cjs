'use strict';
// Silent headless Electron probe measuring CoBrowser chrome dropdown menu
// rendering, console errors, white-screen check, and cold/warm open latency.
// Run: ./node_modules/.bin/electron scripts/test-cobrowser-chrome-menu.cjs --user-data-dir=/tmp/flops-probe-<id>
const { app, BrowserWindow, ipcMain, webContents } = require('electron');
const path = require('node:path');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

const ROOT = path.resolve(__dirname, '..');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile && profile.startsWith('/tmp/flops-probe-'), 'isolated /tmp/flops-probe-* profile required');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
// Use built dist/ so this probe runs standalone without touching any dev server.
Object.defineProperty(app, 'isPackaged', { value: true });

const browser = require('../main/browserView');
const ctx = { origin: 'user', conversationId: 'chrome-menu-probe' };
const cmd = (command, args = {}) => browser.execCommand(command, args, ctx);
const wait = ms => new Promise(r => setTimeout(r, ms));

const consoleErrors = [];
let chromeCreatedAt = 0;
let chromeDidFinishLoadAt = 0;
let chromeWc = null;

ipcMain.on('localSettings:hydrate', event => { event.returnValue = {}; });
ipcMain.on('native-scroll:available', event => { event.returnValue = false; });
ipcMain.on('scroll-perf:available', event => { event.returnValue = false; });
ipcMain.handle('app:getVersion', () => 'chrome-menu-probe');
ipcMain.handle('core:settings:getCobrowserZoom', () => ({ zoom: 1 }));
ipcMain.handle('core:settings:getCobrowserWebApiGrants', () => ({ grants: [] }));
ipcMain.handle('core:settings:getCobrowserTrustedInsecureOrigins', () => ({ origins: [], applied: [] }));
ipcMain.handle('core:settings:getCobrowserDevtoolsEnhanced', () => ({ enabled: false, applied: false }));

app.on('window-all-closed', () => {});
setTimeout(() => { console.error('FAIL timeout'); app.exit(2); }, 60000).unref();

async function until(fn, timeoutMs = 15000, label = 'timeout') {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await wait(10);
  }
  throw new Error(label);
}

app.whenReady().then(async () => {
  app.on('web-contents-created', (_e, contents) => {
    contents.on('did-start-navigation', (_ev, url) => {
      if (String(url).includes('cobrowser-chrome') && !chromeCreatedAt) {
        chromeCreatedAt = performance.now();
        chromeWc = contents;
      }
    });
    contents.on('did-finish-load', () => {
      if (contents.getURL().includes('cobrowser-chrome')) {
        chromeDidFinishLoadAt = performance.now();
        chromeWc = contents;
      }
    });
    contents.on('console-message', (ev, legacyLevel, legacyMsg) => {
      const level = typeof ev === 'object' && ev !== null && typeof ev.level === 'number' ? ev.level : Number(legacyLevel || 0);
      const message = typeof ev === 'object' && ev !== null && typeof ev.message === 'string' ? ev.message : String(legacyMsg || '');
      if (level >= 3 && (contents === chromeWc || contents.getURL().includes('cobrowser-chrome'))) {
        consoleErrors.push(message);
      }
    });
  });

  let shell = null;
  browser.configure({ getMainWindow: () => shell, app, appRoot: ROOT });
  browser.registerIpcHandlers(ipcMain);

  shell = new BrowserWindow({
    show: false,
    width: 1100,
    height: 700,
    webPreferences: {
      preload: path.join(ROOT, 'bridge/preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  await shell.loadURL('about:blank');

  const bounds = { x: 20, y: 80, width: 720, height: 560 };
  const prewarm = process.argv.includes('--prewarm');
  if (prewarm) {
    const tPrewarm0 = performance.now();
    await cmd('view.setPanePresence', { visible: true, bounds });
    await until(() => chromeWc && chromeDidFinishLoadAt > 0, 15000, 'prewarm-load');
    await until(async () => {
      try {
        return await chromeWc.executeJavaScript('Boolean(document.getElementById("root"))');
      } catch { return false; }
    }, 5000, 'prewarm-root');
    await wait(120);
    console.log(JSON.stringify({ stage: 'prewarm', ms: Math.round(performance.now() - tPrewarm0) }));
  }

  // 1. Open menu (cold if not prewarmed, prewarmed if --prewarm)
  const t0 = performance.now();
  const res = await cmd('chrome.toggle', { mode: 'menu', bounds, page: { url: 'https://example.test/page', title: 'Example' } });
  const tToggleRet = performance.now() - t0;

  // Wait up to 4s to see either rendered menu or white screen / console error
  let menuRendered = false;
  let tFirstMenuPaint = null;
  const pollStart = performance.now();
  while (performance.now() - pollStart < 4000) {
    if (!chromeWc) {
      chromeWc = webContents.getAllWebContents().find(w => w.getURL().includes('cobrowser-chrome')) || null;
    }
    if (chromeWc && !chromeWc.isLoading()) {
      try {
        const info = await chromeWc.executeJavaScript(`(() => {
          const menu = document.querySelector('.cbchrome-menu');
          const items = menu ? Array.from(menu.querySelectorAll('button')).map(b => b.textContent.trim()) : [];
          const rootHtmlLen = (document.getElementById('root')?.innerHTML || '').length;
          const bodyBg = getComputedStyle(document.body).backgroundColor;
          return { hasMenu: !!menu, items, rootHtmlLen, bodyBg };
        })()`);
        if (info.hasMenu) {
          menuRendered = true;
          tFirstMenuPaint = performance.now() - t0;
          break;
        }
        if (consoleErrors.length > 0 && info.rootHtmlLen === 0) {
          break;
        }
      } catch {}
    }
    await wait(15);
  }

  const stateAfterMenu = chromeWc ? await chromeWc.executeJavaScript(`(() => {
    const menu = document.querySelector('.cbchrome-menu--more');
    const menuRect = menu ? menu.getBoundingClientRect() : null;
    const menuCs = menu ? getComputedStyle(menu) : null;
    const zoomLbl = document.querySelector('.cbchrome-menu--more .cbchrome-lbl');
    const zoomIcon = zoomLbl?.querySelector('svg.cbchrome-icon');
    const zoomText = zoomLbl?.querySelector('.cbchrome-lbl-text');
    const zoomIconRect = zoomIcon?.getBoundingClientRect() || null;
    const zoomTextRect = zoomText?.getBoundingClientRect() || null;
    const items = Array.from(document.querySelectorAll('.cbchrome-menu--more .cbchrome-item')).map(b => {
      const icon = b.querySelector('svg.cbchrome-icon');
      const label = b.querySelector('.cbchrome-item-label');
      const cs = getComputedStyle(b);
      const ir = icon?.getBoundingClientRect() || null;
      const lr = label?.getBoundingClientRect() || null;
      const br = b.getBoundingClientRect();
      return {
        text: b.textContent.trim(),
        disabled: b.disabled,
        fontSize: cs.fontSize,
        padding: cs.padding,
        rowH: Math.round(br.height * 10) / 10,
        hasSvg: !!icon && icon.querySelectorAll('path,circle,rect,line,polyline,polygon').length > 0,
        iconW: ir ? Math.round(ir.width * 10) / 10 : 0,
        iconH: ir ? Math.round(ir.height * 10) / 10 : 0,
        iconLeft: ir ? Math.round(ir.left * 10) / 10 : null,
        labelLeft: lr ? Math.round(lr.left * 10) / 10 : null,
        truncated: label ? label.scrollWidth > label.clientWidth + 1 : false,
      };
    });
    return {
      url: location.href,
      hasMenu: !!menu,
      menuW: menuRect ? Math.round(menuRect.width * 10) / 10 : 0,
      menuH: menuRect ? Math.round(menuRect.height * 10) / 10 : 0,
      menuPadding: menuCs?.padding || '',
      menuRadius: menuCs?.borderRadius || '',
      separatorCount: menu ? menu.querySelectorAll('.cbchrome-sep').length : 0,
      sectionGroups: menu ? (() => {
        const groups = [];
        let cur = [];
        for (const child of Array.from(menu.children)) {
          if (child.classList.contains('cbchrome-row')) continue;
          if (child.classList.contains('cbchrome-sep')) {
            if (cur.length) groups.push(cur);
            cur = [];
          } else if (child.classList.contains('cbchrome-item')) {
            cur.push(child.textContent.trim());
          }
        }
        if (cur.length) groups.push(cur);
        return groups;
      })() : [],
      overflowsViewport: menuRect ? (menuRect.bottom > window.innerHeight - 20 || menuRect.left < 20) : false,
      zoomRow: {
        hasSvg: !!zoomIcon && zoomIcon.querySelectorAll('path,circle,rect,line,polyline,polygon').length > 0,
        iconW: zoomIconRect ? Math.round(zoomIconRect.width * 10) / 10 : 0,
        iconH: zoomIconRect ? Math.round(zoomIconRect.height * 10) / 10 : 0,
        iconLeft: zoomIconRect ? Math.round(zoomIconRect.left * 10) / 10 : null,
        labelLeft: zoomTextRect ? Math.round(zoomTextRect.left * 10) / 10 : null,
        truncated: zoomText ? zoomText.scrollWidth > zoomText.clientWidth + 1 : false,
      },
      itemCount: items.length,
      items,
      rootHtmlLen: (document.getElementById('root')?.innerHTML || '').length,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      htmlBg: getComputedStyle(document.documentElement).backgroundColor,
      styleSheets: document.styleSheets.length,
    };
  })()`) : null;

  if (menuRendered && process.argv.includes('--strict')) {
    assert.ok(stateAfterMenu.url.includes('cobrowser-chrome.html'), `expected standalone cobrowser-chrome.html, got ${stateAfterMenu.url}`);
    assert.equal(stateAfterMenu.itemCount, 10, 'expected DevTools toggle plus 9 management menu items');
    assert.equal(stateAfterMenu.separatorCount, 4, 'expected separators below zoom, DevTools, and management sections');
    assert.deepEqual(stateAfterMenu.sectionGroups, [
      ['打开开发者工具'],
      ['当前网站数据', '新建无痕标签…'],
      ['密码管理', '端口转发…', '收藏夹'],
      ['设置', '浏览数据管理', '浏览历史', '网站权限'],
    ], 'menu sections and order must match user spec');
    assert.equal(stateAfterMenu.menuPadding, '4px', 'menu padding must match top conversation tab context menu (4px)');
    assert.equal(stateAfterMenu.menuRadius, '8px', 'menu border-radius must match top conversation tab context menu (8px)');
    assert.equal(stateAfterMenu.overflowsViewport, false, 'menu must fit comfortably inside view shadow bounds');
    assert.equal(stateAfterMenu.zoomRow.hasSvg, true, '显示比例 must render an SVG icon');
    assert.ok(stateAfterMenu.zoomRow.iconW === 14 && stateAfterMenu.zoomRow.iconH === 14, '显示比例 icon must be 14x14');
    assert.equal(stateAfterMenu.zoomRow.truncated, false, '显示比例 label must not truncate');
    assert.ok(stateAfterMenu.menuW <= 240.5, `menu width ${stateAfterMenu.menuW} must fit CHROME_MENU_W=240`);
    assert.ok(stateAfterMenu.menuH <= 414.5, `menu height ${stateAfterMenu.menuH} must fit CHROME_MENU_BASE_H=414`);
    const dockLabels = await chromeWc.executeJavaScript(`Array.from(document.querySelectorAll('.cbchrome-dock-btn')).map(b => ({ text: b.textContent.trim(), pressed: b.getAttribute('aria-pressed'), title: b.title }))`);
    assert.deepEqual(dockLabels.map(x => x.text), ['左', '右', '下', '窗'], 'ordinary mode exposes all four DevTools placements');
    assert.equal(dockLabels.some(x => x.pressed === 'true'), false, 'closed DevTools has no selected placement');
    const baseIconLeft = stateAfterMenu.zoomRow.iconLeft;
    const baseLabelLeft = stateAfterMenu.zoomRow.labelLeft;
    for (const it of stateAfterMenu.items) {
      assert.equal(it.fontSize, '13px', `${it.text} fontSize must be 13px`);
      assert.equal(it.padding, '6px 8px', `${it.text} padding must be 6px 8px`);
      assert.equal(it.hasSvg, true, `${it.text} must render an SVG icon`);
      assert.ok(it.iconW === 14 && it.iconH === 14, `${it.text} icon must be 14x14`);
      assert.equal(it.truncated, false, `${it.text} label must not truncate`);
      assert.ok(Math.abs(it.iconLeft - baseIconLeft) <= 0.5, `${it.text} iconLeft ${it.iconLeft} must align with zoom iconLeft ${baseIconLeft}`);
      assert.ok(Math.abs(it.labelLeft - baseLabelLeft) <= 0.5, `${it.text} labelLeft ${it.labelLeft} must align with zoom labelLeft ${baseLabelLeft}`);
    }
  }

  // Measure warm toggles if menu rendered cleanly
  const warmTimes = {};
  if (menuRendered && process.argv.includes('--strict')) {
    const dismiss = async () => {
      await chromeWc.executeJavaScript('window.cobrowserChrome.dismiss()');
      await wait(30);
    };
    await dismiss();

    for (const testCase of [
      { name: 'menu-warm', mode: 'menu', sel: '.cbchrome-menu .cbchrome-item', extra: { page: { url: 'https://example.test/page', title: 'Example' } } },
      { name: 'menu-internal-disables-site-data', mode: 'menu', sel: '.cbchrome-menu .cbchrome-item', extra: { page: { url: 'flops://settings/history', title: '浏览历史' } } },
      { name: 'proxy-warm', mode: 'proxy', sel: '.cbchrome-menu .cbchrome-proxy', extra: { anchorX: 500 } },
      { name: 'bookmark-warm', mode: 'bookmark', sel: '.cbchrome-bookmark', extra: { anchorX: 460, page: { url: 'https://example.test/page', title: 'Example' } } },
      { name: 'bookmarks-warm', mode: 'bookmarks', sel: '.cbchrome-list', extra: { anchorX: 540 } },
    ]) {
      const s = performance.now();
      await cmd('chrome.toggle', { mode: testCase.mode, bounds, ...testCase.extra });
      await until(async () => {
        return await chromeWc.executeJavaScript(`(() => {
          const el = document.querySelector(${JSON.stringify(testCase.sel)});
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        })()`);
      }, 3000, `warm-${testCase.name}`);
      warmTimes[testCase.name] = Math.round((performance.now() - s) * 10) / 10;
      if (testCase.name === 'menu-internal-disables-site-data') {
        const siteDisabled = await chromeWc.executeJavaScript(`(() => {
          const btn = Array.from(document.querySelectorAll('.cbchrome-item')).find(b => b.textContent.includes('当前网站数据'));
          return !!btn?.disabled;
        })()`);
        assert.equal(siteDisabled, true, '当前网站数据 must be disabled on internal page');
      }
      await dismiss();
    }

    // Test clicking items from menu triggers cobrowserManagement:open with settings subroutes vs passwords
    const waitMenuGone = () => until(() => chromeWc.executeJavaScript('!document.querySelector(".cbchrome-menu--more")'), 3000, 'menu-dismiss');
    await shell.webContents.executeJavaScript(`window.__opened = []; window.cobrowserManagement.onOpenTab(p => window.__opened.push(p)); true;`);
    await cmd('chrome.toggle', { mode: 'menu', bounds, page: { url: 'https://example.test/page', title: 'Example' } });
    await until(() => chromeWc.executeJavaScript('Boolean(document.querySelector(".cbchrome-menu--more"))'), 3000, 'menu-reopen');
    await chromeWc.executeJavaScript(`Array.from(document.querySelectorAll('.cbchrome-item')).find(b => b.textContent.trim() === '浏览历史').click()`);
    const gotHistory = await until(() => shell.webContents.executeJavaScript('window.__opened.length >= 1 ? window.__opened[0] : null'), 3000, 'open-history-event');
    assert.equal(gotHistory.kind, 'settings');
    assert.equal(gotHistory.subpage, 'history');
    assert.equal(gotHistory.conversationId, 'chrome-menu-probe');
    await waitMenuGone();

    // Clicking 「设置」 now opens in-tab settings root (not modal)
    await cmd('chrome.toggle', { mode: 'menu', bounds, page: { url: 'https://example.test/page', title: 'Example' } });
    await until(() => chromeWc.executeJavaScript('Boolean(document.querySelector(".cbchrome-menu--more"))'), 3000, 'menu-for-settings');
    await chromeWc.executeJavaScript(`Array.from(document.querySelectorAll('.cbchrome-item')).find(b => b.textContent.trim() === '设置').click()`);
    const gotSettings = await until(() => shell.webContents.executeJavaScript('window.__opened.length >= 2 ? window.__opened[1] : null'), 3000, 'open-settings-event');
    assert.equal(gotSettings.kind, 'settings');
    assert.equal(gotSettings.subpage, '');
    await waitMenuGone();

    // Clicking 「密码管理」 stays independent from settings
    await cmd('chrome.toggle', { mode: 'menu', bounds, page: { url: 'https://example.test/page', title: 'Example' } });
    await until(() => chromeWc.executeJavaScript('Boolean(document.querySelector(".cbchrome-menu--more"))'), 3000, 'menu-for-passwords');
    await chromeWc.executeJavaScript(`Array.from(document.querySelectorAll('.cbchrome-item')).find(b => b.textContent.trim() === '密码管理').click()`);
    const gotPasswords = await until(() => shell.webContents.executeJavaScript('window.__opened.length >= 3 ? window.__opened[2] : null'), 3000, 'open-passwords-event');
    assert.equal(gotPasswords.kind, 'passwords');
    await waitMenuGone();

    // Clicking 「当前网站数据」 opens settings/data scoped to active origin
    await cmd('chrome.toggle', { mode: 'menu', bounds, page: { url: 'https://example.test/page', title: 'Example' } });
    await until(() => chromeWc.executeJavaScript('Boolean(document.querySelector(".cbchrome-menu--more"))'), 3000, 'menu-for-site-data');
    await chromeWc.executeJavaScript(`Array.from(document.querySelectorAll('.cbchrome-item')).find(b => b.textContent.trim() === '当前网站数据').click()`);
    const gotSiteData = await until(() => shell.webContents.executeJavaScript('window.__opened.length >= 4 ? window.__opened[3] : null'), 3000, 'open-site-data-event');
    assert.equal(gotSiteData.kind, 'settings');
    assert.equal(gotSiteData.subpage, 'data');
    assert.equal(gotSiteData.origin, 'https://example.test');
    await waitMenuGone();

    // Clicking 「收藏夹」 switches chromeView into bookmarks list cleanly AND stays anchored near trigger
    const chromeChildView = shell.contentView.children.find(v => v.webContents === chromeWc);
    assert.ok(chromeChildView, 'chromeView child must be attached');
    const pad = 28;
    const offsetBounds = { x: 480, y: 80, width: 760, height: 560 };

    // Case A: ⋮ menu opened without anchorX (null fallback) -> clicking 「收藏夹」 must stay right-aligned with ⋮ menu, NOT jump to left edge 480
    await cmd('chrome.toggle', { mode: 'menu', bounds: offsetBounds, page: { url: 'https://example.test/page', title: 'Example' } });
    await until(() => chromeWc.executeJavaScript('Boolean(document.querySelector(".cbchrome-menu--more"))'), 3000, 'menu-for-bookmarks-null-anchor');
    const menuViewBoxA = chromeChildView.getBounds();
    const menuRightA = menuViewBoxA.x + menuViewBoxA.width - pad;
    await chromeWc.executeJavaScript(`Array.from(document.querySelectorAll('.cbchrome-item')).find(b => b.textContent.trim() === '收藏夹').click()`);
    await until(() => chromeWc.executeJavaScript('Boolean(document.querySelector(".cbchrome-list"))'), 3000, 'bookmarks-panel-null-anchor');
    const bmBoxA = chromeChildView.getBounds();
    assert.equal(bmBoxA.x + bmBoxA.width - pad, menuRightA, 'bookmarks opened from ⋮ (null anchor) must align right edge with ⋮ menu');
    assert.equal(bmBoxA.x + pad, offsetBounds.x + offsetBounds.width - 420 - 8, 'bookmarks opened from ⋮ must NOT jump to viewport left edge');
    await dismiss();

    // Case B: ⋮ menu opened with moreBtnRef anchorX -> clicking 「收藏夹」 aligns right edge to ⋮ button
    await cmd('chrome.toggle', { mode: 'menu', anchorX: 748, bounds: offsetBounds, page: { url: 'https://example.test/page', title: 'Example' } });
    await until(() => chromeWc.executeJavaScript('Boolean(document.querySelector(".cbchrome-menu--more"))'), 3000, 'menu-for-bookmarks-anchored');
    await chromeWc.executeJavaScript(`Array.from(document.querySelectorAll('.cbchrome-item')).find(b => b.textContent.trim() === '收藏夹').click()`);
    await until(() => chromeWc.executeJavaScript('Boolean(document.querySelector(".cbchrome-list"))'), 3000, 'bookmarks-panel-anchored');
    const bmBoxB = chromeChildView.getBounds();
    assert.equal(bmBoxB.x + bmBoxB.width - pad, offsetBounds.x + 748, 'bookmarks opened from anchored ⋮ must align right edge to ⋮ trigger');
    assert.equal(bmBoxB.x + pad, offsetBounds.x + 748 - 420);
    await dismiss();

    // Case C: Original toolbar 「收藏夹」 button (non-regression check)
    await cmd('chrome.toggle', { mode: 'bookmarks', anchorX: 680, bounds: offsetBounds });
    await until(() => chromeWc.executeJavaScript('Boolean(document.querySelector(".cbchrome-list"))'), 3000, 'bookmarks-toolbar');
    const bmBoxC = chromeChildView.getBounds();
    assert.equal(bmBoxC.x + bmBoxC.width - pad, offsetBounds.x + 680, 'toolbar bookmarks must align right edge to toolbar button');
    assert.equal(bmBoxC.x + pad, offsetBounds.x + 680 - 420);
    await dismiss();

    // Case D: Toolbar 「收藏夹」 with null anchorX fallback must not jump to left edge
    await cmd('chrome.toggle', { mode: 'bookmarks', anchorX: null, bounds: offsetBounds });
    await until(() => chromeWc.executeJavaScript('Boolean(document.querySelector(".cbchrome-list"))'), 3000, 'bookmarks-toolbar-null');
    const bmBoxD = chromeChildView.getBounds();
    assert.equal(bmBoxD.x + bmBoxD.width - pad, offsetBounds.x + offsetBounds.width - 8, 'toolbar bookmarks with null anchor must fall back to right edge');
    await dismiss();

    // Case E: Narrow viewport (< 420px) clamps cleanly inside viewport bounds
    const narrowBounds = { x: 480, y: 80, width: 340, height: 560 };
    await cmd('chrome.toggle', { mode: 'menu', bounds: narrowBounds, page: { url: 'https://example.test/page', title: 'Example' } });
    await until(() => chromeWc.executeJavaScript('Boolean(document.querySelector(".cbchrome-menu--more"))'), 3000, 'menu-narrow');
    await chromeWc.executeJavaScript(`Array.from(document.querySelectorAll('.cbchrome-item')).find(b => b.textContent.trim() === '收藏夹').click()`);
    await until(() => chromeWc.executeJavaScript('Boolean(document.querySelector(".cbchrome-list"))'), 3000, 'bookmarks-narrow');
    const bmBoxE = chromeChildView.getBounds();
    assert.equal(bmBoxE.x + pad, narrowBounds.x, 'narrow viewport clamps left edge to viewport.x');
    assert.equal(bmBoxE.x + bmBoxE.width - pad, narrowBounds.x + narrowBounds.width, 'narrow viewport fits exact viewport width');
    await dismiss();

    assert.equal(consoleErrors.length, 0, `unexpected chromeView console errors: ${consoleErrors.join(' | ')}`);
  }

  console.log(JSON.stringify({
    mode: process.argv.includes('--strict') ? 'strict' : 'baseline',
    prewarm,
    toggleResult: res,
    toggleReturnMs: Math.round(tToggleRet * 10) / 10,
    didFinishLoadMs: chromeDidFinishLoadAt ? Math.round((chromeDidFinishLoadAt - t0) * 10) / 10 : null,
    firstMenuPaintMs: tFirstMenuPaint != null ? Math.round(tFirstMenuPaint * 10) / 10 : null,
    menuRendered,
    stateAfterMenu,
    warmTimes,
    consoleErrors,
  }, null, 2));

  browser.destroyAll();
  shell.destroy();
  app.exit(process.argv.includes('--strict') && (!menuRendered || consoleErrors.length > 0) ? 1 : 0);
}).catch(err => {
  console.error(err);
  app.exit(1);
});
