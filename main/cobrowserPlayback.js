// Electron lacks Chrome's MediaLoadDeferrer. Keep resource loading alive, but
// defer first playback until this document is actually presented to a viewer.
// Rendering leases (agent read/screenshot) deliberately do NOT release this gate.
const RELEASE_PLAYBACK_JS = "globalThis.__flopsReleasePlayback?.(); void 0";
const DEFER_PLAYBACK_JS = `(() => {
  if (globalThis.__flopsReleasePlayback) return;
  const proto = HTMLMediaElement.prototype;
  const play = proto.play, pause = proto.pause, load = proto.load;
  let released = false;
  const pending = new Map();
  function cancel(media) {
    const item = pending.get(media);
    pending.delete(media);
    if (item) for (const request of item) request.reject(new DOMException('Playback cancelled', 'AbortError'));
  }
  function deferredPlay() {
    if (released || navigator.userActivation.isActive) return play.call(this);
    // Preserve the native receiver check; do not turn illegal invocation into
    // an indefinitely pending promise.
    if (!(this instanceof HTMLMediaElement)) return play.call(this);
    return new Promise((resolve, reject) => {
      if (!pending.has(this)) pending.set(this, []);
      pending.get(this).push({resolve, reject});
    });
  }
  function deferredPause() { cancel(this); return pause.call(this); }
  function deferredLoad() { cancel(this); return load.call(this); }
  // Attribute autoplay does not call the JS play method. Stop it before time
  // advances, retaining only the intent to resume on first presentation.
  function onPlay(event) {
    const media = event.target;
    if (released || navigator.userActivation.isActive || !(media instanceof HTMLMediaElement)) return;
    if (!pending.has(media)) pending.set(media, []);
    pause.call(media);
  }
  proto.play = deferredPlay; proto.pause = deferredPause; proto.load = deferredLoad;
  document.addEventListener('play', onPlay, true);
  globalThis.__flopsReleasePlayback = () => {
    if (released) return;
    released = true;
    if (proto.play === deferredPlay) proto.play = play;
    if (proto.pause === deferredPause) proto.pause = pause;
    if (proto.load === deferredLoad) proto.load = load;
    document.removeEventListener('play', onPlay, true);
    for (const [media, requests] of pending) {
      play.call(media).then(() => requests.forEach(r => r.resolve()), error => requests.forEach(r => r.reject(error)));
    }
    pending.clear();
    delete globalThis.__flopsReleasePlayback;
  };
})()`;

module.exports = { DEFER_PLAYBACK_JS, RELEASE_PLAYBACK_JS };
