import React from "react";
import { LS_KEYS, lsSet } from "../lib/localSettings.js";
import { trackpadTabSwipeSupported, useTrackpadTabSwipeEnabled } from "./useTrackpadTabSwipe.js";

export default function TrackpadTabSwipeSettings() {
  const enabled = useTrackpadTabSwipeEnabled();
  if (!trackpadTabSwipeSupported()) return null;
  return (
    <section className="settings-card">
      <h2 className="settings-card-title">实验性功能</h2>
      <label className="startup-toggle-row">
        <span className="startup-toggle-label">触控板横滑切换标签</span>
        <input
          type="checkbox"
          checked={enabled}
          onChange={event => lsSet(LS_KEYS.trackpadTabSwipeV1, event.target.checked)}
        />
      </label>
    </section>
  );
}
