import React, { useEffect, useMemo, useState } from "react";

// Only URL references are retained. Failed/expired assets walk the fallback chain.
export default function BookmarkIcon({ url, iconUrl, candidates = [], onResolved }) {
  const urls = useMemo(() => {
    let fallback = "";
    try { fallback = new URL("/favicon.ico", url).href; } catch (_) {}
    return [...new Set([...candidates, iconUrl, fallback].filter(value => {
      try { const u = new URL(value); return /^https?:$/.test(u.protocol) && !u.username && !u.password; } catch (_) { return false; }
    }))];
  }, [url, iconUrl, JSON.stringify(candidates)]);
  return <ResolvedBookmarkIcon key={urls.join("\n")} url={url} urls={urls} onResolved={onResolved} />;
}

function ResolvedBookmarkIcon({ url, urls, onResolved }) {
  const [index, setIndex] = useState(0);
  const [loaded, setLoaded] = useState(null);
  const src = urls[index];
  useEffect(() => { onResolved?.(src ? loaded?.src === src ? src : null : ""); }, [src, loaded, onResolved]);
  useEffect(() => {
    if (!src || loaded?.src === src) return undefined;
    const timer = setTimeout(() => setIndex(i => i + 1), 5000);
    return () => clearTimeout(timer);
  }, [src, loaded]);
  let hostname = "";
  try { hostname = new URL(url).hostname.replace(/^www\./, ""); } catch (_) {}
  const ready = !!src && loaded?.src === src;
  const smallScale = ready ? Math.min(1, 32 / Math.max(loaded.width, loaded.height)) : 1;
  return <span className="cbchrome-site-icon" aria-label={hostname ? `${hostname} 图标` : "网站图标"} data-icon-kind={ready ? loaded.large ? "large" : "favicon" : "placeholder"}>
    {!ready && <span>{hostname.charAt(0).toUpperCase() || "☆"}</span>}
    {src && <img key={src} src={src} alt="" referrerPolicy="no-referrer" draggable={false}
      style={{ visibility: ready ? "visible" : "hidden", ...(ready && !loaded.large ? { width: loaded.width * smallScale, height: loaded.height * smallScale, objectFit: "contain" } : {}) }}
      onLoad={e => { const img = e.currentTarget; const large = Math.min(img.naturalWidth, img.naturalHeight) >= 96; setLoaded({ src, large, width: img.naturalWidth, height: img.naturalHeight }); }}
      onError={() => { setLoaded(null); setIndex(i => i + 1); }} />}
  </span>;
}
