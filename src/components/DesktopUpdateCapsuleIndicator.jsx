import React from "react";
import ModelTooltip from "./ModelTooltip.jsx";
import "./unified-nav-focus.css";
import "./DesktopUpdateCapsuleIndicator.css";

const RING_RADIUS = 14;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function formatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return "";
  if (num >= 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  if (num >= 1024) return `${Math.round(num / 1024)} KB`;
  return `${Math.round(num)} B`;
}

function clampPercent(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, num));
}

export function buildDesktopUpdateDisplay(updateState) {
  if (!updateState || typeof updateState !== "object") return null;
  const status = String(updateState.status || "idle");
  const version = String(
    updateState.downloadedVersion ||
      updateState.availableVersion ||
      updateState.targetVersion ||
      "",
  ).trim();
  const versionLabel = version ? `v${version}` : "新版本";
  const progress = updateState.progress && typeof updateState.progress === "object"
    ? updateState.progress
    : { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 };
  const percent = clampPercent(progress.percent);
  const roundedPercent = Math.round(percent);

  if (status === "available" || status === "downloading") {
    const lines = [
      status === "available" && roundedPercent === 0
        ? `发现更新 ${versionLabel}，正在准备下载…`
        : `正在下载更新 ${versionLabel} · ${roundedPercent}%`,
    ];
    const totalStr = formatBytes(progress.total);
    const transferredStr = formatBytes(progress.transferred);
    if (totalStr && transferredStr) {
      lines.push(`${transferredStr} / ${totalStr}`);
    }
    return {
      mode: "downloading",
      status,
      version,
      percent,
      roundedPercent,
      // Keep a small visible arc once download has started so 0% doesn't look frozen.
      visualPercent: Math.max(6, percent),
      tooltip: lines.join("\n"),
    };
  }

  if (status === "downloaded") {
    const installing = updateState.installing === true;
    const tooltip = installing
      ? `正在重启并升级到 ${versionLabel}…`
      : `新版本 ${versionLabel} 已下载完成\n点击重启并升级`;
    return {
      mode: "ready",
      status,
      version,
      percent: 100,
      roundedPercent: 100,
      visualPercent: 100,
      installing,
      tooltip,
    };
  }

  if (status === "error" && version) {
    const errMsg = String(updateState.error || "").trim();
    const lines = [`更新 ${versionLabel} 下载失败`];
    if (errMsg) lines.push(errMsg);
    lines.push("点击重试");
    return {
      mode: "error",
      status,
      version,
      percent: 0,
      roundedPercent: 0,
      visualPercent: 0,
      tooltip: lines.join("\n"),
    };
  }

  return null;
}

function DownArrowIcon() {
  return (
    <svg
      className="desktop-update-ring__arrow desktop-update-ring__arrow--down"
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 3.2v8.6" />
      <path d="M4.6 8.6L8 12l3.4-3.4" />
    </svg>
  );
}

function UpArrowIcon() {
  return (
    <svg
      className="desktop-update-ring__arrow desktop-update-ring__arrow--up"
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 12.8V4.2" />
      <path d="M4.6 7.4L8 4l3.4 3.4" />
    </svg>
  );
}

export default function DesktopUpdateCapsuleIndicator({
  updateState,
  onInstallUpdate,
  onRetryUpdate,
}) {
  const display = buildDesktopUpdateDisplay(updateState);
  if (!display) return null;

  const arcLength = (display.visualPercent / 100) * RING_CIRCUMFERENCE;

  if (display.mode === "downloading") {
    return (
      <ModelTooltip text={display.tooltip}>
        <span
          className="desktop-update-ring is-downloading"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={display.roundedPercent}
          aria-label={display.tooltip}
          tabIndex={0}
          data-update-status={display.status}
          data-update-version={display.version || undefined}
        >
          <svg
            className="desktop-update-ring__svg"
            viewBox="0 0 32 32"
            width="32"
            height="32"
            aria-hidden="true"
          >
            <circle
              className="desktop-update-ring__track"
              cx="16"
              cy="16"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="2.1"
            />
            <circle
              className="desktop-update-ring__arc"
              cx="16"
              cy="16"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="2.1"
              strokeLinecap="round"
              strokeDasharray={`${arcLength} ${RING_CIRCUMFERENCE}`}
              transform="rotate(-90 16 16)"
            />
          </svg>
          <DownArrowIcon />
        </span>
      </ModelTooltip>
    );
  }

  if (display.mode === "ready") {
    const handleInstallClick = () => {
      if (display.installing) return;
      if (typeof onInstallUpdate === "function") onInstallUpdate();
    };
    return (
      <ModelTooltip text={display.tooltip}>
        <button
          type="button"
          className={`desktop-update-ring is-ready${display.installing ? " is-installing" : ""}`}
          onClick={handleInstallClick}
          aria-disabled={display.installing || undefined}
          aria-label={display.tooltip}
          data-update-status="downloaded"
          data-update-version={display.version || undefined}
          data-installing={display.installing ? "true" : "false"}
        >
          <svg
            className="desktop-update-ring__svg"
            viewBox="0 0 32 32"
            width="32"
            height="32"
            aria-hidden="true"
          >
            <circle
              className="desktop-update-ring__arc desktop-update-ring__arc--full"
              cx="16"
              cy="16"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="2.1"
            />
          </svg>
          <UpArrowIcon />
        </button>
      </ModelTooltip>
    );
  }

  const handleRetryClick = () => {
    if (typeof onRetryUpdate === "function") onRetryUpdate();
  };

  return (
    <ModelTooltip text={display.tooltip}>
      <button
        type="button"
        className="desktop-update-ring is-error"
        onClick={handleRetryClick}
        aria-label={display.tooltip}
        data-update-status="error"
        data-update-version={display.version || undefined}
      >
        <svg
          className="desktop-update-ring__svg"
          viewBox="0 0 32 32"
          width="32"
          height="32"
          aria-hidden="true"
        >
          <circle
            className="desktop-update-ring__track"
            cx="16"
            cy="16"
            r={RING_RADIUS}
            fill="none"
            strokeWidth="2.1"
          />
        </svg>
        <DownArrowIcon />
        <span className="desktop-update-ring__badge" aria-hidden="true">!</span>
      </button>
    </ModelTooltip>
  );
}
