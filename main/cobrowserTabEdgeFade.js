'use strict';

const FADE = 18;
function contentEdgeMask(left, right, viewportLeft, viewportRight, clippedLeft, clippedRight) {
  if ((!clippedLeft || left >= viewportLeft + FADE) &&
      (!clippedRight || right <= viewportRight - FADE)) return 'none';
  const start = clippedLeft ? viewportLeft - left : -100000;
  const end = clippedRight ? viewportRight - left : 100000;
  return `linear-gradient(to right, transparent ${start}px, #000 ${start + FADE}px, #000 ${end - FADE}px, transparent ${end}px)`;
}

// Mask only foreground children, never the tab's selected surface/border/glow.
// No overlay or hit target is introduced. Scroll updates run synchronously so
// trackpad movement cannot leave the fade attached to yesterday's viewport.
function observeTabEdgeFade(scroll) {
  const track = scroll.querySelector('.cobrowser-tabs-track');
  const measure = () => {
    const viewport = scroll.getBoundingClientRect();
    const clippedLeft = scroll.scrollLeft > 1;
    const clippedRight = scroll.scrollWidth - scroll.clientWidth - scroll.scrollLeft > 1;
    const values = [...scroll.querySelectorAll('.browser-tab > *')].map(el => {
      const r = el.getBoundingClientRect();
      return [el, contentEdgeMask(r.left, r.right, viewport.left, viewport.right, clippedLeft, clippedRight)];
    });
    for (const [el, mask] of values) {
      if (el.style.getPropertyValue('--cobrowser-tab-content-mask') !== mask)
        el.style.setProperty('--cobrowser-tab-content-mask', mask);
    }
  };
  const resize = new ResizeObserver(measure);
  const observe = () => {
    resize.disconnect(); resize.observe(scroll);
    if (track) resize.observe(track);
    for (const tab of scroll.querySelectorAll('.browser-tab')) resize.observe(tab);
    measure();
  };
  const mutation = new MutationObserver(observe);
  if (track) mutation.observe(track, { childList: true, subtree: true, characterData: true });
  scroll.addEventListener('scroll', measure, { passive: true });
  observe();
  return () => { resize.disconnect(); mutation.disconnect(); scroll.removeEventListener('scroll', measure); };
}

module.exports = { contentEdgeMask, observeTabEdgeFade };
