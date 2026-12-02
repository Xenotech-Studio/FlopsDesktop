import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import CobrowserTabIcon from '../../src/components/CobrowserTabIcon';
import CobrowserPane from '../../src/components/CobrowserPane';
import presentation from '../../bridge/siteIconPresentation';
import '../../src/app.css';
import '../../src/flops-chat-ui/chat-ui.css';
import '../../src/cowriter-desktop.css';
import '../../src/theme-desktop.css';

window.__siteIconPresentation = presentation;

function IconRowsFixture() {
  const [rows, setRows] = useState([]);
  window.probeSetRows = setRows;
  return (
    <main style={{ padding: 20 }}>
      {rows.map((row) => (
        <section
          key={row.id}
          data-id={row.id}
          style={{ display: 'flex', alignItems: 'center', gap: 16, height: 40 }}
        >
          <span>{row.id}</span>
          <CobrowserTabIcon
            local={row.local !== false}
            newtab={Boolean(row.newtab)}
            loading={Boolean(row.loading)}
            urls={row.urls || []}
            pageUrl={row.pageUrl || ''}
            cacheOnly={Boolean(row.cacheOnly)}
            scopeEpoch={row.scopeEpoch ?? null}
            windowId={row.windowId || ''}
            docSeq={row.docSeq ?? null}
          />
        </section>
      ))}
    </main>
  );
}

function RealPaneFixture({ initialSession, paneActive = false }) {
  const [session, setSession] = useState(initialSession);
  window.probeSetSession = setSession;
  return (
    <div style={{ width: '100vw', height: '100vh', display: 'flex' }}>
      <CobrowserPane
        conversationId="icon-restore-probe"
        layoutMode="cobrowser"
        paneActive={paneActive}
        onClosePane={() => {}}
        hideModeSwitcher
        session={session}
      />
    </div>
  );
}

const mode = new URLSearchParams(location.search).get('mode') || 'rows';
if (mode === 'pane') {
  const root = createRoot(document.getElementById('root'));
  window.probeMountPane = ({ session, windows, sharedTabs, paneActive = false }) => {
    window.__paneServerWindows = windows || [];
    window.__paneSharedTabs = sharedTabs || [];
    window.__unexpectedFetchUrls = [];
    window.fetch = async (url, options = {}) => {
      const raw = String(url || '');
      if (raw.includes('/api/cobrowser/exec')) {
        const p = JSON.parse(options.body || '{}');
        return Response.json(await window.flopsCore.browser.command(p.command, p.args, p.conversation_id));
      }
      if (raw.includes('/api/local_executor/devices')) {
        return Response.json({
          devices: [{ device_id: 'mac-probe', name: 'Mac Probe', online: true, capabilities: ['executor.browser'] }],
        });
      }
      if (raw.includes('/api/cobrowser/windows?')) {
        return Response.json({ windows: window.__paneServerWindows || [] });
      }
      if (raw.includes('/api/cobrowser/shared_tabs?')) {
        return Response.json({
          shared_tabs: window.__paneSharedTabs || [],
          selection: { shared_tab_id: '', revision: 0 },
        });
      }
      if (raw.includes('/api/cobrowser/')) {
        return Response.json({ ok: true });
      }
      window.__unexpectedFetchUrls.push(raw);
      throw new Error(`Unexpected renderer fetch in offline pane restore: ${raw}`);
    };
    root.render(<RealPaneFixture initialSession={session} paneActive={paneActive} />);
  };
} else {
  createRoot(document.getElementById('root')).render(<IconRowsFixture />);
}
