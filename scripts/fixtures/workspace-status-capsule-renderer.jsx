import React, { useCallback, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "../../src/app.css";
import "../../src/theme-desktop.css";
import { CapsuleScrollOverflow } from "../../src/components/ReplyRecommendations.jsx";
import {
  TaskStatusCapsules,
  useStatusCapsuleMotion,
  WorkspaceStatusCapsule,
} from "../../src/components/ConversationStatusCapsules.jsx";

const INITIAL_OPEN_TABS = {
  coplanner: { ids: ["proj-1", "proj-2"], activeId: "proj-2" },
  cowriter: { ids: ["doc-1", "doc-2"], activeId: "doc-2" },
  cocoder: { ids: ["dev1:/repo"], activeId: "dev1:/repo", openFiles: ["a.js", "b.js"], activeFile: "b.js" },
  cobrowser: { open: true, tabs: ["tab-1", "tab-2"], activeTab: "tab-2" },
};

function cloneTabs(src) {
  return JSON.parse(JSON.stringify(src));
}

function Harness() {
  const [theme, setTheme] = useState("dark");
  const [chatLayoutMode, setChatLayoutMode] = useState("cowriter");
  const [workspaceMinimized, setWorkspaceMinimized] = useState(true);
  const [retainedMode, setRetainedMode] = useState("cowriter");
  const [scrollHidden, setScrollHidden] = useState(false);
  const [narrowWidth, setNarrowWidth] = useState(null);
  const [withTasks, setWithTasks] = useState(false);
  const [openTabs, setOpenTabs] = useState(() => cloneTabs(INITIAL_OPEN_TABS));
  const [activeModes, setActiveModes] = useState(["coplanner", "cowriter", "cocoder", "cobrowser"]);
  const [track, setTrack] = useState(null);
  const logRef = useRef([]);
  const patchCallsRef = useRef([]);

  useStatusCapsuleMotion(track);

  React.useLayoutEffect(() => {
    if (theme === "dark") document.documentElement.setAttribute("data-theme", "dark");
    else document.documentElement.removeAttribute("data-theme");
  }, [theme]);

  const workspaceRestoreMode = useMemo(() => {
    const preferred = activeModes.includes(retainedMode) ? retainedMode : chatLayoutMode;
    return activeModes.includes(preferred) ? preferred : activeModes[0];
  }, [activeModes, retainedMode, chatLayoutMode]);

  const switchLeftPaneMode = useCallback((next) => {
    if (!["cowriter", "coplanner", "cocoder", "cobrowser"].includes(next)) return;
    logRef.current.push({ type: "switch", mode: next });
    patchCallsRef.current.push({ layout_mode: next, mode_only: true });
    setWorkspaceMinimized(false);
    setRetainedMode(null);
    setChatLayoutMode((prev) => (prev === next ? prev : next));
  }, []);

  const minimizeWorkspace = useCallback((overrideMode) => {
    const modeToRetain = overrideMode || chatLayoutMode;
    setChatLayoutMode(modeToRetain);
    setRetainedMode(modeToRetain);
    setWorkspaceMinimized(true);
  }, [chatLayoutMode]);

  const taskEntries = useMemo(() => (withTasks ? [
    { deviceId: "local", task: { task_id: "t1", status: "running", label: "Running build task alpha" } },
    { deviceId: "local", task: { task_id: "t2", status: "running", label: "Indexing repository files" } },
    { deviceId: "local", task: { task_id: "t3", status: "running", label: "Verifying snapshot outputs" } },
  ] : []), [withTasks]);

  window.__capsuleHarness = {
    setTheme,
    setScrollHidden,
    setNarrowWidth,
    setWithTasks,
    setActiveModes,
    minimizeWorkspace,
    resetLogs: () => {
      logRef.current = [];
      patchCallsRef.current = [];
    },
    getState: () => ({
      theme,
      chatLayoutMode,
      workspaceMinimized,
      retainedMode,
      workspaceRestoreMode,
      activeModes,
      openTabs,
      logs: logRef.current.slice(),
      patchCalls: patchCallsRef.current.slice(),
    }),
  };

  return (
    <div
      className="chat-body-main"
      style={{
        position: "relative",
        width: narrowWidth ? `${narrowWidth}px` : "480px",
        height: "140px",
        background: "var(--dt-bg, var(--color-bg, #ffffff))",
        margin: "0 auto",
        overflow: "hidden",
      }}
    >
      <div
        className="conversation-status-capsules"
        role="group"
        aria-label="对话状态快捷入口"
        data-workspace-expanded={!workspaceMinimized}
        data-scroll-hidden={scrollHidden}
        inert={scrollHidden || undefined}
      >
        <div className="conversation-status-capsule-track" ref={setTrack}>
          {workspaceMinimized ? (
            <WorkspaceStatusCapsule
              modes={activeModes}
              restoreMode={workspaceRestoreMode}
              onRestore={switchLeftPaneMode}
            />
          ) : null}
          <div className="conversation-status-tasks">
            <TaskStatusCapsules entries={taskEntries} openTask={() => {}} visible={!scrollHidden} />
          </div>
        </div>
        <CapsuleScrollOverflow />
      </div>
      <div
        id="workspace-indicator"
        style={{
          position: "absolute",
          left: "16px",
          bottom: "16px",
          fontSize: "12px",
          color: "var(--dt-text-dim, #525252)",
          fontFamily: "ui-monospace, SF Mono, Menlo, monospace",
        }}
      >
        {workspaceMinimized ? `minimized (restore=${workspaceRestoreMode})` : `expanded (${chatLayoutMode})`}
      </div>
    </div>
  );
}

const mount = document.getElementById("root");
createRoot(mount).render(<Harness />);
