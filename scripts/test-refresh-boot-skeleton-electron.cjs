// Real ChatConversationPanel instances in an isolated Electron renderer.
// Verifies Cmd+R refresh remount boot outer skeletons across CoBrowser, CoPlanner,
// CoCoder (file & git), CoWriter (document & flowbase), unknown/default states,
// external tree visibility, exact width parity with hydrated panes, and local layout freshness.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const webpack = require("webpack");
const webpackConfig = require("../config/webpack.config");

const root = path.resolve(__dirname, "..");
const out = fs.mkdtempSync(path.join(os.tmpdir(), "flops-refresh-boot-skeleton-"));

fs.writeFileSync(
  path.join(out, "entry.jsx"),
  `
import React from "react";
import { createRoot } from "react-dom/client";
import Panel from ${JSON.stringify(path.join(root, "src/components/ChatConversationPanel.jsx"))};
import { writeCowriterDocItemSnapshot } from ${JSON.stringify(path.join(root, "src/flowdoc/cowriterDocItemSnapshot.js"))};
import { mergeCowriterLayoutUpdate } from ${JSON.stringify(path.join(root, "src/utils/bootWorkspaceLayoutHint.js"))};
${[
  "app.css",
  "flops-chat-ui/chat-ui.css",
  "cowriter-desktop.css",
  "theme-desktop.css",
  "components/conversation-sidebar.css",
]
  .map((x) => `import ${JSON.stringify(path.join(root, "src", x))};`)
  .join("\n")}

writeCowriterDocItemSnapshot("doc-flow", { type: "flowbase", name: "FlowBase Sheet", meta: {} });
writeCowriterDocItemSnapshot("doc-normal", { type: "document", name: "Normal Doc", meta: {} });

window.fetch = async (url) => {
  const raw = String(url);
  if (raw.includes("/shared_tabs")) {
    return { ok: true, json: async () => ({ tabs: [] }) };
  }
  const id = decodeURIComponent((raw.split("/item/")[1] || "").split("?")[0]);
  return {
    ok: true,
    json: async () => ({
      ok: true,
      item: { id, type: id.includes("flow") ? "flowbase" : "document", name: id, meta: {} },
      projects: [],
      sessions: [],
      items: [],
      devices: [],
    }),
  };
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

const initialLayouts = {
  cobrowser: { active_mode: "cobrowser", cobrowser: { open: true } },
  coplanner: { active_mode: "coplanner", coplanner: { project_ids: ["proj-1"], active_project_id: "proj-1" } },
  cocoderFile: {
    active_mode: "cocoder",
    cocoder: {
      project_ids: ["dev-1:/repo"],
      active_project_id: "dev-1:/repo",
      open_files: ["dev-1:/repo/index.js"],
      active_file: "dev-1:/repo/index.js",
    },
  },
  cocoderGit: {
    active_mode: "cocoder",
    cocoder: {
      project_ids: ["dev-1:/repo"],
      active_project_id: "dev-1:/repo",
      open_files: ["dev-1:/repo/index.js", "git:dev-1:/repo"],
      active_file: "git:dev-1:/repo",
    },
  },
  cowriterDoc: {
    active_mode: "cowriter",
    cowriter: { doc_ids: ["doc-normal"], active_doc_id: "doc-normal" },
  },
  cowriterFlowbase: {
    active_mode: "cowriter",
    cowriter: { doc_ids: ["doc-flow"], active_doc_id: "doc-flow" },
  },
  plainNull: null,
  plainDefault: { active_mode: "default" },
  unknownMode: { active_mode: "future_unknown_mode", cobrowser: { open: true } },
  cocoderPlaceholderOnly: { active_mode: "cocoder", cocoder: { project_ids: ["cocoder"] } },
};

const pendingResolvers = new Map();
let holdGetConversation = true;
const serverLayouts = { ...initialLayouts };
let layoutSeq = 1;

const api = {
  getConversation: (id) =>
    new Promise((resolve) => {
      const payload = {
        conversation: {
          id,
          title: id,
          messages: [{ role: "user", content: "hello" }],
          cowriter_layout: serverLayouts[id],
          cowriter_layout_seq: layoutSeq,
        },
      };
      if (!holdGetConversation) {
        resolve(payload);
        return;
      }
      pendingResolvers.set(id, () => resolve(payload));
    }),
  getComposerDraft: async () => "",
  saveComposerDraft: async () => {},
};

const session = {
  access_token: "probe",
  server_base_url: "https://probe.invalid",
  device_id: "probe-device",
  user_id: "probe-user",
};

function App() {
  const [active, setActive] = React.useState("cobrowser");
  const [nonces, setNonces] = React.useState({});
  const [layoutsById, setLayoutsById] = React.useState(() => ({ ...initialLayouts }));
  const [topBarCowriter, setTopBarCowriter] = React.useState(false);

  const onMetaUpdate = React.useCallback((id, patch) => {
    if (patch && Object.prototype.hasOwnProperty.call(patch, "cowriter_layout")) {
      setLayoutsById((prev) => ({
        ...prev,
        [id]: mergeCowriterLayoutUpdate(prev[id], patch.cowriter_layout),
      }));
    }
  }, []);

  React.useEffect(() => {
    window.__probe = {
      setHold: (v) => {
        holdGetConversation = Boolean(v);
      },
      select: (id) => {
        setActive(id);
      },
      refresh: (id) => {
        setNonces((m) => ({ ...m, [id]: (m[id] || 0) + 1 }));
      },
      resolveGet: (id) => {
        const fn = pendingResolvers.get(id);
        if (!fn) return false;
        pendingResolvers.delete(id);
        fn();
        return true;
      },
      hasPendingGet: (id) => pendingResolvers.has(id),
      applyLocalLayoutPatch: async (id, body) => {
        const res = await window.flopsCore.patchCowriterLayout({ ...body, conversation_id: id });
        if (res?.cowriter_layout) {
          serverLayouts[id] = res.cowriter_layout;
          layoutSeq = Number(res.cowriter_layout_seq) || layoutSeq + 1;
          onMetaUpdate(id, { cowriter_layout: res.cowriter_layout });
        }
        return res;
      },
      getTopBarCowriter: () => topBarCowriter,
    };
  }, [onMetaUpdate, topBarCowriter]);

  return (
    <div className="app app-content" style={{ height: "100vh" }}>
      <div
        className={"chat-tab-layout" + (topBarCowriter ? " chat-tab-layout--cowriter" : "")}
        style={{ height: "100%", display: "flex", flexDirection: "column" }}
      >
        <div
          data-active-panel={active}
          style={{ display: "flex", flex: 1, minHeight: 0, flexDirection: "column" }}
        >
          <Panel
            key={active + ":" + (nonces[active] || 0)}
            panelId={active}
            isActive
            initialCowriterLayout={layoutsById[active]}
            onConversationMetaUpdate={onMetaUpdate}
            onActivePanelCowriterChange={setTopBarCowriter}
            session={session}
            coreApi={api}
            effectiveModelOptions={[]}
            selectedModel="test"
            selectedModelLabel="Test"
            showTokenUsageInChat={false}
            onError={console.error}
          />
        </div>
      </div>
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
  path.join(__dirname, "fixtures/refresh-boot-skeleton-electron.cjs"),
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
