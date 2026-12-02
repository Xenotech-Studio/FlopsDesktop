const { canonicalDataIcon } = require('./iconDataUrl');

// Electron supplies URLs, not dimensions. Decode using the page's session,
// in an isolated world so website JS cannot replace Image or Promise.
async function inspectFavicons(wc, urls) {
  const candidates = [...new Set(urls.filter(url => {
    if (canonicalDataIcon(url)) return true;
    try { return ['https:', 'http:'].includes(new URL(url).protocol); } catch { return false; }
  }))].slice(0, 12);
  return wc.executeJavaScriptInIsolatedWorld(998, [{ code: `
    (() => {
    const links = [...document.querySelectorAll('link[rel~="icon"][href]')];
    // Detect prefers-color-scheme icon media immediately in the same isolated
    // DOM read so themeScoped never races with preload's debounced pageIcons IPC.
    const hasSchemeMedia = links.some(x => /prefers-color-scheme/i.test(x.media || ''));
    // Chromium already matched media and observes website JS href changes.
    // DOM is a fallback only, never a replacement for event candidates.
    const supplied = ${JSON.stringify(candidates)};
    const urls = supplied.length ? supplied : [...new Set(links.filter(x => !x.media || matchMedia(x.media).matches).map(x => x.href))].filter(x => /^https?:/.test(x) || x.startsWith('data:image/')).slice(0, 12);
    return Promise.all(urls.map(url => new Promise(resolve => {
      const image = new Image(); let done = false;
      const finish = size => { if (done) return; done = true; clearTimeout(timer); image.onload = image.onerror = null; resolve({url, size}); };
      const timer = setTimeout(() => finish(0), 2500);
      image.onload = () => finish(image.naturalWidth * image.naturalHeight);
      image.onerror = () => finish(0); image.src = url;
    // A dimension timeout/CSP restriction is not evidence that Chromium's URL
    // is invalid. Keep undecoded candidates last; trusted UI owns final fallback.
    }))).then(items => ({ urls: items.sort((a,b) => b.size-a.size).map(x => x.url), hasSchemeMedia }));
    })()
  ` }]);
}

async function rankedFavicons(wc, urls) {
  const result = await inspectFavicons(wc, urls);
  return result.urls;
}

module.exports = { rankedFavicons, inspectFavicons };
