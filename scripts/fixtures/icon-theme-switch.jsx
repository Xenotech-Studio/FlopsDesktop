import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import CobrowserTabIcon from '../../src/components/CobrowserTabIcon';
import BookmarkIcon from '../../src/components/BookmarkIcon';
import '../../src/app.css';
function Fixture() {
  const [rows, setRows] = useState([]);
  window.probeSet = setRows;
  return <main style={{ padding: 24 }}><h2>Theme switching — actual tab candidates</h2><p>Tab / loading / bookmark</p>{rows.map(row => <section key={row.id} data-id={row.id} style={{display:'flex', alignItems:'center',gap:32,height:90}}>
    <span style={{width:140}}>{row.id}</span>
    <CobrowserTabIcon local pageUrl={row.url} urls={row.urls} />
    <CobrowserTabIcon local loading pageUrl={row.url} urls={row.urls} />
    <BookmarkIcon url={row.url} iconUrl={row.urls[0]} />
  </section>)}</main>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
