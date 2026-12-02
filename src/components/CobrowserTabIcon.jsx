import React from 'react';
import useSiteIcon from '../lib/useSiteIcon';
import { Globe, Monitor } from 'lucide-react';

export default function CobrowserTabIcon({
  local,
  newtab,
  loading,
  urls = [],
  pageUrl = '',
  cacheOnly = false,
  scopeEpoch = null,
  windowId = '',
  docSeq = null,
}) {
  // Keep the previous image until its replacement is decoded, not a default flash.
  return (
    <TabIconImage
      local={local}
      newtab={newtab}
      loading={loading}
      urls={urls}
      pageUrl={pageUrl}
      cacheOnly={cacheOnly}
      scopeEpoch={scopeEpoch}
      windowId={windowId}
      docSeq={docSeq}
    />
  );
}

function TabIconImage({ local, newtab, loading, urls, pageUrl, cacheOnly, scopeEpoch, windowId, docSeq }) {
  const allowCacheOnly = local && !newtab && (cacheOnly || (loading && !urls.length)) && /^https?:/i.test(String(pageUrl || ''));
  const image = useSiteIcon(
    local && !newtab && !cacheOnly ? urls : [],
    pageUrl,
    'tab',
    loading,
    { cacheOnly: allowCacheOnly, scopeEpoch, windowId, docSeq },
  );
  const src = image && !image.missing ? image.src : '';
  const spinning = local && !newtab && loading;
  return <span className={`cobrowser-tab-site-icon${spinning ? ' is-loading' : ''}`} aria-hidden="true" data-icon-state={spinning ? (src ? 'loading-icon' : 'loading') : (src ? 'favicon' : 'default')}>
    {src ? <span className="cobrowser-tab-site-image" data-icon-backing={!!image.backing} style={{ backgroundColor: image.backing, borderRadius: spinning ? '50%' : image.backing ? 3 : undefined }}><img src={src} style={{ colorScheme: image.colorScheme }} data-icon-url={image.url} alt="" referrerPolicy="no-referrer" /></span>
      : !spinning && (local ? <Globe size={13} /> : <Monitor size={13} />)}
    {spinning && <span className="cobrowser-tab-loading-ring" />}
  </span>;
}
