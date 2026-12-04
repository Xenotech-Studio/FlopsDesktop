import React, { useEffect, useLayoutEffect, useRef } from 'react';
import './ReplyRecommendations.css';

/**
 * Compute the horizontal center (px relative to container left edge) of the
 * currently visible pill items inside `.reply-recommendations`, using
 * transform-invariant layout metrics (`offsetLeft`, `offsetWidth`, `scrollLeft`, `clientWidth`).
 */
export function computeVisibleGroupCenterX(items, { scrollLeft = 0, clientWidth = 0 } = {}) {
  if (!Number.isFinite(clientWidth) || clientWidth <= 0 || !items?.length) return null;
  const safeScrollLeft = Number.isFinite(scrollLeft) ? scrollLeft : 0;
  let minLeft = Infinity;
  let maxRight = -Infinity;
  for (const item of items) {
    const left = Number(item?.offsetLeft);
    const width = Number(item?.offsetWidth);
    if (!Number.isFinite(left) || !Number.isFinite(width) || width <= 0) continue;
    const visLeft = Math.max(0, left - safeScrollLeft);
    const visRight = Math.min(clientWidth, left + width - safeScrollLeft);
    if (visRight <= visLeft) continue;
    if (visLeft < minLeft) minLeft = visLeft;
    if (visRight > maxRight) maxRight = visRight;
  }
  if (!Number.isFinite(minLeft) || !Number.isFinite(maxRight) || maxRight <= minLeft) return null;
  return Math.round(((minLeft + maxRight) / 2) * 100) / 100;
}

export default function ReplyRecommendations({
  options,
  onSelect,
  selected,
  collapsed = false,
  generating = false,
}) {
  const groupRef = useRef(null);
  const hasOptions = Boolean(options?.length);
  const showPlaceholder = !hasOptions && Boolean(generating);
  const contentSignature = hasOptions
    ? options.join('\0')
    : (showPlaceholder ? '__generating__' : '');

  useEffect(() => {
    if (!collapsed) return;
    const container = groupRef.current;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (container && active && container.contains(active) && typeof active.blur === 'function') {
      active.blur();
    }
  }, [collapsed]);

  useLayoutEffect(() => {
    const container = groupRef.current;
    if (!container || !contentSignature) return undefined;

    const syncTransformOrigin = () => {
      const items = container.querySelectorAll?.('.reply-recommendations__option');
      if (!items?.length) return;
      const centerX = computeVisibleGroupCenterX(items, {
        scrollLeft: container.scrollLeft,
        clientWidth: container.clientWidth,
      });
      if (centerX !== null) {
        container.style?.setProperty?.('--reply-origin-x', `${centerX}px`);
      } else {
        container.style?.removeProperty?.('--reply-origin-x');
      }
    };

    syncTransformOrigin();
    container.addEventListener?.('scroll', syncTransformOrigin, { passive: true });
    let observer = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(syncTransformOrigin);
      observer.observe(container);
      const items = container.querySelectorAll?.('.reply-recommendations__option') || [];
      for (const item of items) observer.observe(item);
    }
    return () => {
      container.removeEventListener?.('scroll', syncTransformOrigin);
      observer?.disconnect();
    };
  }, [contentSignature]);

  if (!hasOptions && !showPlaceholder) return null;
  return (
    <div
      ref={groupRef}
      className="reply-recommendations"
      role="group"
      aria-label="推荐回复"
      aria-hidden={collapsed ? 'true' : undefined}
      data-scroll-hidden={collapsed ? 'true' : 'false'}
      data-generating={showPlaceholder ? 'true' : 'false'}
    >
      {hasOptions ? (
        options.map(option => (
          <button
            className="reply-recommendations__option"
            key={option}
            type="button"
            tabIndex={collapsed ? -1 : undefined}
            aria-pressed={selected === option}
            onMouseDown={event => event.preventDefault()}
            onClick={() => {
              if (!collapsed) onSelect(option);
            }}
          >
            {option}
          </button>
        ))
      ) : (
        <span
          className="reply-recommendations__option reply-recommendations__option--placeholder"
          role="status"
          aria-live="polite"
          aria-label="正在生成推荐回复"
        >
          <span className="reply-recommendations__dots" aria-hidden="true">
            <span className="reply-recommendations__dot" />
            <span className="reply-recommendations__dot" />
            <span className="reply-recommendations__dot" />
          </span>
        </span>
      )}
    </div>
  );
}
