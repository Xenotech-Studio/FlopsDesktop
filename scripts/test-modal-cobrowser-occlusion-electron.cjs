// Real ChatTab + ChatConversationPanel + CobrowserPane + ConversationHeaderMenu +
// ConversationDiagModal + BranchConfirmModal + RenameConversationModal + ConfirmDialog
// inside an isolated headless Electron renderer (own --user-data-dir, show: false).
//
// Verifies:
//   1. Opening ConversationDiagModal ("复制诊断资料发给开发者") via delayed pointerdown->click
//      yields CoBrowser with viewportStill, hides native WebContentsView, renders above still,
//      and restores live WebContentsView immediately on close (without reloading webpage).
//   2. Opening BranchConfirmModal ("在新对话续聊") via delayed pointerdown->click
//      yields CoBrowser with viewportStill, hides native WebContentsView, renders above still,
//      stays yielded while busy/forking, and restores on cancel (or stays hidden for old conv on switch).
//   3. Conversation switching while a modal is open keeps the newly active conversation's CoBrowser
//      yielded until the modal closes, then restores only the active conversation.
//   4. Multi-modal stacking (diag + branch + existing ConfirmDialog/claim) keeps CoBrowser yielded
//      until ALL overlapping modals close; closing one does not prematurely restore.
//   5. Existing modals (RenameConversationModal, ConfirmDialog) and CobrowserPrivatePane occlusion
//      subscriber have zero regressions.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const webpack = require("webpack");
const webpackConfig = require("../config/webpack.config");

const root = path.resolve(__dirname, "..");
const out = fs.mkdtempSync(path.join(os.tmpdir(), "flops-modal-cobrowser-occlusion-"));

