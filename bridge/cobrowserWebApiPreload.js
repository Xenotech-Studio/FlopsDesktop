// Narrow webpage capability. The main process independently validates senderFrame and JSON.
const { contextBridge, ipcRenderer, webFrame } = require('electron');
if (process.isMainFrame) {
  // Native popup WebContents must retain Chromium's initial navigation/opener.
  // CDP registration is asynchronous; bridge the existing page scripts at preload
  // time instead. No IPC function or script source is exposed to the webpage.
  if (process.argv.includes('--flops-cobrowser')) {
    const source = ipcRenderer.sendSync('browser:popupScripts');
    if (typeof source === 'string' && source) {
      webFrame.executeJavaScript(source).catch(() => {});
    }
  }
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
  });
}
