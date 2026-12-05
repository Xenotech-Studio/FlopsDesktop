import React from "react";
import { Minimize2 } from "lucide-react";

export default function MinimizeWorkspaceButton({ onClick }) {
  return (
    <button
      type="button"
      className="cowriter-doc-pane-close"
      onClick={onClick}
      title="最小化工作区"
      aria-label="最小化工作区"
    >
      <Minimize2 size={16} strokeWidth={2} aria-hidden />
    </button>
  );
}
