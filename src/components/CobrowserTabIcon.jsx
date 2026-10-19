import React from 'react';
import useSiteIcon from '../lib/useSiteIcon';
import { Globe, Monitor } from 'lucide-react';

export default function CobrowserTabIcon({ local, newtab, loading, urls = [], pageUrl = '' }) {
  // A new candidate set/reload retries failures in a fresh instance. An effect
  // reset can race a cached image's onError and accidentally undo the fallback.
  return <TabIconImage key={`${loading}:${urls.join('\n')}`} local={local} newtab={newtab} loading={loading} urls={urls} pageUrl={pageUrl} />;
}

function TabIconImage({ local, newtab, loading, urls, pageUrl }) {
  const image = useSiteIcon(local && !newtab ? urls : [], pageUrl);
  const src = image && !image.missing ? image.src : '';
  const spinning = local && !newtab && loading;
  return <span className={`cobrowser-tab-site-icon${spinning ? ' is-loading' : ''}`} aria-hidden="true" data-icon-state={spinning ? (src ? 'loading-icon' : 'loading') : (src ? 'favicon' : 'default')}>
    {src ? <span className="cobrowser-tab-site-image" data-icon-backing={!!image.backing} style={{ backgroundColor: image.backing, borderRadius: spinning ? '50%' : image.backing ? 3 : undefined }}><img src={src} data-icon-url={image.url} alt="" referrerPolicy="no-referrer" /></span>
      : !spinning && (local ? <Globe size={13} /> : <Monitor size={13} />)}
    {spinning && <span className="cobrowser-tab-loading-ring" />}
  </span>;
}
