import React from 'react';
import { createRoot } from 'react-dom/client';
import CobrowserPane from '../../src/components/CobrowserPane';
import '../../src/app.css';
import '../../src/flops-chat-ui/chat-ui.css';
import '../../src/cowriter-desktop.css';
import '../../src/theme-desktop.css';

// Simulate only the relay envelope; commands still reach the real isolated
// browser module over IPC. Never contact a user account or production server.
window.fetch = async (url, options = {}) => {
  if (String(url).includes('/api/cobrowser/exec')) {
    const p = JSON.parse(options.body);
    return Response.json(await window.flopsCore.browser.command(p.command, p.args, p.conversation_id));
  }
  if (String(url).includes('/api/local_executor/devices')) return Response.json({ devices: [
    { device_id: 'bookmark-ui-probe', online: true, capabilities: ['executor.browser'] },
  ] });
  throw new Error(`Unexpected probe request: ${url}`);
};

createRoot(document.getElementById('root')).render(
  <div style={{ height: '100%', display: 'flex', padding: 32 }}>
    <CobrowserPane conversationId="bookmark-ui-probe" layoutMode="cobrowser"
      onClosePane={() => {}} hideModeSwitcher session={{ device_id: 'bookmark-ui-probe', server_base_url: 'https://bookmark-ui.invalid' }} />
  </div>,
);
