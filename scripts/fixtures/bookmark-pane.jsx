import React from 'react';
import { createRoot } from 'react-dom/client';
import { acquireBrowserOcclusion } from '../../src/lib/browserOcclusionRegistry';
import CobrowserPane from '../../src/components/CobrowserPane';
import '../../src/app.css';
import '../../src/flops-chat-ui/chat-ui.css';
import '../../src/cowriter-desktop.css';
import '../../src/theme-desktop.css';

// Simulate only the relay envelope; commands still reach the real isolated
// browser module over IPC. Never contact a user account or production server.
let recoveryMeta = [];
const nativeFetch = window.fetch.bind(window);
window.recoveryClaim = () => { window.releaseRecoveryClaim = acquireBrowserOcclusion(); };
window.fetch = async (url, options = {}) => {
  if (String(url).includes('/api/cobrowser/exec')) {
    const p = JSON.parse(options.body);
    return Response.json(await window.flopsCore.browser.command(p.command, p.args, p.conversation_id));
  }
  if (window.__gapBase) {
    const client = new URLSearchParams(location.search).get('v2Client');
    const headers = new Headers(options.headers || {});
    if (client) headers.set('X-Probe-Device', client);
    return nativeFetch(String(url).replace('https://bookmark-ui.invalid', window.__gapBase), { ...options, headers });
  }
  if (window.__recoveryProbe && String(url).includes('/api/cobrowser/windows/open')) {
    const rec = { window_id: 'newtab-' + crypto.randomUUID().replaceAll('-', '').slice(0,16),
      special: 'newtab', url: 'flops://newtab', owner_conversation_id: 'bookmark-ui-probe' };
    recoveryMeta.push(rec);
    return Response.json({ window: rec });
  }
  if (window.__recoveryProbe && String(url).includes('/api/cobrowser/windows?')) {
    const raw = await window.flopsCore.browser.command('get_state', {}, 'bookmark-ui-probe');
    const state = raw.result || raw;
    return Response.json({ windows: [...(state.tabs || []).map(t => ({ ...t, window_id: t.globalId || t.id,
      executor_id: 'bookmark-ui-probe', owner_conversation_id: 'bookmark-ui-probe' })), ...recoveryMeta] });
  }
  if (String(url).includes('/api/local_executor/devices')) return Response.json({ devices: [
    { device_id: 'bookmark-ui-probe', online: true, capabilities: ['executor.browser'] },
  ] });
  throw new Error(`Unexpected probe request: ${url}`);
};

// The v2 regression coordinator supplies the same two transports used in the
// product: inbox invalidations go through the pane's public window events and
// executor work is consumed by the real main-process command handler.  Polling
// is test transport only; identities and lifecycle commands are production.
if (window.__gapBase && new URLSearchParams(location.search).get('v2Client')) {
  const client = new URLSearchParams(location.search).get('v2Client');
  const pump = async () => {
    try {
      const response = await nativeFetch(`${window.__gapBase}/probe/deliver?device_id=${encodeURIComponent(client)}`);
      const payload = await response.json();
      for (const event of payload.inbox || []) {
        if (event.type === 'cobrowser_shared_selection') window.dispatchEvent(new CustomEvent('flopsInboxCobrowserSharedSelection', {
          detail: { conversationId: event.conversation_id, selection: event.selection },
        }));
        if (event.type === 'cobrowser_shared_tabs_changed') window.dispatchEvent(new CustomEvent('flopsInboxCobrowserSharedTabsChanged', {
          detail: { conversationId: event.conversation_id },
        }));
      }
      for (const item of payload.commands || []) {
        const result = await window.flopsCore.browser.command(item.command, item.args, 'bookmark-ui-probe');
        console.log('[v2-probe] command', client, item.command, result);
      }
    } catch (error) { console.error('[v2-probe] delivery failed', client, error); }
    setTimeout(pump, 25);
  };
  void pump();
}

const v2Client = new URLSearchParams(location.search).get('v2Client');
createRoot(document.getElementById('root')).render(
  <div style={{ height: '100%', display: 'flex', padding: 32 }}>
    <CobrowserPane conversationId="bookmark-ui-probe" layoutMode="cobrowser"
      paneActive onClosePane={() => {}} hideModeSwitcher session={{ device_id: v2Client || 'bookmark-ui-probe', server_base_url: window.__gapBase || 'https://bookmark-ui.invalid', access_token: (window.__recoveryProbe || window.__gapBase) ? 'isolated-fixture' : '' }} />
  </div>,
);
