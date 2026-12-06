import React from "react";
import { LS_KEYS, lsSet } from "../lib/localSettings.js";
import { trackpadTabSwipeSupported, useTrackpadTabSwipeEnabled } from "./useTrackpadTabSwipe.js";

export default function TrackpadTabSwipeSettings() {
  const enabled = useTrackpadTabSwipeEnabled();
  if (!trackpadTabSwipeSupported()) return null;
  return (
    <section className="settings-card">
      <div className="settings-card-head">
        <h2 className="settings-card-title">实验性交互</h2>
        <span className="settings-scope-badge settings-scope-badge--desktop">仅桌面</span>
      </div>
      <p className="settings-card-desc">
        仅在支持原生滚动桥接的 macOS 触控板上生效，用于快速在桌面多标签页间横向切换。
      </p>
      <label className="settings-toggle-row">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => lsSet(LS_KEYS.trackpadTabSwipeV1, event.target.checked)}
        />
        <span>触控板横滑切换对话</span>
      </label>
    </section>
  );
}
