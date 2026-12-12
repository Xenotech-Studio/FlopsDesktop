// Narrow webpage capability. The main process independently validates senderFrame and JSON.
const { contextBridge, ipcRenderer, webFrame } = require('electron');
// Decide in the main process using the actual sender frame, before site scripts.
const isCobrowser = process.argv.includes('--flops-cobrowser');
if (isCobrowser) {
  window.addEventListener('wheel', (event) => {
    if (!event.isTrusted || !event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    if (event.deltaY) ipcRenderer.send('browser:zoom-shortcut', event.deltaY < 0 ? 'in' : 'out');
  }, { capture: true, passive: false });
}
// Top-frame capabilities; subframes retain Blink APIs and use isolated key capture.
const policy = isCobrowser && process.isMainFrame ? ipcRenderer.sendSync('browser:popupScripts') : null;
// Sync page zoom before <head>/first-paint so Electron's isolated zoom mode never flashes 100% on reload/navigation.
if (typeof policy?.zoomFactor === 'number' && Number.isFinite(policy.zoomFactor) && policy.zoomFactor > 0
    && typeof webFrame.setZoomFactor === 'function') {
  webFrame.setZoomFactor(policy.zoomFactor);
}
if (policy?.isolated) void webFrame.executeJavaScriptInIsolatedWorld(1001, [{ code: policy.isolated }]).catch(() => {});
if (policy?.source) void webFrame.executeJavaScript(policy.source).catch(() => {});
// BEGIN PAGE NAVIGATION
if (isCobrowser) {
  // Mirror of src/utils/navModifiers.js. Keep modifier/digit rules in sync.
  const mac = process.platform === 'darwin';
  let held = false;
  let commandBackquoteHeld = false;
  let plainEscArmed = false;
  let pendingEscDown = null;
  let plainEscTimer = null;
  const clearPlainEsc = () => {
    if (plainEscTimer != null) { clearTimeout(plainEscTimer); plainEscTimer = null; }
    plainEscArmed = false;
    pendingEscDown = null;
  };
  const clear = () => {
    if (held) ipcRenderer.send('browser:navigation-key', { type: 'keyup', key: 'Meta' });
    held = false;
    commandBackquoteHeld = false;
    clearPlainEsc();
  };
  const hasPageOverlay = () => {
    if (document.fullscreenElement || document.webkitFullscreenElement) return true;
    try {
      const els = document.querySelectorAll('dialog[open], [aria-modal="true"]:not([aria-hidden="true"]), [popover]:popover-open');
      for (const el of els) if (el.getClientRects?.().length) return true;
    } catch {}
    return false;
  };
  const editable = e => document.designMode === 'on' || e.composedPath().some(node =>
    node?.isContentEditable || /^(INPUT|TEXTAREA|SELECT|IFRAME|WEBVIEW)$/.test(node?.tagName || ''));
  const flushPendingEsc = (withKeyUp) => {
    const down = pendingEscDown;
    if (plainEscTimer != null) { clearTimeout(plainEscTimer); plainEscTimer = null; }
    pendingEscDown = null;
    if (!down || down.defaultPrevented || hasPageOverlay()) return;
    const payload = {
      type: 'keydown', key: 'Escape', code: 'Escape', repeat: false,
      metaKey: false, altKey: false, ctrlKey: false, shiftKey: false,
    };
    ipcRenderer.send('browser:navigation-key', payload);
    if (withKeyUp) {
      ipcRenderer.send('browser:navigation-key', { ...payload, type: 'keyup' });
    } else {
      plainEscArmed = true;
    }
  };
  for (const type of ['keydown', 'keyup']) window.addEventListener(type, e => {
    if (!e.isTrusted) return; // Sites cannot synthesize host navigation.
    if (e.isComposing || e.keyCode === 229) { clear(); return; }
    if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === 'Escape' || e.code === 'Escape')) {
      if (type === 'keydown') {
        clearPlainEsc();
        if (!e.repeat && !editable(e) && !hasPageOverlay()) {
          pendingEscDown = e;
          // Flush on macrotask (after all site listeners including window bubble finish);
          // if keyup arrives first (fast tap or throttled timer), keyup flushes directly
          // while still seeing the final down.defaultPrevented from keydown dispatch.
          plainEscTimer = setTimeout(() => flushPendingEsc(false), 0);
        }
        return;
      }
      if (pendingEscDown) {
        flushPendingEsc(true);
        return;
      }
      if (plainEscArmed) {
        plainEscArmed = false;
        ipcRenderer.send('browser:navigation-key', {
          type: 'keyup', key: 'Escape', code: 'Escape', repeat: false,
          metaKey: false, altKey: false, ctrlKey: false, shiftKey: false,
        });
        return;
      }
    }
    const chatScroll = mac && e.altKey && !e.metaKey && !e.ctrlKey &&
      ['ArrowUp', 'ArrowDown'].includes(e.key);
    const scrollRelease = held && type === 'keyup' && ['Alt', 'ArrowUp', 'ArrowDown'].includes(e.key);
    const mod = mac ? e.metaKey && !e.altKey && !e.ctrlKey : e.altKey && !e.metaKey && !e.ctrlKey;
    const digit = /^(?:Digit|Numpad)[1-9]$/.test(e.code) || /^[1-9]$/.test(e.key);
    const digitModifier = mac && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;
    const modeStepCode = e.code === 'Comma' || e.code === 'Period';
    const macModeNav = mac && modeStepCode && (digitModifier || (mod && e.shiftKey));
    const optionTabNav = digitModifier && (digit || ['ArrowLeft', 'ArrowRight'].includes(e.key));
    const commandShiftFold = mac && type === 'keydown' && !e.repeat &&
      e.metaKey && e.shiftKey && !e.altKey && !e.ctrlKey && e.key !== 'Dead' &&
      (e.code === 'Equal' || e.code === 'Minus');
    const modifier = ['Meta', 'Alt', 'Control', 'Shift'].includes(e.key);
    // Physical key left of Digit1. Shift only changes ` to ~ and must not change the gesture.
    const commandBackquote = mac && e.metaKey && !e.altKey && !e.ctrlKey && e.code === 'Backquote';
    const commandDocs = mac && e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey && e.code === 'KeyD';
    const commandEscape = mac && e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey && (e.code === 'Escape' || e.key === 'Escape');
    if (type === 'keydown' && commandBackquote) commandBackquoteHeld = true;
    const projectDigit = commandBackquoteHeld && mac && e.metaKey && !e.altKey && !e.ctrlKey && digit;
    const aliasHint = mac && modifier && (digitModifier || held);
    if (editable(e) && !commandShiftFold && !chatScroll && !scrollRelease && !optionTabNav && !macModeNav && !aliasHint && !commandBackquote && !commandDocs && !commandEscape && !projectDigit) {
      if (!digitModifier) clear();
      return;
    }
    const navigation = commandShiftFold || optionTabNav || macModeNav || mod && (digit || ['ArrowLeft', 'ArrowRight'].includes(e.key) ||
      (!mac && e.shiftKey && ['ArrowUp', 'ArrowDown'].includes(e.key)));
    if (!navigation && !chatScroll && !modifier && !scrollRelease && !commandBackquote && !commandDocs && !commandEscape && !projectDigit) return;
    if (navigation || chatScroll || commandBackquote || commandDocs || commandEscape || projectDigit) {
      // These reserved gestures belong to app navigation.
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    if (mod || digitModifier || held || navigation || chatScroll || commandBackquote || commandDocs || commandEscape || projectDigit) ipcRenderer.send('browser:navigation-key', {
      type, key: e.key, code: e.code, repeat: e.repeat,
      metaKey: e.metaKey, altKey: e.altKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey,
    });
    held = !!(mod || digitModifier || chatScroll);
    if ((type === 'keyup' && e.code === 'Backquote') || e.key === 'Meta') commandBackquoteHeld = false;
  }, true);
  window.addEventListener('blur', clear);
  window.addEventListener('pagehide', clear);
  window.addEventListener('compositionstart', clear, true);
  window.addEventListener('focusin', e => { if (editable(e)) clear(); }, true);
}
// END PAGE NAVIGATION
if (process.isMainFrame) {
  if (location.protocol === 'file:' && location.pathname.endsWith('/cobrowser-home.html')) {
    contextBridge.exposeInMainWorld('__flopsHomeBookmarks', {
      cache: () => ipcRenderer.invoke('browser:homeBookmarks', 'cache'),
      iconAsset: payload => ipcRenderer.invoke('browser:homeBookmarks', 'icon', payload),
      onIconVariants: callback => { ipcRenderer.on('browser:iconVariants', () => callback()); },
      list: () => ipcRenderer.invoke('browser:homeBookmarks', 'list'),
      open: url => ipcRenderer.invoke('browser:homeBookmarks', 'open', url),
      onChanged: callback => { ipcRenderer.on('browser:bookmarks-changed', (_event, data) => callback({ bookmarks: data.bookmarks })); },
    });
  }
  // Native popup WebContents must retain Chromium's initial navigation/opener.
  // CDP registration is asynchronous; bridge the existing page scripts at preload
  // time instead. No IPC function or script source is exposed to the webpage.
  if (process.argv.includes('--flops-cobrowser')) {
    // Metadata stays in the isolated world. Never expose privileged fetch/IPC to sites.
    const httpUrl = (value, base = document.baseURI) => {
      if (typeof value !== 'string' || !value.trim()) return '';
      try { const u = new URL(value, base); return /^https?:$/.test(u.protocol) && !u.username && !u.password && u.href.length <= 4096 ? u.href : ''; } catch (_) { return ''; }
    };
    const manifests = new Map();
    let siteIcons = [];
    let siteManifestUrls = [];
    let siteLookup;
    let timer;
    let generation = 0;
    const size = (value) => Math.max(0, ...String(value || '').split(/\s+/).map(s => s === 'any' ? 512 : Number(s.match(/^(\d+)x\d+$/)?.[1]) || 0));
    const collect = async () => {
      const gen = ++generation;
      const pageUrl = location.href;
      const scheme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      const candidates = siteIcons.filter(icon => !icon.media || matchMedia(icon.media).matches);
      const themeCandidates = [];
      let hasSchemeMedia = siteIcons.some(icon => /prefers-color-scheme/i.test(icon.media || ''));
      const add = (src, rank, pixels, base) => { const url = httpUrl(src, base); if (url) candidates.push({ url, rank, pixels }); };
      const publish = () => {
        if (gen !== generation || location.href !== pageUrl) return;
        candidates.sort((a, b) => a.rank - b.rank || b.pixels - a.pixels);
        ipcRenderer.send('browser:pageIcons', { pageUrl, urls: [...new Set(candidates.map(x => x.url))].slice(0, 12), scheme, themeUrls: themeCandidates.sort((a,b) => b.pixels-a.pixels).map(x => x.url), hasSchemeMedia });
      };
      const manifestUrls = [...siteManifestUrls];
      document.querySelectorAll('link[rel][href]').forEach(link => {
        const rel = link.rel.toLowerCase().split(/\s+/);
        const pixels = size(link.getAttribute('sizes'));
        const media = link.getAttribute('media') || '';
        if (rel.includes('icon') && /prefers-color-scheme/i.test(media)) hasSchemeMedia = true;
        if (media && !matchMedia(media).matches) return;
        if (rel.includes('icon') && media) {
          const url = httpUrl(link.href); if (url) themeCandidates.push({ url, pixels });
          return;
        }
        if (rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed')) add(link.href, pixels && pixels < 128 ? 3 : 0, pixels);
        else if (rel.includes('icon')) add(link.href, pixels >= 128 ? 2 : 3, pixels);
        if (rel.includes('manifest')) { const url = httpUrl(link.href); if (url) manifestUrls.push(url); }
      });
      if (/^https?:$/.test(location.protocol)) add('/favicon.ico', 4, 0, location.origin);
      publish();
      await Promise.all(manifestUrls.slice(0, 2).map(async url => {
        if (!manifests.has(url)) {
          // Browser CORS applies; no main-process fetch or authenticated cross-site request.
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 3000);
          manifests.set(url, fetch(url, { credentials: 'omit', signal: controller.signal }).then(async response => {
            if (!response.ok) { manifests.delete(url); return []; }
            const reader = response.body.getReader(); let bytes = 0; let text = ''; const decoder = new TextDecoder();
            while (true) { const part = await reader.read(); if (part.done) break; bytes += part.value.length; if (bytes > 262144) { await reader.cancel(); return []; } text += decoder.decode(part.value, { stream: true }); }
            const data = JSON.parse(text + decoder.decode());
            return (Array.isArray(data.icons) ? data.icons : []).slice(0, 32).map(icon => ({ ...icon, src: httpUrl(icon.src, response.url || url) }));
          }).catch(() => { manifests.delete(url); return []; }).finally(() => clearTimeout(timeout)));
          if (manifests.size > 16) manifests.delete(manifests.keys().next().value);
        }
        for (const icon of await manifests.get(url)) {
          const pixels = size(icon.sizes);
          if (icon.src && pixels >= 128 && (!icon.purpose || /\b(any|maskable)\b/.test(icon.purpose))) add(icon.src, 1, pixels);
        }
      }));
      publish();
    };
    const schedule = () => { generation++; clearTimeout(timer); timer = setTimeout(() => void collect(), 80); };
    // Subpages sometimes advertise a tiny article/video thumbnail as their touch
    // icon. On bookmark intent only, read same-origin home metadata, anonymously.
    // Parse inert HTML (never run scripts); retain URLs only, not image bytes.
    const collectSiteIcons = () => {
      if (siteLookup || !/^https?:$/.test(location.protocol) || location.pathname === '/') return;
      const origin = location.origin;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      siteLookup = fetch(`${origin}/`, { credentials: 'omit', signal: controller.signal, redirect: 'error' }).then(async response => {
        if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) { siteLookup = null; return; }
        const reader = response.body.getReader(); const decoder = new TextDecoder(); let html = ''; let bytes = 0;
        while (bytes < 262144) {
          const part = await reader.read(); if (part.done) break;
          bytes += part.value.length; html += decoder.decode(part.value, { stream: true });
          if (/<\/head\s*>/i.test(html)) break;
        }
        await reader.cancel();
        if (location.origin !== origin) return;
        const head = html.slice(0, 262144).split(/<\/head\s*>/i)[0];
        const doc = new DOMParser().parseFromString(`${head}</head>`, 'text/html');
        const base = httpUrl(doc.querySelector('base[href]')?.getAttribute('href'), `${origin}/`) || `${origin}/`;
        doc.querySelectorAll('link[rel][href]').forEach(link => {
          const media = link.getAttribute('media') || '';
          // Keep the query with cached homepage candidates; re-evaluate on theme changes.
          const rel = link.getAttribute('rel').toLowerCase().split(/\s+/);
          const url = httpUrl(link.getAttribute('href'), base); if (!url) return;
          const pixels = size(link.getAttribute('sizes'));
          if ((rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed')) && (!pixels || pixels >= 128)) siteIcons.push({ url, rank: -1, pixels, media });
          else if (rel.includes('icon') && pixels >= 128) siteIcons.push({ url, rank: 2, pixels, media });
          if (rel.includes('manifest')) siteManifestUrls.push(url);
        });
        siteIcons = siteIcons.slice(0, 12); siteManifestUrls = siteManifestUrls.slice(0, 2);
        schedule();
      }).catch(() => { siteLookup = null; }).finally(() => clearTimeout(timeout));
    };
    new MutationObserver(records => {
      if (records.some(r => r.type === 'attributes' ? /^(LINK|BASE)$/.test(r.target.tagName) : [...r.addedNodes, ...r.removedNodes].some(n => n.nodeType === 1 && (n.matches('link,base') || n.querySelector('link,base'))))) schedule();
    }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['href', 'rel', 'sizes', 'purpose', 'media'] });
    document.addEventListener('DOMContentLoaded', schedule, { once: true });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', schedule);
    ipcRenderer.on('browser:requestIcons', (_event, options) => { schedule(); if (options?.includeSiteIcon) collectSiteIcons(); });
    schedule();
  }
  let webApiInstalled = false;
  const enableWebApi = source => {
    if (webApiInstalled || typeof source !== 'string' || !source) return;
    webApiInstalled = true;
    const reportTask = async (channel, waitId, options) => {
      let raw;
      try {
        if (typeof waitId !== 'string' || !options || typeof options !== 'object' || Array.isArray(options)) {
          return { success: false, reason: 'invalid_params' };
        }
        raw = JSON.stringify({ waitId, options });
        if (new TextEncoder().encode(raw).length > 16 * 1024) return { success: false, reason: 'payload_too_large' };
      } catch (_) { return { success: false, reason: 'invalid_params' }; }
      try { return await ipcRenderer.invoke(channel, raw); }
      catch (_) { return { success: false, reason: 'unavailable' }; }
    };
    contextBridge.exposeInMainWorld('__flopsReferenceBridge', {
    insert: async (params) => {
      let raw;
      try {
        const seen = new Set();
        const check = (v, depth = 0) => {
          if (depth > 6) throw new Error('json');
          if (v === null || typeof v === 'string' || typeof v === 'boolean') return;
          if (typeof v === 'number' && Number.isFinite(v)) return;
          if (!v || typeof v !== 'object' || seen.has(v)) throw new Error('json');
          seen.add(v);
          for (const k of Object.keys(v)) check(v[k], depth + 1);
          seen.delete(v);
        };
        check(params);
        raw = JSON.stringify(params);
        if (new TextEncoder().encode(raw).length > 96 * 1024) return { success: false, reason: 'payload_too_large' };
      } catch (_) { return { success: false, reason: 'invalid_params' }; }
      try { return await ipcRenderer.invoke('browser:insertReference', raw); }
      catch (_) { return { success: false, reason: 'unavailable' }; }
    },
    siteWaitControl: async waitId => {
      if (waitId !== undefined && (typeof waitId !== 'string' || !/^xw_[a-f0-9]{32}$/.test(waitId))) {
        return { success: false, reason: 'invalid_params' };
      }
      try { return await ipcRenderer.invoke('browser:siteWaitControl', waitId); }
      catch (_) { return { success: false, reason: 'unavailable' }; }
    },
    heartbeatTask: (waitId, options = {}) => reportTask('browser:heartbeatTask', waitId, options),
    finishTask: (waitId, options) => reportTask('browser:finishTask', waitId, options),
    waitForTask: async (params) => {
      let raw;
      try {
        if (!params || typeof params !== 'object' || Array.isArray(params)) return { success: false, reason: 'invalid_params' };
        const plain = {};
        for (const k of Object.keys(params)) {
          const v = params[k];
          if (k === 'notification' && v && typeof v === 'object' && !Array.isArray(v)) {
            const entries = Object.entries(v);
            if (entries.some(([, field]) => typeof field !== 'string')) return { success: false, reason: 'invalid_params' };
            plain[k] = Object.fromEntries(entries);
          } else {
            if (v !== undefined && v !== null && !['string', 'number', 'boolean'].includes(typeof v)) return { success: false, reason: 'invalid_params' };
            plain[k] = v;
          }
        }
        raw = JSON.stringify(plain);
        if (new TextEncoder().encode(raw).length > 16 * 1024) return { success: false, reason: 'payload_too_large' };
      } catch (_) { return { success: false, reason: 'invalid_params' }; }
      try { return await ipcRenderer.invoke('browser:waitForTask', raw); }
      catch (_) { return { success: false, reason: 'unavailable' }; }
    },
    });
    void webFrame.executeJavaScript(source).catch(() => {});
  };
  enableWebApi(policy?.webApi);
}
