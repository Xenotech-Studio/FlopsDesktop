import { useEffect, useState } from 'react';
import presentation from '../../bridge/siteIconPresentation';

export default function useSiteIcon(urls, pageUrl, purpose = 'bookmark', refreshKey = '', options = {}) {
  const cacheOnly = Boolean(options?.cacheOnly);
  const [theme, setTheme] = useState(presentation.dark);
  const [revision, setRevision] = useState(0);
  const [image, setImage] = useState(null);
  const key = JSON.stringify([urls, pageUrl, theme, revision, purpose, refreshKey, cacheOnly]);
  useEffect(() => presentation.observeTheme(() => { presentation.invalidate(); setTheme(presentation.dark()); setRevision(n => n + 1); }), []);
  useEffect(() => window.flopsCore?.browser?.onIconVariants?.(() => {
    presentation.invalidate(); setRevision(n => n + 1);
  }), [purpose]);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!urls.length && cacheOnly && pageUrl) {
        try {
          const resolved = await presentation.resolve('', pageUrl, theme, window.flopsCore?.browser?.iconAsset, purpose, { cacheOnly: true });
          if (!cancelled) setImage({ ...resolved, key, pageUrl, originalUrl: resolved.url, backing: theme && resolved.needsBacking ? presentation.backing : undefined });
          return;
        } catch {
          if (!cancelled) setImage({ key, missing: true });
          return;
        }
      }
      for (const url of urls) {
        try {
          const resolved = await presentation.resolve(url, pageUrl, theme, window.flopsCore?.browser?.iconAsset, purpose);
          if (!cancelled) setImage({ ...resolved, key, pageUrl, originalUrl: url, backing: theme && resolved.needsBacking ? presentation.backing : undefined });
          return;
        } catch { /* silent next candidate */ }
      }
      if (!cancelled) setImage({ key, missing: true });
    })();
    return () => { cancelled = true; };
  }, [key]);
  return image?.key === key || (purpose === 'tab' && (urls.length || cacheOnly) && image?.pageUrl === pageUrl) ? image : null;
}
