// One decoder/presentation policy for React chrome and the file:// newtab page.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.siteIconPresentation = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const cache = new Map();
  const CACHE_TTL = 5 * 60 * 1000;
  const dark = () => document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  function observeTheme(callback) {
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const observer = new MutationObserver(callback);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    mq.addEventListener('change', callback);
    return () => { observer.disconnect(); mq.removeEventListener('change', callback); };
  }
  function measure(image) {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 32;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, 0, 0, 32, 32);
    const pixels = ctx.getImageData(0, 0, 32, 32).data;
    let transparent = 0, edge = 0, weight = 0, brightness = 0, chromaSum = 0, darkDistSum = 0, vividWeight = 0;
    const bgR = 32, bgG = 32, bgB = 32;
    for (let i = 0; i < 1024; i++) {
      const a = pixels[i * 4 + 3] / 255, x = i % 32, y = Math.floor(i / 32);
      if (a < 0.2) { transparent++; if (x === 0 || x === 31 || y === 0 || y === 31) edge++; }
      if (a >= 0.2) {
        const r = pixels[i * 4], g = pixels[i * 4 + 1], b = pixels[i * 4 + 2];
        const maxCh = Math.max(r, g, b) / 255, minCh = Math.min(r, g, b) / 255;
        const chroma = maxCh - minCh;
        const dr = r - bgR, dg = g - bgG, db = b - bgB, rMean = (r + bgR) / 2;
        const darkDist = Math.sqrt((2 + rMean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rMean) / 256) * db * db) / 765;
        weight += a;
        brightness += a * (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        chromaSum += a * chroma;
        darkDistSum += a * darkDist;
        if (chroma >= 0.28 && maxCh >= 0.5 && darkDist >= 0.3) vividWeight += a;
      }
    }
    const luminance = weight ? brightness / weight : 1;
    const chroma = weight ? chromaSum / weight : 0;
    const darkContrast = weight ? darkDistSum / weight : 1;
    const vividRatio = weight ? vividWeight / weight : 0;
    const isTransparent = transparent / 1024 >= 0.2 || edge / 124 >= 0.5;
    // Vivid chromatic marks (e.g. bright red/blue/purple transparent logos) have low
    // Rec.709 luminance yet strong perceptual contrast on dark tab surfaces.
    const chromaticReadable = vividRatio >= 0.35 && darkContrast >= 0.3;
    return {
      transparent: isTransparent,
      luminance,
      chroma,
      darkContrast,
      vividRatio,
      needsBacking: weight > 0 && isTransparent && luminance < 0.42 && !chromaticReadable,
    };
  }
  async function decode(src, isDark) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const clean = () => { clearTimeout(timer); img.remove(); img.onload = img.onerror = null; };
      const timer = setTimeout(() => { clean(); reject(Error('image timeout')); }, 4500);
      // Embedded SVG media queries use the embedding element's color-scheme.
      // Attach explicitly: detached Image defaults can differ from product theme.
      img.style.cssText = `position:fixed;left:-10000px;top:0;visibility:hidden;color-scheme:${isDark ? 'dark' : 'light'}`;
      document.body.append(img);
      img.onload = () => {
        try {
          // Canvas reads the image element's computed embedding scheme. Flush
          // styles before drawing (cached SVGs can load before a layout tick).
          getComputedStyle(img).colorScheme;
          const analysis = measure(img);
          let rendered = src;
          if (/^data:image\/svg\+xml/i.test(src)) {
            const canvas = document.createElement('canvas');
            const scale = Math.min(1, 512 / Math.max(img.naturalWidth, img.naturalHeight));
            canvas.width = Math.max(1, Math.round(img.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
            canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
            rendered = canvas.toDataURL(); // Freeze the SAME theme pixels that were measured.
          }
          resolve({ src: rendered, width: img.naturalWidth, height: img.naturalHeight, ...analysis });
        } catch { resolve({ src, width: img.naturalWidth, height: img.naturalHeight }); }
        finally { clean(); }
      };
      img.onerror = () => { clean(); reject(Error('image unavailable')); };
      img.referrerPolicy = 'no-referrer'; img.src = src;
    });
  }
  async function resolve(url, pageUrl, isDark, transport, purpose = 'bookmark', options = {}) {
    const cacheOnly = Boolean(options?.cacheOnly);
    const key = JSON.stringify([url, pageUrl, isDark, purpose, cacheOnly]);
    const cached = cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.task;
    const task = (async () => {
      let result; try { result = await transport?.({ url, pageUrl, dark: isDark, purpose, cacheOnly }); } catch {}
      for (const item of result?.candidates || []) {
        if (!item.data) continue;
        try { return { ...await decode(item.data, isDark), url: item.url, colorScheme: isDark ? 'dark' : 'light' }; } catch {}
      }
      // A raw URL retry in shell chrome would use its default session and leak
      // past the page's proxy. Let the caller try another icon/placeholder.
      if (transport || cacheOnly || !url) throw Error('image unavailable');
      return { ...await decode(url, isDark), url, colorScheme: isDark ? 'dark' : 'light' };
    })();
    cache.set(key, { task, expiresAt: Date.now() + CACHE_TTL }); if (cache.size > 128) cache.delete(cache.keys().next().value);
    try { return await task; } catch (e) { if (cache.get(key)?.task === task) cache.delete(key); throw e; }
  }
  return { dark, observeTheme, measure, resolve, invalidate: () => cache.clear(), backing: '#f2f2f2' };
});
