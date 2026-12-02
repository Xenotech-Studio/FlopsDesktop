import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import CobrowserTabIcon from '../../src/components/CobrowserTabIcon';
import '../../src/app.css';

function RestoreFixture() {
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
          />
        </section>
      ))}
    </main>
  );
}

createRoot(document.getElementById('root')).render(<RestoreFixture />);
