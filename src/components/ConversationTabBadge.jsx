import React from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from 'lucide-react';

const DIRECTION_ARROWS = {
  left: ArrowLeft,
  right: ArrowRight,
  up: ArrowUp,
  down: ArrowDown,
};

export default function ConversationTabBadge({ number, label, direction, dataAttributes }) {
  const primary = label != null && label !== '' ? label : number;
  if (primary == null && !direction) return null;
  const Arrow = direction ? DIRECTION_ARROWS[direction] || ArrowRight : null;
  return (
    <span
      className="conversation-tab-cmd-badge"
      aria-hidden="true"
      data-direction={direction}
      {...dataAttributes}
    >
      {primary != null ? <span>{primary}</span> : null}
      {Arrow ? <span className="conversation-tab-cmd-arrow"><Arrow size={10} strokeWidth={2.5} /></span> : null}
    </span>
  );
}
