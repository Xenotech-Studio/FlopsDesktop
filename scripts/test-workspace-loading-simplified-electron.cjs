// Verifies that collaboration panes keep ONLY the top-level outer boot skeleton
// (ChatSkeleton during conversation bootLoading) and do NOT draw inner mini-skeletons
// (.workspace-loading or CoCoder ::after placeholders), letting original loading texts
// appear immediately without extra delay or skeleton->text flicker.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const webpack = require("webpack");
const webpackConfig = require("../config/webpack.config");

const root = path.resolve(__dirname, "..");
const out = fs.mkdtempSync(path.join(os.tmpdir(), "flops-workspace-loading-simplified-"));

fs.writeFileSync(
  path.join(out, "entry.jsx"),
  `
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import CoplannerPane from ${JSON.stringify(path.join(root, "src/components/CoplannerPane.jsx"))};
import CobrowserPane from ${JSON.stringify(path.join(root, "src/components/CobrowserPane.jsx"))};
import { setFlowtaskSession } from ${JSON.stringify(path.join(root, "src/flowtaskCoreInit.js"))};
${[
  "app.css",
  "flops-chat-ui/chat-ui.css",
  "cowriter-desktop.css",
  "theme-desktop.css",
]
  .map((x) => `import ${JSON.stringify(path.join(root, "src", x))};`)
  .join("\n")}

let resolveProjects = null;
let failSharedTabs = false;
let resolveSharedTabs = null;
let remoteOnlyDevices = true;

window.fetch = (url) => {
  const raw = String(url);
  if (raw.includes("/projects")) {
    return new Promise((resolve) => {
      resolveProjects = (projects) =>
        resolve({ ok: true, json: async () => ({ projects }) });
    });
  }
  if (raw.includes("/shared_tabs")) {
    return new Promise((resolve, reject) => {
      resolveSharedTabs = () => {
        if (failSharedTabs) {
          reject(new Error("network failed"));
        } else {
          resolve({ ok: true, json: async () => ({ tabs: [], shared_tabs: [] }) });
        }
      };
    });
  }
  if (raw.includes("/api/cobrowser/exec")) {
    return new Promise(() => {});
  }
  if (raw.includes("/api/cobrowser/windows")) {
    return Promise.resolve({
      ok: true,
      json: async () => ({
        ok: true,
        windows: remoteOnlyDevices
          ? [{ window_id: "win-r1", executor_id: "remote-dev", url: "https://example.com", title: "Remote Tab", updated_at: Date.now() }]
          : [],
      }),
    });
  }
  if (raw.includes("devices")) {
    return Promise.resolve({
      ok: true,
      json: async () => ({
        ok: true,
        devices: remoteOnlyDevices
          ? [{ device_id: "remote-dev", name: "Remote Mac", online: true, capabilities: { cobrowser: true } }]
          : [{ device_id: "local-dev", name: "Local Mac", online: true, capabilities: { cobrowser: true } }],
      }),
    });
  }
  if (raw.includes("/tasks")) {
    return new Promise(() => {});
  }
  return Promise.resolve({
    ok: true,
    json: async () => ({ ok: true, projects: [], tasks: [], items: [], devices: [] }),
  });
};

window.WebSocket = class {
  static OPEN = 1;
  constructor() {
    this.readyState = 1;
    queueMicrotask(() => this.onopen?.());
  }
  addEventListener() {}
  removeEventListener() {}
  send() {}
  close() {
    this.readyState = 3;
  }
};

const session = {
  user_id: "user-test-1",
  device_id: "local-dev",
  access_token: "tok-test",
  server_base_url: "http://127.0.0.1:1",
};
setFlowtaskSession(session);

function App() {
  const [mode, setMode] = useState("coplanner-picker");
  const [browserDevice, setBrowserDevice] = useState("remote-dev");
  const [convId, setConvId] = useState("conv-remote");

  useEffect(() => {
    window.__probe = {
      setMode,
      setBrowserDevice,
      setConvId,
      resolveProjects: (list) => {
        const fn = resolveProjects;
        resolveProjects = null;
        fn?.(list || []);
      },
      setFailSharedTabs: (v) => {
        failSharedTabs = Boolean(v);
      },
      setRemoteOnlyDevices: (v) => {
        remoteOnlyDevices = Boolean(v);
      },
      resolveSharedTabs: () => {
        const fn = resolveSharedTabs;
        resolveSharedTabs = null;
        fn?.();
      },
    };
  }, []);

  return (
    <div className="app app-content" style={{ height: "100vh", display: "flex" }}>
      {mode === "coplanner-picker" ? (
        <div className="cowriter-doc-pane-shell" style={{ width: 900, height: "100%" }}>
          <CoplannerPane
            openProjectIds={[]}
            activeProjectId={null}
            onSelectProject={() => {}}
            onCloseProject={() => {}}
            onMinimizePane={() => {}}
            layoutMode="coplanner"
            onSelectLayoutMode={() => {}}
            activeLayoutModes={["coplanner"]}
            session={session}
            userId="user-test-1"
            conversationId="conv-planner"
            paneActive
          />
        </div>
      ) : null}

      {mode === "cobrowser" ? (
        <div className="cowriter-doc-pane-shell" style={{ width: 900, height: "100%" }}>
          <CobrowserPane
            key={convId + ":" + browserDevice}
            conversationId={convId}
            session={session}
            paneActive
            onMinimizePane={() => {}}
            layoutMode="cobrowser"
            onSelectLayoutMode={() => {}}
            activeLayoutModes={["cobrowser"]}
          />
        </div>
      ) : null}

      {mode === "cocoder-hint" ? (
        <div className="left-pane-cocoder" style={{ width: 640, height: "100%" }}>
          <div className="cocoder-view-body">
            <div className="cocoder-view-hint">
              <span className="cocoder-add-spin" />
              <span>正在读取文件…</span>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

createRoot(document.getElementById("root")).render(<App />);
`,
);

fs.writeFileSync(
  path.join(out, "index.html"),
  '<!doctype html><meta charset="utf-8"><style>html,body,#root{margin:0;width:100%;height:100%;overflow:hidden}</style><div id="root"></div><script src="bundle.js"></script>',
);

fs.copyFileSync(
  path.join(__dirname, "fixtures/workspace-loading-simplified-electron.cjs"),
  path.join(out, "electron.cjs"),
);

webpack(
  {
    ...webpackConfig,
    mode: "development",
    devtool: false,
    entry: path.join(out, "entry.jsx"),
    output: { path: out, filename: "bundle.js" },
    plugins: [],
    optimization: { minimize: false },
  },
  (error, stats) => {
    if (error || stats.hasErrors()) {
      console.error(error || stats.toString({ all: false, errors: true }));
      process.exitCode = 1;
      return;
    }
    const result = spawnSync(
      path.join(root, "node_modules/.bin/electron"),
      [path.join(out, "electron.cjs"), `--user-data-dir=${path.join(out, "profile")}`, `--probe-root=${root}`],
      { stdio: "inherit" },
    );
    fs.rmSync(out, { recursive: true, force: true });
    process.exitCode = result.status ?? 1;
  },
);
