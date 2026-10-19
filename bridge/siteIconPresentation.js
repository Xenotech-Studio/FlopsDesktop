// One decoder/presentation policy for React chrome and the file:// newtab page.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.siteIconPresentation = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const cache = new Map();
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
    let transparent = 0, edge = 0, weight = 0, brightness = 0;
    for (let i = 0; i < 1024; i++) {
      const a = pixels[i * 4 + 3] / 255, x = i % 32, y = Math.floor(i / 32);
      if (a < 0.2) { transparent++; if (x === 0 || x === 31 || y === 0 || y === 31) edge++; }
      if (a >= 0.2) { weight += a; brightness += a * (0.2126 * pixels[i*4] + 0.7152 * pixels[i*4+1] + 0.0722 * pixels[i*4+2]) / 255; }
    }
    const luminance = weight ? brightness / weight : 1;
    return { transparent: transparent / 1024 >= 0.2 || edge / 124 >= 0.5, luminance,
      needsBacking: weight > 0 && (transparent / 1024 >= 0.2 || edge / 124 >= 0.5) && luminance < 0.42 };
  }
  async function decode(src) {
    return new Promise((resolve, reject) => {
      const img = new Image(), timer = setTimeout(() => reject(Error('image timeout')), 4500);
      img.onload = () => { clearTimeout(timer); let analysis = {}; try { analysis = measure(img); } catch {} resolve({ src, width: img.naturalWidth, height: img.naturalHeight, ...analysis }); };
      img.onerror = () => { clearTimeout(timer); reject(Error('image unavailable')); };
      img.referrerPolicy = 'no-referrer'; img.src = src;
    });
  }
  async function resolve(url, pageUrl, isDark, transport) {
    const key = JSON.stringify([url, pageUrl, isDark]);
    if (cache.has(key)) return cache.get(key);
    const task = (async () => {
      let result; try { result = await transport?.({ url, pageUrl, dark: isDark }); } catch {}
      for (const item of result?.candidates || []) {
        if (!item.data) continue;
        try { return { ...await decode(item.data), url: item.url }; } catch {}
      }
      return { ...await decode(url), url }; // original loading/fallback remains available offline
    })();
    cache.set(key, task); if (cache.size > 128) cache.delete(cache.keys().next().value);
    try { return await task; } catch (e) { cache.delete(key); throw e; }
  }
  return { dark, observeTheme, measure, resolve, invalidate: () => cache.clear(), backing: '#f2f2f2' };
});
