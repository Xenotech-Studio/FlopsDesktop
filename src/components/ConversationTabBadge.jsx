import React from 'react';
import { ArrowLeft, ArrowRight } from 'lucide-react';

export default function ConversationTabBadge({ number, direction }) {
  if (number == null && !direction) return null;
  const Arrow = direction === 'left' ? ArrowLeft : ArrowRight;
  return (
    <span className="conversation-tab-cmd-badge" aria-hidden="true" data-direction={direction}>
      {number != null ? <span>{number}</span> : null}
      {direction ? <span className="conversation-tab-cmd-arrow"><Arrow size={10} strokeWidth={2.5} /></span> : null}
    </span>
  );
}
