import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import BookmarkIcon from '../../src/components/BookmarkIcon';
import CobrowserTabIcon from '../../src/components/CobrowserTabIcon';
import '../../src/app.css';
const base = window.probeBase;
function Fixture() {
  const [dark, setDark] = useState(matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => { const mq = matchMedia('(prefers-color-scheme: dark)'); const update = () => setDark(mq.matches); mq.addEventListener('change', update); return () => mq.removeEventListener('change', update); }, []);
  return <main style={{padding:24}}>
  <h2>Website icon readability</h2>
  <p>Tab · loading · bookmark editor · bookmark list</p>
  {['black','white','opaque','color','variant'].map(kind => <section data-kind={kind} key={kind} style={{display:'flex',alignItems:'center',gap:32,marginBottom:20}}>
    <span style={{width:90}}>{kind}</span>
    <CobrowserTabIcon local urls={[base+'/icon-'+(kind === 'variant' ? dark ? 'dark' : 'default' : kind)+'.svg']} />
    <CobrowserTabIcon local loading urls={[base+'/icon-'+(kind === 'variant' ? dark ? 'dark' : 'default' : kind)+'.svg']} />
    <div className="cbchrome-bookmark-content"><BookmarkIcon url={base+'/'+kind} iconUrl={base+'/icon-'+(kind === 'variant' ? 'default' : kind)+'.svg'} /></div>
    <div className="cbchrome-bookmark-row"><BookmarkIcon url={base+'/'+kind} iconUrl={base+'/icon-'+(kind === 'variant' ? 'default' : kind)+'.svg'} /></div>
  </section>)}
</main>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
