import React, { useEffect } from "react";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";

export default function WelcomeDialog({
  open,
  onClose,
  kind,
  prevVersion,
  displayVersion,
  appVersion,
  fromDoubleClick,
  changelogByVersion,
}) {
  useEscClaim(open);
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      onClose?.();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);
  if (!open) return null;
  const changelog =
    changelogByVersion[displayVersion || appVersion] ||
    (kind === "upgrade" && changelogByVersion[appVersion]);
  return (
    <div
      className="welcome-dialog-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="welcome-dialog-title"
    >
      <div className="welcome-dialog-backdrop" {...backdropDismiss(onClose)} />
      <div className="welcome-dialog-card">
        <h2 id="welcome-dialog-title" className="welcome-dialog-title">
          {kind === "upgrade"
            ? prevVersion
              ? "欢迎使用 Flops 新版本 !"
              : "欢迎使用 Flops !"
            : "版本已切换"}
        </h2>
        <p className="welcome-dialog-message">
          {fromDoubleClick
            ? `Flops Desktop v${displayVersion || appVersion}`
            : kind === "upgrade"
              ? prevVersion
                ? `已从 v${prevVersion} 升级至 v${appVersion}`
                : `Flops Desktop v${appVersion}`
              : `当前运行版本为 v${appVersion}（上次为 v${prevVersion}）`}
        </p>
        {changelog ? (
          <div className="welcome-dialog-changelog">
            <div className="welcome-dialog-changelog-title">
              What&apos;s new in {displayVersion || appVersion}
            </div>
            <ul className="changelog-changes">
              {(changelog.changes || []).map((line, i) => (
                <li key={i} className="changelog-change-item">
                  {line}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="welcome-dialog-actions">
          <button
            type="button"
            className="btn btn-primary welcome-dialog-btn"
            onClick={onClose}
          >
            确定
          </button>
        </div>
      </div>
    </div>
  );
}
