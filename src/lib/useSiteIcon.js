import { useEffect, useState } from 'react';
import presentation from '../../bridge/siteIconPresentation';

// One shared theme/IPC subscription for all mounted icon hooks so N tabs trigger
// exactly one presentation.invalidate() per event instead of cancelling each other.
const subscribers = new Set();
let wired = false;
let currentTheme = typeof document !== 'undefined' ? presentation.dark() : false;
let sharedRevision = 0;
let sharedScopeReset = 0;

function notifyAll() {
  for (const fn of subscribers) fn({ theme: currentTheme, revision: sharedRevision, scopeReset: sharedScopeReset });
}

function ensureWired() {
  if (wired || typeof document === 'undefined') return;
  wired = true;
  currentTheme = presentation.dark();
  presentation.observeTheme(() => {
    const nextDark = presentation.dark();
    presentation.invalidate();
    currentTheme = nextDark;
    sharedRevision += 1;
    notifyAll();
  });
  window.flopsCore?.browser?.onIconVariants?.((payload) => {
    presentation.invalidate();
    if (payload?.reason === 'scope' || payload?.reason === 'clear') {
      sharedScopeReset += 1;
    }
    sharedRevision += 1;
    notifyAll();
  });
}

export default function useSiteIcon(urls, pageUrl, purpose = 'bookmark', refreshKey = '', options = {}) {
  const cacheOnly = Boolean(options?.cacheOnly);
  ensureWired();
  const [env, setEnv] = useState(() => ({
    theme: currentTheme,
    revision: sharedRevision,
    scopeReset: sharedScopeReset,
  }));
  const [image, setImage] = useState(null);
  const { theme, revision, scopeReset } = env;
  const key = JSON.stringify([urls, pageUrl, theme, revision, scopeReset, purpose, refreshKey, cacheOnly]);

  useEffect(() => {
    ensureWired();
    const listener = (next) => {
      setEnv((prev) => {
        if (next.scopeReset !== prev.scopeReset) setImage(null);
        return next;
      });
    };
    subscribers.add(listener);
    // Sync if an event landed between render and effect mount.
    if (env.theme !== currentTheme || env.revision !== sharedRevision || env.scopeReset !== sharedScopeReset) {
      listener({ theme: currentTheme, revision: sharedRevision, scopeReset: sharedScopeReset });
    }
    return () => { subscribers.delete(listener); };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    (async () => {
      if (!urls.length && cacheOnly && pageUrl) {
        try {
          const resolved = await presentation.resolve('', pageUrl, theme, window.flopsCore?.browser?.iconAsset, purpose, { cacheOnly: true, signal: controller?.signal });
          if (!cancelled) setImage({ ...resolved, key, pageUrl, scopeReset, originalUrl: resolved.url, backing: theme && resolved.needsBacking ? presentation.backing : undefined });
          return;
        } catch (err) {
          if (!cancelled && err?.message !== 'image invalidated') setImage({ key, scopeReset, missing: true });
          return;
        }
      }
      for (const url of urls) {
        try {
          const resolved = await presentation.resolve(url, pageUrl, theme, window.flopsCore?.browser?.iconAsset, purpose, { signal: controller?.signal });
          if (!cancelled) setImage({ ...resolved, key, pageUrl, scopeReset, originalUrl: url, backing: theme && resolved.needsBacking ? presentation.backing : undefined });
          return;
        } catch (err) {
          if (err?.message === 'image invalidated') return;
        }
      }
      if (!cancelled) setImage({ key, scopeReset, missing: true });
    })();
    return () => { cancelled = true; controller?.abort(); };
  }, [key]);

  return image?.key === key
    || (purpose === 'tab' && (urls.length || cacheOnly) && image?.pageUrl === pageUrl && image?.scopeReset === scopeReset)
    ? image : null;
}