fs.writeFileSync(
  path.join(out, "entry.jsx"),
  `
import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import ChatTab from ${JSON.stringify(path.join(root, "src/components/ChatTab.jsx"))};
import ConfirmDialog from ${JSON.stringify(path.join(root, "src/components/ConfirmDialog.jsx"))};
import {
  acquireBrowserOcclusion,
  dumpBrowserOcclusion,
  isBrowserOccluded,
  useIsBrowserOccluded,
} from ${JSON.stringify(path.join(root, "src/lib/browserOcclusionRegistry.js"))};
${[
  "app.css",
  "flops-chat-ui/chat-ui.css",
  "cowriter-desktop.css",
  "theme-desktop.css",
  "components/conversation-sidebar.css",
]
  .map((x) => `import ${JSON.stringify(path.join(root, "src", x))};`)
  .join("\n")}

window.fetch = async (url) => {
  const raw = String(url);
  if (raw.includes("/shared_tabs")) {
    return { ok: true, json: async () => ({ tabs: [], shared_tabs: [] }) };
  }
  return {
    ok: true,
    json: async () => ({
      ok: true,
      projects: [],
      sessions: [],
      items: [],
      devices: [{ device_id: "local-dev", name: "Local Mac", online: true }],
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

const session = {
  user_id: "user-test-1",
  device_id: "local-dev",
  access_token: "tok-test",
  server_base_url: "http://127.0.0.1:1",
};

const baseConvs = [
  {
    id: "conv-a",
    title: "Conversation A",
    message_count: 12,
    updated_at: "2026-12-07T00:00:00Z",
    cowriter_layout: { active_mode: "cobrowser", cobrowser: { open: true } },
  },
  {
    id: "conv-b",
    title: "Conversation B",
    message_count: 5,
    updated_at: "2026-12-07T00:01:00Z",
    cowriter_layout: { active_mode: "cobrowser", cobrowser: { open: true } },
  },
];

let pendingContinueResolve = null;

const coreApi = {
  getConversation: async (id) => ({
    conversation: {
      id,
      title: id === "conv-a" ? "Conversation A" : id === "conv-b" ? "Conversation B" : "Forked Conversation",
      messages: [{ role: "user", content: "hello from " + id }],
      cowriter_layout: id === "conv-forked"
        ? { active_mode: "default" }
        : { active_mode: "cobrowser", cobrowser: { open: true } },
      cowriter_layout_seq: 1,
    },
  }),
  getConversationKConv: async ({ conversation_id }) => ({
    conversation_id,
    k_conv_b64: "",
  }),
  continueConversation: ({ conversation_id }) =>
    new Promise((resolve) => {
      pendingContinueResolve = () =>
        resolve({
          conversation: {
            id: "conv-forked",
            title: "Fork of " + conversation_id,
            updated_at: "2026-12-07T00:05:00Z",
          },
        });
    }),
  patchCowriterLayout: async () => ({ ok: true, cowriter_layout_seq: 2 }),
  setConversationTitle: async () => ({ ok: true }),
  getConversationInfoSummary: async (id) => ({
    conversation_id: id,
    title: id,
    message_count: 12,
    memory_impressions: [],
  }),
  getReplyRecommendations: async () => ({ items: [] }),
  getConversationActiveTasks: async () => ({ tasks: [] }),
  listDevices: async () => ({ devices: [{ device_id: "local-dev", name: "Local Mac", online: true }] }),
};

function PrivatePaneOcclusionObserver({ onChange }) {
  const occluded = useIsBrowserOccluded();
  useEffect(() => {
    onChange(occluded);
  }, [occluded, onChange]);
  return null;
}

function App() {
  const [convs, setConvs] = useState(baseConvs);
  const [activeId, setActiveId] = useState("conv-a");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [tabContextMenu, setTabContextMenu] = useState(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [privateOccluded, setPrivateOccluded] = useState(false);
  const historyRef = useRef(null);
  const tabContextMenuRef = useRef(null);
  const modelMenuRef = useRef(null);
  const agentMenuRef = useRef(null);
  const projectJumpEscConsumedRef = useRef(false);
  const extraClaimReleaseRef = useRef(null);

  const openOrSelectConversation = useCallback((id, meta) => {
    setConvs((prev) => {
      if (prev.some((c) => c.id === id)) return prev;
      return [...prev, { id, title: meta?.title || id, updated_at: meta?.updated_at || "", message_count: 0 }];
    });
    setActiveId(id);
  }, []);

  const updateConversationMeta = useCallback((id, patch) => {
    setConvs((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  }, []);

  useEffect(() => {
    window.__probe = {
      selectConversation: (id) => setActiveId(id),
      setConfirmOpen: (v) => setConfirmOpen(Boolean(v)),
      acquireExtraClaim: () => {
        if (!extraClaimReleaseRef.current) {
          extraClaimReleaseRef.current = acquireBrowserOcclusion();
        }
      },
      releaseExtraClaim: () => {
        if (extraClaimReleaseRef.current) {
          extraClaimReleaseRef.current();
          extraClaimReleaseRef.current = null;
        }
      },
      resolveContinue: () => {
        const fn = pendingContinueResolve;
        pendingContinueResolve = null;
        fn?.();
      },
      hasPendingContinue: () => Boolean(pendingContinueResolve),
      isBrowserOccluded: () => isBrowserOccluded(),
      claimCount: () => dumpBrowserOcclusion().length,
      getActiveId: () => activeId,
      getPrivateOccluded: () => privateOccluded,
      openRenameForActive: () => {
        const activeTab = document.querySelector('.conversation-tab.is-active');
        if (!activeTab) return false;
        activeTab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 40 }));
        return true;
      },
    };
  }, [activeId, privateOccluded]);

  return (
    <div className="app app-content" style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
      <PrivatePaneOcclusionObserver onChange={setPrivateOccluded} />
      <ChatTab
        session={session}
        coreApi={coreApi}
        historyDropdownOpen={historyOpen}
        setHistoryDropdownOpen={setHistoryOpen}
        historyDropdownRef={historyRef}
        historyList={convs}
        conversationList={convs}
        cowriterLayoutById={{
          "conv-a": { active_mode: "cobrowser", cobrowser: { open: true } },
          "conv-b": { active_mode: "cobrowser", cobrowser: { open: true } },
        }}
        conversationId={activeId}
        persistedOpenConversations={convs.map((c) => c.id)}
        selectConversation={setActiveId}
        openOrSelectConversation={openOrSelectConversation}
        reorderConversationTab={() => {}}
        toggleConversationTabCollapsed={() => {}}
        closeConversationTab={() => {}}
        handleDeleteConversation={() => {}}
        handleStartConversation={() => {}}
        tabContextMenu={tabContextMenu}
        setTabContextMenu={setTabContextMenu}
        tabContextMenuRef={tabContextMenuRef}
        modelMenuRef={modelMenuRef}
        modelMenuOpen={modelMenuOpen}
        setModelMenuOpen={setModelMenuOpen}
        selectedModel="test-model"
        selectedModelLabel="Test Model"
        effectiveModelOptions={[]}
        modelPriceReference={null}
        showModelPriceInDropdown={false}
        handleSelectModel={() => {}}
        updateConversationMeta={updateConversationMeta}
        onPanelError={console.error}
        panelStreamingById={{}}
        panelUnreadById={{}}
        panelRunningTasksById={{}}
        clearPanelUnread={() => {}}
        onPanelStreamingChange={() => {}}
        showTokenUsageInChat={false}
        usageCurrencyDisplay="usd"
        modelThinkingStrengths={{}}
        modelCapabilities={{}}
        modelContextConfig={{}}
        hideShortThinking={false}
        ttsAutoplay={false}
        onToggleTtsAutoplay={() => {}}
        onOpenAgentMemorySettings={() => {}}
        onOpenDeviceSettings={() => {}}
        onOpenExecutorSettings={() => {}}
        runtimeUp
        localDeviceId="local-dev"
        onRefreshRuntimeInfo={() => {}}
        agentMenuRef={agentMenuRef}
        agentMenuOpen={agentMenuOpen}
        setAgentMenuOpen={setAgentMenuOpen}
        agentPickerOptions={[]}
        draftAgentId=""
        draftComposerAgentLabel="Flops"
        handleSelectAgent={() => {}}
        handleCycleDraftAgent={() => {}}
        projectJumpEscConsumedRef={projectJumpEscConsumedRef}
      />
      <ConfirmDialog
        isOpen={confirmOpen}
        title="Existing Modal Check"
        message="Testing stacking and regression"
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => setConfirmOpen(false)}
      />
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
  path.join(__dirname, "fixtures/modal-cobrowser-occlusion-electron.cjs"),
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
