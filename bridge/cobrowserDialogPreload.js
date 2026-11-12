// Electron replaces prompt in the main/preload worlds with a throwing stub.
// A dedicated Blink world retains the real synchronous API. Return its bound
// function through the documented completion callback and contextBridge; the
// Promise returned by executeJavaScriptInIsolatedWorld is never a dialog result.
const { contextBridge, webFrame } = require('electron');
if (process.argv.includes('--flops-cobrowser-dialogs') && process.isMainFrame) {
  let nativePrompt, failure;
  void webFrame.executeJavaScriptInIsolatedWorld(1002, [{ code: 'window.prompt.bind(window)' }], false,
    (value, error) => { nativePrompt = value; failure = error; }).catch(() => {});
  // Electron 45 uses EvaluationTiming::kSynchronous here. Fail visibly if a
  // future runtime changes that contract; do not install an asynchronous API.
  if (failure || typeof nativePrompt !== 'function') throw Error('Flops native prompt initialization failed');
  contextBridge.executeInMainWorld({
    func: prompt => { Object.defineProperty(window, 'prompt', { configurable: true, writable: true, enumerable: true, value: prompt }); },
    args: [nativePrompt],
  });
}
