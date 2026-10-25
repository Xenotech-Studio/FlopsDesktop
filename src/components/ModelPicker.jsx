import React, { useEffect } from "react";
import { useEscClaim } from "../lib/escClaimRegistry.js";

import { marketIdOf } from "../utils/models.js";

export default function ModelPicker({
  menuRef,
  isOpen,
  onOpenChange,
  selectedModel,
  selectedModelLabel,
  options,
  modelPriceReference,
  showModelPriceInDropdown,
  onSelect,
  extraClassName = "",
}) {
  useEscClaim(isOpen);
  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (event) => {
      if (event.key === "Escape") onOpenChange(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onOpenChange]);

  const rowClassName = `model-row${extraClassName ? ` ${extraClassName}` : ""}`;
  return (
    <div className={rowClassName}>
      <div className="model-select-wrap" ref={menuRef}>
        <button
          type="button"
          className="model-trigger"
          onClick={() => onOpenChange(!isOpen)}
          aria-haspopup="listbox"
          aria-expanded={isOpen}
        >
          <span className="model-value">{selectedModelLabel}</span>
          <svg
            viewBox="0 0 12 12"
            className={`model-chevron${isOpen ? " is-open" : ""}`}
            aria-hidden="true"
          >
            <path d="M2.25 4.25L6 8L9.75 4.25" />
          </svg>
        </button>
        {isOpen ? (
          <div className="model-menu" role="listbox" aria-label="选择模型">
            {options.map((model) => {
              const priceRef = modelPriceReference[marketIdOf(model.value)];
              const priceLine =
                showModelPriceInDropdown && priceRef !== undefined
                  ? priceRef === 0
                    ? "免费"
                    : typeof priceRef === "object" && priceRef != null
                      ? `入 $${priceRef.input} · 出 $${priceRef.output} /M`
                      : null
                  : null;
              return (
                <button
                  key={model.value}
                  type="button"
                  className={`model-option${selectedModel === model.value ? " is-selected" : ""}${priceLine ? " has-price" : ""}`}
                  onClick={() => onSelect(model.value)}
                >
                  <span className="model-option-label">{model.label}</span>
                  {priceLine ? (
                    <span className="model-option-price">{priceLine}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
}
