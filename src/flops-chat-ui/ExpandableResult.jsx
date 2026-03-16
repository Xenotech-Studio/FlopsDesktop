import React, { useState } from "react";

export default function ExpandableResult({
  text,
  maxLines = 3,
  forceExpanded = false,
  suppressToggle = false,
}) {
  const [expanded, setExpanded] = useState(false);
  const lineCount = String(text || "").split("\n").length;
  const shouldCollapse =
    !forceExpanded && (lineCount > maxLines || String(text || "").length > 220);
  const isCollapsed = shouldCollapse && !expanded;
  const showToggle = shouldCollapse && !suppressToggle;

  return (
    <div className="expandable-result">
      <div className={`expandable-result-text${isCollapsed ? " is-collapsed" : ""}`}>
        {text}
      </div>
      {showToggle ? (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="expandable-toggle"
        >
          {expanded ? "收起" : "展开"}
        </button>
      ) : null}
    </div>
  );
}
