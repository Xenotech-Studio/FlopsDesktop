import { useEffect, useState } from 'react';
import presentation from '../../bridge/siteIconPresentation';

export default function useSiteIcon(urls, pageUrl) {
  const [theme, setTheme] = useState(presentation.dark);
  const [revision, setRevision] = useState(0);
  const [image, setImage] = useState(null);
  const key = JSON.stringify([urls, pageUrl, theme, revision]);
  useEffect(() => presentation.observeTheme(() => setTheme(presentation.dark())), []);
  useEffect(() => window.flopsCore?.browser?.onIconVariants?.(() => {
    presentation.invalidate(); setRevision(n => n + 1);
  }), []);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      for (const url of urls) {
        try {
          const resolved = await presentation.resolve(url, pageUrl, theme, window.flopsCore?.browser?.iconAsset);
          if (!cancelled) setImage({ ...resolved, key, originalUrl: url, backing: theme && resolved.needsBacking ? presentation.backing : undefined });
          return;
        } catch { /* silent next candidate */ }
      }
      if (!cancelled) setImage({ key, missing: true });
    })();
    return () => { cancelled = true; };
  }, [key]);
  return image?.key === key ? image : null;
}
