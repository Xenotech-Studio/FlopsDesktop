import React from "react";
import { createRoot } from "react-dom/client";
import "./motion-preference.css";
import CobrowserChromeRoot from "./components/CobrowserChromeRoot.jsx";
import { installDesktopMotionRuntime, readInitialMotionMode } from "./lib/motionPreferenceRuntime.mjs";

const chromeMotionRuntime = installDesktopMotionRuntime(window, readInitialMotionMode(window.flopsCore));
window.flopsCore?.onMotionPreferenceChanged?.((payload) => {
  if (payload && typeof payload.motionPreference === "string") {
    chromeMotionRuntime?.applyRemoteMode(payload.motionPreference, { seq: payload.seq });
  }
});

// Keep html[data-theme] in sync with Chromium's nativeTheme.themeSource so
// self-styled panels (CobrowserSettingsModal, data/history/permissions) match
// light/dark appearance without loading the main app's global stylesheets.
try {
  const mql = window.matchMedia?.("(prefers-color-scheme: dark)");
  const applyTheme = () => {
    document.documentElement.dataset.theme = mql?.matches ? "dark" : "light";
  };
  applyTheme();
  mql?.addEventListener?.("change", applyTheme);
} catch (_e) {}

class ChromeErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error) {
    try {
      console.error("[cobrowser-chrome] render error:", error);
    } catch (_e) {}
  }
  render() {
    if (this.state.hasError) {
      return (
        <div
          style={{ position: "fixed", inset: 0, background: "transparent" }}
          onMouseDown={() => {
            this.setState({ hasError: false });
            try {
              window.cobrowserChrome?.dismiss?.();
            } catch (_e) {}
          }}
        />
      );
    }
    return this.props.children;
  }
}

const root = createRoot(document.getElementById("root"));
root.render(
  <ChromeErrorBoundary>
    <CobrowserChromeRoot />
  </ChromeErrorBoundary>,
);
