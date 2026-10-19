import React, { useState } from 'react';
import { Globe, Monitor } from 'lucide-react';

export default function CobrowserTabIcon({ local, newtab, loading, urls = [] }) {
  // A new candidate set/reload retries failures in a fresh instance. An effect
  // reset can race a cached image's onError and accidentally undo the fallback.
  return <TabIconImage key={`${loading}:${urls.join('\n')}`} local={local} newtab={newtab} loading={loading} urls={urls} />;
}

function TabIconImage({ local, newtab, loading, urls }) {
  const [failed, setFailed] = useState([]);
  const src = local && !newtab ? urls.find(url => !failed.includes(url)) : '';
  const spinning = local && !newtab && loading;
  return <span className={`cobrowser-tab-site-icon${spinning ? ' is-loading' : ''}`} aria-hidden="true" data-icon-state={spinning ? (src ? 'loading-icon' : 'loading') : (src ? 'favicon' : 'default')}>
    {src ? <span className="cobrowser-tab-site-image"><img src={src} alt="" referrerPolicy="no-referrer" onError={() => setFailed(old => [...old, src])} /></span>
      : !spinning && (local ? <Globe size={13} /> : <Monitor size={13} />)}
    {spinning && <span className="cobrowser-tab-loading-ring" />}
  </span>;
}
