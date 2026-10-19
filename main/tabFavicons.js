// Electron supplies URLs, not dimensions. Decode using the page's session,
// in an isolated world so website JS cannot replace Image or Promise.
async function rankedFavicons(wc, urls) {
  const candidates = [...new Set(urls.filter(url => {
    try { return ['https:', 'http:'].includes(new URL(url).protocol); } catch { return false; }
  }))].slice(0, 12);
  if (!candidates.length) return [];
  return wc.executeJavaScriptInIsolatedWorld(998, [{ code: `
    (() => {
    const links = [...document.querySelectorAll('link[rel~="icon"][href]')];
    const dark = new Set(links.filter(x => /prefers-color-scheme\\s*:\\s*dark/i.test(x.media)).map(x => x.href));
    const defaults = links.filter(x => !dark.has(x.href)).map(x => x.href);
    const urls = [...new Set([...${JSON.stringify(candidates)}, ...(dark.size ? defaults : [])])].filter(x => /^https?:/.test(x) && !dark.has(x)).slice(0, 12);
    return Promise.all(urls.map(url => new Promise(resolve => {
      const image = new Image(); let done = false;
      const finish = size => { if (done) return; done = true; clearTimeout(timer); image.onload = image.onerror = null; resolve({url, size}); };
      const timer = setTimeout(() => finish(0), 2500);
      image.onload = () => finish(image.naturalWidth * image.naturalHeight);
      image.onerror = () => finish(0); image.src = url;
    }))).then(items => items.filter(x => x.size > 0).sort((a,b) => b.size-a.size).map(x => x.url));
    })()
  ` }]);
}
module.exports = { rankedFavicons };
