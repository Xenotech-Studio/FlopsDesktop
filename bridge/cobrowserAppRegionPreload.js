// Prevent untrusted CoBrowser webpages from declaring native window drag regions
// (-webkit-app-region / app-region) inside frameless/hiddenInset host windows.
// User-origin CSS with `initial !important` bypasses strict page CSP, overrides
// author `!important` rules, and causes Blink to emit 0 DraggableRegion rects.
const { webFrame } = require('electron');
if (
  process.isMainFrame &&
  (process.argv.includes('--flops-cobrowser') || process.argv.includes('--flops-cobrowser-dialogs')) &&
  typeof webFrame?.insertCSS === 'function'
) {
  try {
    webFrame.insertCSS(
      '*, *::before, *::after { -webkit-app-region: initial !important; app-region: initial !important; }',
      { cssOrigin: 'user' },
    );
  } catch {}
}
