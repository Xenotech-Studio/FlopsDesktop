import React from "react";
import { CircleHelp } from "lucide-react";

/**
 * 悬停或键盘聚焦（Tab）时展示说明，用于极简界面下的补充文案。
 */
export default function SettingsHelpHint({ label = "说明", children }) {
  return (
    <span className="settings-help-hint">
      <button type="button" className="settings-help-hint__btn" aria-label={label}>
        <CircleHelp size={14} strokeWidth={2} aria-hidden />
      </button>
      <span className="settings-help-hint__popover" role="tooltip">
        <span className="settings-help-hint__inner">{children}</span>
      </span>
    </span>
  );
}
