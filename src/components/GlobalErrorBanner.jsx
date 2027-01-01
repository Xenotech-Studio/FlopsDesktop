import React from "react";

/**
 * Top-level dismissible error/warning banner for the main desktop window.
 *
 * - Preserves `role="alert"` warning semantics and full message text.
 * - Renders a Retry button ONLY when `canRetry` is explicitly true and a real
 *   `onRetry` callback is provided (fail-closed for unknown/side-effect errors).
 * - Aligns horizontally with `.conversation-bar` via `.app-global-error-banner`
 *   styles in `src/app.css` and dark-theme tokens in `src/theme-desktop.css`.
 */
export default function GlobalErrorBanner({
  message,
  canRetry = false,
  retrying = false,
  retryLabel = "重试",
  retryingLabel = "重试中…",
  onRetry = null,
  onDismiss = null,
  dismissLabel = "关闭错误提示",
  className = "",
  dataAttributes = null,
}) {
  const text = typeof message === "string" ? message.trim() : String(message ?? "").trim();
  if (!text) return null;

  const showRetry = Boolean(canRetry && typeof onRetry === "function");
  const showDismiss = typeof onDismiss === "function";
  const mergedClassName = ["error-message", "app-global-error-banner", className]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={mergedClassName}
      role="alert"
      aria-atomic="true"
      {...(dataAttributes && typeof dataAttributes === "object" ? dataAttributes : null)}
    >
      <div className="app-global-error-banner__body" title={text}>
        <span className="app-global-error-banner__text">{text}</span>
      </div>
      {showRetry || showDismiss ? (
        <div className="app-global-error-banner__actions">
          {showRetry ? (
            <button
              type="button"
              className={`app-global-error-banner__btn app-global-error-banner__btn--retry${retrying ? " is-retrying" : ""}`}
              disabled={retrying}
              aria-busy={retrying || undefined}
              onClick={() => {
                if (!retrying) onRetry();
              }}
            >
              <svg
                className="app-global-error-banner__icon"
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <polyline points="21 3 21 9 15 9" />
              </svg>
              <span>{retrying ? retryingLabel : retryLabel}</span>
            </button>
          ) : null}
          {showDismiss ? (
            <button
              type="button"
              className="app-global-error-banner__btn app-global-error-banner__btn--close"
              aria-label={dismissLabel}
              title={dismissLabel}
              onClick={() => onDismiss()}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.3"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
