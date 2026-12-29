import React, { useEffect, useLayoutEffect, useRef } from "react";
import { useEscClaim } from "../lib/escClaimRegistry.js";

/**
 * 与 ModelPicker 共用 composer 区样式：选择 agent；已建对话的确认与落库由对话面板处理。
 */
export default function AgentPicker({
  menuRef,
  isOpen,
  onOpenChange,
  readOnly,
  displayLabel,
  options,
  selectedAgentId,
  onSelect,
}) {
  const listRef = useRef(null);
  useEscClaim(isOpen && !readOnly);
  useLayoutEffect(() => {
    const menu = listRef.current;
    if (!isOpen || readOnly || !menu) return undefined;
    const clamp = () => {
      menu.style.transform = "";
      const bounds = menu.getBoundingClientRect();
      const shift = bounds.left < 8 ? 8 - bounds.left
        : bounds.right > window.innerWidth - 8 ? window.innerWidth - 8 - bounds.right : 0;
      const rounded = Math.round(shift);
      menu.style.transform = rounded ? `translateX(${rounded}px)` : "";
    };
    clamp();
    window.addEventListener("resize", clamp);
    return () => window.removeEventListener("resize", clamp);
  }, [isOpen, readOnly, options]);
  useEffect(() => {
    if (!isOpen || readOnly) return undefined;
    const onKeyDown = (event) => {
      if (event.key === "Escape") onOpenChange(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isOpen, readOnly, onOpenChange]);

  if (readOnly) {
    return (
      <div className="agent-picker-row">
        <span className="model-value chat-agent-readonly-label" title={displayLabel || undefined}>
          {displayLabel}
        </span>
      </div>
    );
  }

  return (
    <div className="agent-picker-row">
      <div className="model-select-wrap" ref={menuRef}>
        <button
          type="button"
          className="model-trigger"
          title={displayLabel || undefined}
          onClick={() => onOpenChange(!isOpen)}
          aria-haspopup="listbox"
          aria-expanded={isOpen}
        >
          <span className="model-value">{displayLabel}</span>
          <svg
            viewBox="0 0 12 12"
            className={`model-chevron${isOpen ? " is-open" : ""}`}
            aria-hidden="true"
          >
            <path d="M2.25 4.25L6 8L9.75 4.25" />
          </svg>
        </button>
        {isOpen ? (
          <div ref={listRef} className="model-menu" role="listbox" aria-label="选择助手">
            {options.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`model-option${selectedAgentId === opt.value ? " is-selected" : ""}`}
                onClick={() => onSelect(opt.value)}
              >
                <span className="model-option-label">{opt.label}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
