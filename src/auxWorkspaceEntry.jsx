import React from "react";
import { createRoot } from "react-dom/client";
import "./app.css";
import "./flops-chat-ui/chat-ui.css";
import "./cowriter-desktop.css";
import "./theme-desktop.css";
import "./motion-preference.css";
import { installDesktopMotionRuntime, readInitialMotionMode } from "./lib/motionPreferenceRuntime.mjs";
import { installClientCompat } from "./lib/clientCompat.js";
import { installDownloadInterceptor } from "./lib/installDownloadInterceptor.js";
import AuxWorkspaceWindowRoot from "./components/AuxWorkspaceWindowRoot.jsx";

class AuxWorkspaceErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error) {
    try {
      console.error("[aux-workspace] render error:", error?.name || "", error?.message || error, error?.stack || "");
    } catch (_e) {}
  }
  render() {
    if (this.state.hasError) {
      return (
        <div
          className="aux-empty-state"
          role="alert"
          style={{ position: "fixed", inset: 0, display: "grid", placeItems: "center" }}
        >
          <div className="aux-empty-card">
            <div className="aux-empty-title">辅助窗口渲染异常</div>
            <p className="aux-empty-desc">请关闭此窗口，页面将安全收回主窗口。</p>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

installClientCompat();
installDownloadInterceptor();
const auxMotionRuntime = installDesktopMotionRuntime(window, readInitialMotionMode(window.flopsAuxWindow));
window.flopsAuxWindow?.onMotionPreferenceChanged?.((payload) => {
  if (payload && typeof payload.motionPreference === "string") {
    auxMotionRuntime?.applyRemoteMode(payload.motionPreference, { seq: payload.seq });
  }
});

const root = createRoot(document.getElementById("root"));
root.render(
  <AuxWorkspaceErrorBoundary>
    <AuxWorkspaceWindowRoot
      loadMultiKindHosts={() => import("./components/AuxMultiKindHosts.jsx")}
    />
  </AuxWorkspaceErrorBoundary>,
);
