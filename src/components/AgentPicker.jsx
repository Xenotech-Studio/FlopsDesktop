import React, { useEffect } from "react";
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
  useEscClaim(isOpen && !readOnly);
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
        <span className="model-value chat-agent-readonly-label">{displayLabel}</span>
      </div>
    );
  }

  return (
    <div className="agent-picker-row">
      <div className="model-select-wrap" ref={menuRef}>
        <button
          type="button"
          className="model-trigger"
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
          <div className="model-menu" role="listbox" aria-label="选择助手">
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
