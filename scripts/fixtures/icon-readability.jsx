import React from 'react';
import { createRoot } from 'react-dom/client';
import BookmarkIcon from '../../src/components/BookmarkIcon';
import CobrowserTabIcon from '../../src/components/CobrowserTabIcon';
import '../../src/app.css';
const base = window.probeBase;
createRoot(document.getElementById('root')).render(<main style={{padding:24}}>
  <h2>Website icon readability</h2>
  <p>Tab · loading · bookmark editor · bookmark list</p>
  {['black','white','opaque','color','variant'].map(kind => <section data-kind={kind} key={kind} style={{display:'flex',alignItems:'center',gap:32,marginBottom:20}}>
    <span style={{width:90}}>{kind}</span>
    <CobrowserTabIcon local urls={[base+'/icon-'+(kind === 'variant' ? 'default' : kind)+'.svg']} />
    <CobrowserTabIcon local loading urls={[base+'/icon-'+(kind === 'variant' ? 'default' : kind)+'.svg']} />
    <div className="cbchrome-bookmark-content"><BookmarkIcon url={base+'/'+kind} iconUrl={base+'/icon-'+(kind === 'variant' ? 'default' : kind)+'.svg'} /></div>
    <div className="cbchrome-bookmark-row"><BookmarkIcon url={base+'/'+kind} iconUrl={base+'/icon-'+(kind === 'variant' ? 'default' : kind)+'.svg'} /></div>
  </section>)}
</main>);
