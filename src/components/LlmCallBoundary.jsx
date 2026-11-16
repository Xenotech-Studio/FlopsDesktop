import React from 'react';
import './LlmCallBoundary.css';

export default function LlmCallBoundary({ identity, onDetails, onContextMenu }) {
  if (!identity) return null;
  const label = identity.confirmed ? `调用 ${identity.step}` : identity.streaming ? '调用片段 · 流式' : '历史片段 · 归属未确认';
  return <div className="llm-call-boundary" data-call-id={identity.id} onContextMenu={onContextMenu}>
    <span>{label}</span>
    <span className="llm-call-boundary-line" />
    {onDetails ? <button type="button" onClick={onDetails} aria-label={`${label}，查看详情`}>查看详情</button> : null}
  </div>;
}
