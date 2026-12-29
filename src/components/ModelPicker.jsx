import React, { useEffect, useLayoutEffect, useRef } from "react";
import { useEscClaim } from "../lib/escClaimRegistry.js";

import ModelCapabilityIcons from "./ModelCapabilityIcons.jsx";

import { marketIdOf } from "../utils/models.js";

export default function ModelPicker({
  menuRef,
  isOpen,
  onOpenChange,
  selectedModel,
  selectedModelLabel,
  options,
  modelPriceReference = {},
  modelCapabilitiesMap = {},
  modelThinkingStrengthsMap = {},
  compactCapabilities = true,
  showCapabilities = true,
  disabled = false,
  id,
  describedBy,
  showModelPriceInDropdown,
  onSelect,
  extraClassName = "",
}) {
  const localMenuRef = useRef(null);
  const pickerRef = menuRef || localMenuRef;
  const triggerRef = useRef(null);
  const listRef = useRef(null);
  useLayoutEffect(() => {
    const menu = listRef.current;
    if (!isOpen || !menu) return undefined;
    // 设置页与窄对话栏里的菜单可能比触发按钮宽；把左右边缘限制在视口内。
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
  }, [isOpen, options]);
  useEscClaim(isOpen);
  useEffect(() => {
    if (disabled && isOpen) onOpenChange(false);
  }, [disabled, isOpen, onOpenChange]);
  useEffect(() => {
    if (!isOpen) return undefined;
    const onPointerDown = (event) => {
      if (!pickerRef.current?.contains(event.target)) onOpenChange(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [isOpen, onOpenChange, pickerRef]);
  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (event) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      onOpenChange(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onOpenChange]);

  const handleKeyDown = (event) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    if (!isOpen) {
      onOpenChange(true);
      requestAnimationFrame(() => {
        const rows = pickerRef.current?.querySelectorAll('[role="option"]');
        rows?.[event.key === "ArrowUp" || event.key === "End" ? rows.length - 1 : 0]?.focus();
      });
      return;
    }
    const rows = Array.from(pickerRef.current?.querySelectorAll('[role="option"]') || []);
    const current = rows.indexOf(document.activeElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
      : (current + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
    rows[next]?.focus();
  };
  const rowClassName = `model-row${extraClassName ? ` ${extraClassName}` : ""}`;
  return (
    <div className={rowClassName}>
      <div className="model-select-wrap" ref={pickerRef} onKeyDown={handleKeyDown}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) onOpenChange(false);
        }}>
        <button
          ref={triggerRef}
          id={id}
          aria-describedby={describedBy}
          disabled={disabled}
          type="button"
          className="model-trigger"
          title={selectedModelLabel || undefined}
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
        {isOpen && !disabled ? (
          <div ref={listRef} className="model-menu" role="listbox" aria-label="选择模型">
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
                  className={`model-option desktop-capability-option${selectedModel === model.value ? " is-selected" : ""}${priceLine ? " has-price" : ""}`}
                  role="option"
                  aria-selected={selectedModel === model.value}
                  onClick={() => {
                    onSelect(model.value);
                    onOpenChange(false);
                    triggerRef.current?.focus();
                  }}
                >
                  <span className="model-option-label">{model.label}</span>
                  {showCapabilities ? <ModelCapabilityIcons
                    capabilities={modelCapabilitiesMap?.[marketIdOf(model.value)]}
                    supportedThinkingStrengths={modelThinkingStrengthsMap?.[marketIdOf(model.value)]}
                    size={compactCapabilities ? 12 : 14}
                    compact={compactCapabilities}
                  /> : null}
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
