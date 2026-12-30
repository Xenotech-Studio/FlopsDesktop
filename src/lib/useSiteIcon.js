import { useEffect, useRef, useState } from 'react';
import presentation from '../../bridge/siteIconPresentation';

// One shared theme/IPC subscription for all mounted icon hooks so N tabs trigger
// exactly one presentation.invalidate() per event instead of cancelling each other.
const subscribers = new Set();
let wired = false;
let currentTheme = typeof document !== 'undefined' ? presentation.dark() : false;
let sharedRevision = 0;
let sharedScopeReset = 0;
let sharedScopeEpoch = 0;

function notifyAll() {
  for (const fn of subscribers) {
    fn({
      theme: currentTheme,
      revision: sharedRevision,
      scopeReset: sharedScopeReset,
      scopeEpoch: sharedScopeEpoch,
    });
  }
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
      if (Number(payload?.epoch || 0) > 0) sharedScopeEpoch = Number(payload.epoch);
    }
    sharedRevision += 1;
    notifyAll();
  });
}

export default function useSiteIcon(urls, pageUrl, purpose = 'bookmark', refreshKey = '', options = {}) {
  const cacheOnly = Boolean(options?.cacheOnly);
  const propScopeEpoch = options?.scopeEpoch != null && Number(options.scopeEpoch) > 0 ? Number(options.scopeEpoch) : null;
  const windowId = options?.windowId || '';
  const docSeq = options?.docSeq != null ? Number(options.docSeq) : null;
  ensureWired();
  const [env, setEnv] = useState(() => ({
    theme: currentTheme,
    revision: sharedRevision,
    scopeReset: sharedScopeReset,
    scopeEpoch: sharedScopeEpoch,
  }));
  const [image, setImage] = useState(null);
  const { theme, revision, scopeReset, scopeEpoch } = env;

  // Bind live candidate lists to the scopeReset active when they were supplied.
  // If the account switches/logs out while old props remain mounted, refuse to
  // re-fetch or commit those stale candidates under the new account.
  const urlsSignature = JSON.stringify([urls, pageUrl, propScopeEpoch, windowId, docSeq]);
  const bindingRef = useRef({ sig: urlsSignature, scopeReset });
  if (bindingRef.current.sig !== urlsSignature) {
    bindingRef.current = { sig: urlsSignature, scopeReset };
  }
  const staleCandidateProps = Boolean(
    purpose === 'tab' && urls.length > 0 && (
      bindingRef.current.scopeReset !== scopeReset
      || (propScopeEpoch != null && scopeEpoch > 0 && propScopeEpoch !== scopeEpoch)
    ),
  );

  const key = JSON.stringify([
    staleCandidateProps ? [] : urls,
    pageUrl,
    theme,
    revision,
    scopeReset,
    purpose,
    refreshKey,
    cacheOnly,
    propScopeEpoch,
    windowId,
    docSeq,
  ]);

  useEffect(() => {
    ensureWired();
    const listener = (next) => {
      setEnv((prev) => {
        if (next.scopeReset !== prev.scopeReset) setImage(null);
        return next;
      });
    };
    subscribers.add(listener);
    if (env.theme !== currentTheme || env.revision !== sharedRevision
        || env.scopeReset !== sharedScopeReset || env.scopeEpoch !== sharedScopeEpoch) {
      listener({
        theme: currentTheme,
        revision: sharedRevision,
        scopeReset: sharedScopeReset,
        scopeEpoch: sharedScopeEpoch,
      });
    }
    return () => { subscribers.delete(listener); };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    (async () => {
      if (staleCandidateProps) {
        if (!cancelled) setImage({ key, scopeReset, missing: true });
        return;
      }
      if (!urls.length && cacheOnly && pageUrl) {
        try {
          const resolved = await presentation.resolve(
            '',
            pageUrl,
            theme,
            window.flopsCore?.browser?.iconAsset || window.flopsAuxWindow?.iconAsset,
            purpose,
            { cacheOnly: true, signal: controller?.signal },
          );
          if (!cancelled) setImage({ ...resolved, key, pageUrl, scopeReset, originalUrl: resolved.url, backing: theme && resolved.needsBacking ? presentation.backing : undefined });
          return;
        } catch (err) {
          if (!cancelled && err?.message !== 'image invalidated') setImage({ key, scopeReset, missing: true });
          return;
        }
      }
      for (const url of urls) {
        try {
          const resolved = await presentation.resolve(
            url,
            pageUrl,
            theme,
            window.flopsCore?.browser?.iconAsset || window.flopsAuxWindow?.iconAsset,
            purpose,
            { signal: controller?.signal, scopeEpoch: propScopeEpoch, windowId, docSeq },
          );
          if (!cancelled) setImage({ ...resolved, key, pageUrl, scopeReset, originalUrl: url, backing: theme && resolved.needsBacking ? presentation.backing : undefined });
          return;
        } catch (err) {
          if (err?.message === 'image invalidated') return;
        }
      }
      if (!cancelled) setImage({ key, scopeReset, missing: true });
    })();
    return () => { cancelled = true; controller?.abort(); };
  }, [key, staleCandidateProps]);

  if (staleCandidateProps) return null;
  return image?.key === key
    || (purpose === 'tab' && (urls.length || cacheOnly) && image?.pageUrl === pageUrl && image?.scopeReset === scopeReset)
    ? image : null;
}
