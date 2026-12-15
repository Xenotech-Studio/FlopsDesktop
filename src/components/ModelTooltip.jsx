import React, { cloneElement, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import './ModelCapabilityIcons.css';

/** Shared model-detail portal: above the anchor when possible, clamped inside the viewport. */
export default function ModelTooltip({ text, children }) {
  const anchor = useRef(null);
  const tip = useRef(null);
  const id = useId();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [position, setPosition] = useState(null);
  const open = hovered || focused;
  useLayoutEffect(() => {
    if (!open || !anchor.current || !tip.current) return undefined;
    const place = () => {
      const a = anchor.current.getBoundingClientRect();
      const t = tip.current.getBoundingClientRect();
      const margin = 8;
      const left = Math.max(margin, Math.min(a.left + a.width / 2 - t.width / 2, window.innerWidth - t.width - margin));
      const above = a.top - t.height - 6;
      const top = Math.max(margin, Math.min(above >= margin ? above : a.bottom + 6, window.innerHeight - t.height - margin));
      setPosition({ left, top });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    observer?.observe(tip.current);
    observer?.observe(anchor.current);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      observer?.disconnect();
    };
  }, [open, text]);
  return <>
    {cloneElement(children, {
      ref: anchor,
      tabIndex: children.props.tabIndex ?? 0,
      'aria-describedby': open ? id : undefined,
      onMouseEnter: () => setHovered(true),
      onMouseLeave: () => setHovered(false),
      onFocus: () => setFocused(true),
      onBlur: () => setFocused(false),
      onKeyDown: (event) => {
        if (open && event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          setHovered(false);
          setFocused(false);
        }
      },
    })}
    {open && typeof document !== 'undefined' ? createPortal(
      <div ref={tip} id={id} role="tooltip" className="desktop-capability-tooltip"
        style={{ left: position?.left ?? 0, top: position?.top ?? 0, transform: 'none', visibility: position ? 'visible' : 'hidden' }}>
        {text}
      </div>, document.body,
    ) : null}
  </>;
}
