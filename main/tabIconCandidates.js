// Keep the retry chain bounded without letting a full Chromium event crowd out
// the independent theme/touch/manifest fallbacks this module exists to expose.
const SOURCE_LIMITS = [10, 2, 4];
const MAX_TAB_ICON_CANDIDATES = SOURCE_LIMITS.reduce((sum, value) => sum + value, 0);

function mergeTabIconCandidates(eventUrls = [], themeUrls = [], discoveredUrls = []) {
  const merged = [];
  const seen = new Set();
  for (const [sourceIndex, source] of [eventUrls, themeUrls, discoveredUrls].entries()) {
    let accepted = 0;
    for (const value of source) {
      if (typeof value !== 'string' || !value || seen.has(value)) continue;
      seen.add(value); merged.push(value); accepted += 1;
      if (accepted === SOURCE_LIMITS[sourceIndex]) break;
    }
  }
  return merged;
}

module.exports = { mergeTabIconCandidates, MAX_TAB_ICON_CANDIDATES };
