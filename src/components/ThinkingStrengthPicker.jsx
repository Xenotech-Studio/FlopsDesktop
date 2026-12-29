import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { SPEED_MODES } from "../hooks/useSpeedPreference.js";

/**
 * 思考强度 & 速度偏好选择器：复用 ModelPicker 的视觉模式（trigger + popup menu）。
 * - 思考强度：仅在该模型支持 ≥1 个有粒度的强度档（adaptive / low / medium / high / xhigh / max）时展示；
 * - 速度偏好：依据当前账号+完整模型目录（model_speed_modes）在底部展示独立区，默认标准，
 *   目录字段缺失、未读完或不支持时保留旧面板；仅支持速度无思考选项时也可从同一入口打开；
 *   原选档位失效时回退标准并提示。
 */

const STRENGTH_LABELS = {
  adaptive: "自动",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
  disabled: "关",
  enabled: "开",
};

const STRENGTH_DESCRIPTIONS = {
  adaptive: "模型自决思考量",
  minimal: "极少量思考",
  low: "少量思考",
  medium: "中等思考",
  high: "深度思考",
  xhigh: "更深入思考",
  max: "最高强度思考",
  disabled: "不思考",
  enabled: "开启思考",
};

const SPEED_LABELS = {
  standard: "标准",
  fast: "Fast",
  ultrafast: "Ultrafast",
};

const SPEED_DESCRIPTIONS = {
  standard: "默认速度",
  fast: "更快响应",
  ultrafast: "极速响应",
};

/** 仅保留有意义、可选择的强度档；过滤掉 "always-on (不可关)" 这种纯展示标签。 */
const KNOWN_STRENGTHS = ["adaptive", "minimal", "low", "medium", "high", "xhigh", "max", "disabled"];
/** 显示阈值：至少要有一个"有粒度的"强度档（adaptive 或 minimal/low/medium/high/xhigh/max）。
 *  Qwen3 / DeepSeek 这种只有 enabled/disabled 的开关型不显示——server 自动决策已经足够。 */
const GRANULAR_STRENGTHS = ["adaptive", "minimal", "low", "medium", "high", "xhigh", "max"];

function filterStrengthOptions(options) {
  if (!Array.isArray(options)) return [];
  return KNOWN_STRENGTHS.filter((s) => options.includes(s));
}

function filterSpeedOptions(speedOptions) {
  if (!Array.isArray(speedOptions)) return [];
  return SPEED_MODES.filter((mode) => speedOptions.includes(mode));
}

