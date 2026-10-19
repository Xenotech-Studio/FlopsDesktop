import React, { useEffect, useMemo } from 'react';
import useSiteIcon from '../lib/useSiteIcon';

export default function BookmarkIcon({ url, iconUrl, candidates = [], onResolved }) {
  const urls = useMemo(() => {
    let fallback = ''; try { fallback = new URL('/favicon.ico', url).href; } catch {}
    return [...new Set([...candidates, iconUrl, fallback].filter(value => {
      try { const u = new URL(value); return /^https?:$/.test(u.protocol) && !u.username && !u.password; } catch { return false; }
    }))];
  }, [url, iconUrl, JSON.stringify(candidates)]);
  const image = useSiteIcon(urls, url);
  // Persist the default URL, never a theme-specific variant or image data.
  useEffect(() => { onResolved?.(image ? image.missing ? '' : image.originalUrl : null); }, [image, onResolved]);
  let hostname = ''; try { hostname = new URL(url).hostname.replace(/^www\./, ''); } catch {}
  const ready = image && !image.missing;
  const large = ready && Math.min(image.width, image.height) >= 96;
  const scale = ready ? Math.min(1, 32 / Math.max(image.width, image.height)) : 1;
  return <span className="cbchrome-site-icon" style={{ backgroundColor: image?.backing }} data-icon-backing={!!image?.backing}
    aria-label={hostname ? `${hostname} 图标` : '网站图标'} data-icon-kind={ready ? large ? 'large' : 'favicon' : 'placeholder'}>
    {ready ? <img src={image.src} data-icon-url={image.url} alt="" referrerPolicy="no-referrer" draggable={false} style={{ colorScheme: image.colorScheme, ...(!large ? { width: image.width * scale, height: image.height * scale, objectFit: 'contain' } : {}) }} />
      : <span>{hostname.charAt(0).toUpperCase() || '☆'}</span>}
  </span>;
}
