import React from "react";
import "./WorkspaceLoading.css";

export default function WorkspaceLoading({ variant, label }) {
  return (
    <div className={`workspace-loading workspace-loading--${variant}`} role="status" aria-label={label}>
      <div className="workspace-loading__shape" aria-hidden="true">
        <span />
        <span />
        <span />
      </div>
    </div>
  );
}