export default function ThinkingStrengthPicker({
  options,
  value,
  onChange,
  speedOptions,
  speedValue = null,
  onSpeedChange,
  speedFallbackFrom = null,
  extraClassName = "",
}) {
  const [isOpen, setIsOpen] = useState(false);
  const menuRef = useRef(null);
  const popupRef = useRef(null);
  const filteredOptions = filterStrengthOptions(options);
  const hasGranular =
    Array.isArray(options) && options.some((s) => GRANULAR_STRENGTHS.includes(s));
  const hasThinking = hasGranular && filteredOptions.length > 0;
  const filteredSpeedOptions = filterSpeedOptions(speedOptions);
  const hasSpeed = filteredSpeedOptions.length > 0;
  const activeSpeed =
    speedValue && filteredSpeedOptions.includes(speedValue) ? speedValue : null;
  const fallbackLabel =
    speedFallbackFrom === "fast" || speedFallbackFrom === "ultrafast"
      ? SPEED_LABELS[speedFallbackFrom]
      : "";
  const hasFallback = Boolean(fallbackLabel);

  useEscClaim(isOpen);
  useEffect(() => {
    if (!isOpen) return undefined;
    const onDocMouseDown = (e) => {
      if (menuRef.current && menuRef.current.contains(e.target)) return;
      setIsOpen(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") setIsOpen(false);
    };
    document.addEventListener("mousedown", onDocMouseDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocMouseDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [isOpen]);

  useLayoutEffect(() => {
    const menu = popupRef.current;
    if (!isOpen || !menu) return undefined;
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
  }, [isOpen, hasThinking, filteredSpeedOptions.length, hasFallback]);

  const rowClassName = `model-row${extraClassName ? ` ${extraClassName}` : ""}`;

  if (!hasThinking && !hasSpeed) {
    if (!hasFallback) return null;
    return (
      <div className={rowClassName}>
        <span
          className="speed-fallback-hint"
          role="status"
          data-speed-fallback={speedFallbackFrom}
          title={`原 ${fallbackLabel} 档当前不可用，已回退标准速度`}
        >
          <span>原 {fallbackLabel} 已回退标准</span>
          {typeof onSpeedChange === "function" ? (
            <button
              type="button"
              className="speed-fallback-hint__dismiss"
              aria-label="关闭速度回退提示"
              onClick={() => onSpeedChange(null)}
            >
              ×
            </button>
          ) : null}
        </span>
      </div>
    );
  }

  const currentLabel = STRENGTH_LABELS[value] || "自动";
  const currentSpeedLabel = activeSpeed ? SPEED_LABELS[activeSpeed] : SPEED_LABELS.standard;
  const triggerText = hasThinking
    ? activeSpeed
      ? `思考·${currentLabel} · ${currentSpeedLabel}`
      : `思考·${currentLabel}`
    : `速度·${currentSpeedLabel}`;
  const triggerTitle =
    hasThinking && hasSpeed
      ? `思考强度：${currentLabel} · 速度偏好：${currentSpeedLabel}`
      : hasThinking
        ? `思考强度：${currentLabel}`
        : `速度偏好：${currentSpeedLabel}`;
  const menuAriaLabel =
    hasThinking && hasSpeed
      ? "选择思考强度与速度偏好"
      : hasThinking
        ? "选择思考强度"
        : "选择速度偏好";
  const showSpeedSection = hasSpeed || hasFallback;
  const speedChoices = hasSpeed ? [null, ...filteredSpeedOptions] : [];

  return (
    <div className={rowClassName}>
      <div className="model-select-wrap" ref={menuRef}>
        <button
          type="button"
          className="model-trigger"
          onClick={() => setIsOpen((s) => !s)}
          aria-haspopup="listbox"
          aria-expanded={isOpen}
          title={triggerTitle}
        >
          <span className="model-value">{triggerText}</span>
          <svg
            viewBox="0 0 12 12"
            className={`model-chevron${isOpen ? " is-open" : ""}`}
            aria-hidden="true"
          >
            <path d="M2.25 4.25L6 8L9.75 4.25" />
          </svg>
        </button>
        {isOpen ? (
          <div ref={popupRef} className="model-menu thinking-strength-menu" role="listbox" aria-label={menuAriaLabel}>
            {hasThinking ? (
              <div className="thinking-strength-menu__section" role="group" aria-label="思考强度">
                {showSpeedSection ? (
                  <div className="thinking-strength-menu__section-title">思考强度</div>
                ) : null}
                {filteredOptions.map((s) => (
                  <button
                    type="button"
                    key={s}
                    role="option"
                    aria-selected={s === value}
                    className={`model-option${s === value ? " is-selected" : ""}`}
                    onClick={() => {
                      onChange?.(s);
                      setIsOpen(false);
                    }}
                  >
                    <span className="model-option-label">{STRENGTH_LABELS[s] || s}</span>
                    <span className="model-option-sub">{STRENGTH_DESCRIPTIONS[s] || ""}</span>
                  </button>
                ))}
              </div>
            ) : null}
            {hasThinking && showSpeedSection ? (
              <div className="thinking-strength-menu__divider" role="separator" />
            ) : null}
            {showSpeedSection ? (
              <div
                className="thinking-strength-menu__section thinking-strength-menu__section--speed"
                role="group"
                aria-label="速度偏好"
              >
                <div className="thinking-strength-menu__section-title">速度偏好</div>
                {hasFallback ? (
                  <div className="thinking-strength-menu__fallback" role="status">
                    <span>原 {fallbackLabel} 档当前不可用，已回退标准</span>
                    {!hasSpeed && typeof onSpeedChange === "function" ? (
                      <button
                        type="button"
                        className="thinking-strength-menu__fallback-ack"
                        onClick={() => {
                          onSpeedChange(null);
                          setIsOpen(false);
                        }}
                      >
                        知道了
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {speedChoices.map((mode) => {
                  const key = mode || "standard";
                  const isSelected = mode === null ? !activeSpeed : mode === activeSpeed;
                  return (
                    <button
                      type="button"
                      key={key}
                      role="option"
                      aria-selected={isSelected}
                      data-speed-option={key}
                      className={`model-option${isSelected ? " is-selected" : ""}`}
                      onClick={() => {
                        onSpeedChange?.(mode);
                        setIsOpen(false);
                      }}
                    >
                      <span className="model-option-label">{SPEED_LABELS[key] || key}</span>
                      <span className="model-option-sub">{SPEED_DESCRIPTIONS[key] || ""}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      {hasFallback ? (
        <span
          className="speed-fallback-hint"
          role="status"
          data-speed-fallback={speedFallbackFrom}
          title={`原 ${fallbackLabel} 档当前不可用，已回退标准速度`}
        >
          <span>原 {fallbackLabel} 已回退标准</span>
          {typeof onSpeedChange === "function" ? (
            <button
              type="button"
              className="speed-fallback-hint__dismiss"
              aria-label="关闭速度回退提示"
              onClick={() => onSpeedChange(null)}
            >
              ×
            </button>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}
