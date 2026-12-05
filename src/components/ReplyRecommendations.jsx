import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { attachCapsuleHorizontalScroll } from '../lib/capsuleHorizontalScroll.mjs';
import './ReplyRecommendations.css';

export const ENTRANCE_ANIMATION_NAME = 'reply-recommendations-enter-transform';
export const ENTRANCE_FALLBACK_MS = 650;

export function prefersReducedMotion() {
  return Boolean(
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)')?.matches,
  );
}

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

export function CapsuleScrollOverflow() {
  return (
    <div className="capsule-scroll-overflow" aria-hidden="true">
      <span data-side="left" hidden />
      <span data-side="right" hidden />
    </div>
  );
}

export default function ReplyRecommendations({
  options,
  onSelect,
  selected,
  collapsed = false,
  generating = false,
}) {
  const groupRef = useRef(null);
  const prevModeRef = useRef(null);
  const shownSignatureRef = useRef('');
  const [entering, setEntering] = useState(false);

  const hasOptions = Boolean(options?.length);
  const showPlaceholder = !hasOptions && Boolean(generating);
  const mode = hasOptions ? 'options' : (showPlaceholder ? 'generating' : 'idle');
  const optionsSignature = hasOptions ? options.join('\0') : '';
  const contentSignature = hasOptions
    ? optionsSignature
    : (showPlaceholder ? '__generating__' : '');

  useEffect(() => {
    if (!collapsed) return;
    const container = groupRef.current;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (container && active && container.contains(active) && typeof active.blur === 'function') {
      active.blur();
    }
  }, [collapsed]);

  const hasContent = Boolean(contentSignature);
  useLayoutEffect(() => {
    if (!hasContent || !groupRef.current) return undefined;
    return attachCapsuleHorizontalScroll(groupRef.current, ".reply-recommendations__option");
  }, [hasContent]);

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

  useLayoutEffect(() => {
    const prevMode = prevModeRef.current;
    prevModeRef.current = mode;

    if (mode === 'generating') {
      // Clear previous signature so settled pills after a new generation always animate in.
      shownSignatureRef.current = '';
      setEntering(false);
      return;
    }

    if (mode !== 'options') {
      setEntering(false);
      return;
    }

    const isNewOptions = optionsSignature !== shownSignatureRef.current;
    const isFirstAppearance = prevMode !== 'options' && isNewOptions;
    shownSignatureRef.current = optionsSignature;

    if (collapsed) {
      // Never force reveal or trigger entrance while user has scrolled recommendations away.
      setEntering(false);
      return;
    }

    if (isFirstAppearance && !prefersReducedMotion()) {
      setEntering(true);
    }
  }, [mode, optionsSignature, collapsed]);

  useEffect(() => {
    if (!entering || typeof setTimeout !== 'function' || typeof clearTimeout !== 'function') {
      return undefined;
    }
    const timer = setTimeout(() => {
      setEntering(false);
    }, ENTRANCE_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [entering]);

  const handleAnimationEnd = event => {
    if (
      event.target === event.currentTarget &&
      event.animationName === ENTRANCE_ANIMATION_NAME
    ) {
      setEntering(false);
    }
  };

  if (!hasOptions && !showPlaceholder) return null;
  return (
    <div className="capsule-scroll-frame reply-recommendations-frame">
      <div
        ref={groupRef}
        className="reply-recommendations"
        role="group"
        aria-label="推荐回复"
        aria-hidden={collapsed ? 'true' : undefined}
        data-scroll-hidden={collapsed ? 'true' : 'false'}
        data-generating={showPlaceholder ? 'true' : 'false'}
        data-entering={entering && !collapsed ? 'true' : 'false'}
        onAnimationEnd={handleAnimationEnd}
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
      <CapsuleScrollOverflow />
    </div>
  );
}
