import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import babel from "@babel/core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { reduceInboxBackgroundTasks } from "../src/lib/inboxBackgroundTasks.js";
import {
  CLOUD_KIND,
  INBOX_FALLBACK_KIND,
  cloudTaskEntries,
  cloudTaskPresentation,
  unmatchedInboxTaskEntries,
} from "../src/flops-chat-ui/backgroundTasks.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const CLOUD_REVISION_KEY = Symbol.for("flops.background.cloudRevision");

const cloudTask = (id, status = "running") => ({
  kind: CLOUD_KIND,
  conversationId: id,
  status,
  description: `cloud-${id}`,
});

function loadProductionIndicators() {
  const indexSrc = fs.readFileSync(path.join(repoRoot, "src/index.js"), "utf8");
  const tabSrc = fs.readFileSync(path.join(repoRoot, "src/components/ChatTab.jsx"), "utf8");
  const pillSrc = fs.readFileSync(path.join(repoRoot, "src/flops-chat-ui/BackgroundTasksPill.jsx"), "utf8");

  let onInboxExpr = null;
  babel.traverse(
    babel.parseSync(indexSrc, { babelrc: false, configFile: false, parserOpts: { plugins: ["jsx"] } }),
    {
      VariableDeclarator(p) {
        if (p.node.id.name === "onInbox") {
          onInboxExpr = indexSrc.slice(p.node.init.start, p.node.init.end);
        }
      },
    },
  );
  assert.ok(onInboxExpr, "Expected production onInbox handler in src/index.js");

  let tabButtonJsx = null;
  const tabExprs = {};
  babel.traverse(
    babel.parseSync(tabSrc, { babelrc: false, configFile: false, parserOpts: { plugins: ["jsx"] } }),
    {
      JSXElement(p) {
        if (p.node.openingElement.attributes.some((a) => a.name?.name === "data-tab-id")) {
          tabButtonJsx = tabSrc.slice(p.node.start, p.node.end);
        }
      },
      VariableDeclarator(p) {
        if (["tabStreaming", "tabHasTasks", "tabUnread", "tabStatusLabel"].includes(p.node.id.name)) {
          tabExprs[p.node.id.name] = tabSrc.slice(p.node.init.start, p.node.init.end);
        }
      },
    },
  );
  assert.ok(tabButtonJsx && tabExprs.tabHasTasks && tabExprs.tabStatusLabel, "Expected production ChatTab markup");

  // Compile BackgroundTasksPill.jsx in-memory with zero-I/O UI shims for SSR indicator verification.
  const pillTranspiled = babel.transformSync(pillSrc, {
    filename: "BackgroundTasksPill.jsx",
    babelrc: false,
    configFile: false,
    presets: [
      ["@babel/preset-env", { modules: "commonjs" }],
      ["@babel/preset-react", { runtime: "classic" }],
    ],
  }).code;
  const pillModule = { exports: {} };
  const pillRequire = (id) => {
    if (id === "react") return React;
    if (id === "./backgroundTasks.js") {
      return { cloudTaskEntries, cloudTaskPresentation, unmatchedInboxTaskEntries, CLOUD_KIND, INBOX_FALLBACK_KIND };
    }
    if (id === "./BackgroundTasksPill.css") return {};
    if (id === "./UsageHoverTooltip.jsx") {
      return { __esModule: true, default: ({ children }) => React.createElement(React.Fragment, null, children) };
    }
    if (id === "./utils/formatMessageTime.js") {
      return { chatInstantEpoch: () => NaN, formatChatTime: () => "" };
    }
    if (id === "lucide-react") {
      const Icon = ({ className }) => React.createElement("svg", { className });
      return { Monitor: Icon, Loader2: Icon, CheckCircle2: Icon, AlertCircle: Icon };
    }
    throw new Error(`Unexpected import in BackgroundTasksPill.jsx: ${id}`);
  };
  new Function("require", "module", "exports", pillTranspiled)(pillRequire, pillModule, pillModule.exports);
  const BackgroundTasksPill = pillModule.exports.default;

  // Compile extracted ChatTab button JSX into a callable render helper.
  const tabRenderSrc = `
    export function renderTab({ c, panelStreamingById, panelRunningTasksById, panelUnreadById, conversationId }) {
      const noop = () => {};
      const audibleConversations = new Set();
      const tabStreaming = ${tabExprs.tabStreaming};
      const tabHasTasks = ${tabExprs.tabHasTasks};
      const tabUnread = ${tabExprs.tabUnread};
      const tabCollapsed = Boolean(c.collapsed);
      const tabAudible = audibleConversations.has(String(c.id));
      const tabStatusLabel = ${tabExprs.tabStatusLabel};
      const tabDragId = null, tabDropTarget = null, cmdBadgeVisible = false;
      const toggleConversationTabCollapsed = noop, selectConversation = noop, scheduleTabHoverCard = noop;
      const hideTabHoverCard = noop, setTabContextMenu = noop, handleTabDragStart = noop;
      const handleTabDragEnd = noop, handleTabDragOver = noop, handleTabDrop = noop, closeConversationTab = noop;
      const Volume2 = () => null, ConversationTabBadge = () => null, tabBadges = new Map();
      return ${tabButtonJsx};
    }
  `;
  const tabTranspiled = babel.transformSync(tabRenderSrc, {
    filename: "ChatTabSnippet.jsx",
    babelrc: false,
    configFile: false,
    presets: [
      ["@babel/preset-env", { modules: "commonjs" }],
      ["@babel/preset-react", { runtime: "classic" }],
    ],
  }).code;
  const tabModule = { exports: {} };
  new Function("React", "exports", tabTranspiled)(React, tabModule.exports);

  const onInboxTranspiled = babel.transformSync(`exports.makeOnInbox = (deps) => { const { dispatchInboxHistoryEvent, account, runStateRef, setPanelUnreadById, setPanelRunningTasksById, reduceInboxBackgroundTasks, session, pinSyncRef, loadHistoryList, pinMetadataRef, decryptConvListTitles, refreshPinTabMetadata, conversationListRef, setConversationListState, mintedChildrenRef, fetchRuntimeCoreOrV1, coreApi } = deps; return (${onInboxExpr}); };`, {
    filename: "IndexOnInbox.js",
    babelrc: false,
    configFile: false,
    presets: [["@babel/preset-env", { modules: "commonjs" }]],
  }).code;
  const inboxModule = { exports: {} };
  new Function("exports", onInboxTranspiled)(inboxModule.exports);

  return {
    makeOnInbox: inboxModule.exports.makeOnInbox,
    renderTab: tabModule.exports.renderTab,
    BackgroundTasksPill,
  };
}

test("inbox_snapshot with valid tasks and cloud_tasks=null hydrates executor tasks and preserves known cloud tasks", () => {
  // 1. Cold boot with live-server shape: tasks populated, cloud_tasks null.
  let state = reduceInboxBackgroundTasks({}, {
    type: "inbox_snapshot",
    tasks: { c1: ["exec-1", "exec-2"], c2: ["exec-3"] },
    cloud_tasks: null,
    cloud_revision: "1796356148193154547",
  });
  assert.deepEqual(Object.keys(state.c1), ["exec-1", "exec-2"]);
  assert.deepEqual(Object.keys(state.c2), ["exec-3"]);
  assert.equal(state[CLOUD_REVISION_KEY], "1796356148193154547");

  // 2. Healthy cloud_background arrives with newer revision -> merges cloud tasks while keeping executor tasks.
  state = reduceInboxBackgroundTasks(state, {
    type: "cloud_background",
    cloud_tasks: { c1: { "flops:child-a": cloudTask("child-a", "waiting_key") } },
    cloud_revision: "1796356148193154550",
  });
  assert.deepEqual(Object.keys(state.c1).sort(), ["exec-1", "exec-2", "flops:child-a"]);

  // 3. Reconnect inbox_snapshot has updated executor tasks (c2 finished, c1 has exec-1) and cloud_tasks=null:
  //    executor snapshot updates cleanly, while known cloud task on c1 is preserved (not treated as idle)!
  state = reduceInboxBackgroundTasks(state, {
    type: "inbox_snapshot",
    tasks: { c1: ["exec-1"] },
    cloud_tasks: null,
    cloud_revision: "1796356148193154560",
  });
  assert.deepEqual(Object.keys(state.c1).sort(), ["exec-1", "flops:child-a"]);
  assert.equal(state.c2, undefined);
  assert.equal(state[CLOUD_REVISION_KEY], "1796356148193154560");

  // 4. Executor snapshot becomes empty while cloud_tasks is still null -> clears exec-1 but preserves cloud task!
  state = reduceInboxBackgroundTasks(state, {
    type: "inbox_snapshot",
    tasks: {},
    cloud_tasks: null,
    cloud_revision: "1796356148193154570",
  });
  assert.deepEqual(Object.keys(state.c1), ["flops:child-a"]);
  assert.equal(state[CLOUD_REVISION_KEY], "1796356148193154570");
});

test("inbox_snapshot with tasks=null preserves executor metadata while updating healthy cloud_tasks", () => {
  let state = reduceInboxBackgroundTasks({}, {
    type: "task_status",
    conversation_id: "c1",
    task_id: "exec-1",
    status: "running",
    description: "Run build",
    device_id: "dev-mac",
  });
  state = reduceInboxBackgroundTasks(state, {
    type: "cloud_background",
    cloud_tasks: { c1: { "flops:old": cloudTask("old") } },
    cloud_revision: "20",
  });

  // tasks=null (unknown) + healthy cloud_tasks -> keeps exec-1 metadata, replaces cloud tasks even on revision reset.
  state = reduceInboxBackgroundTasks(state, {
    type: "inbox_snapshot",
    tasks: null,
    cloud_tasks: { c1: { "flops:new": cloudTask("new", "queued") } },
    cloud_revision: "10",
  });
  assert.deepEqual(Object.keys(state.c1).sort(), ["exec-1", "flops:new"]);
  assert.equal(state.c1["exec-1"].description, "Run build");
  assert.equal(state.c1["exec-1"].deviceId, "dev-mac");
  assert.equal(state[CLOUD_REVISION_KEY], "10");

  // Both tasks=null and cloud_tasks=null -> preserves everything, advances revision.
  const prev = state;
  state = reduceInboxBackgroundTasks(state, {
    type: "inbox_snapshot",
    tasks: null,
    cloud_tasks: null,
    cloud_revision: "15",
  });
  assert.deepEqual(state, prev);
  assert.equal(state[CLOUD_REVISION_KEY], "15");
});

test("cloud_background null advances revision, rejects stale older events, and recovers on newer healthy broadcast", () => {
  let state = reduceInboxBackgroundTasks({}, {
    type: "inbox_snapshot",
    tasks: { c1: ["exec-1"] },
    cloud_tasks: { c1: { "flops:a": cloudTask("a", "running") } },
    cloud_revision: "100",
  });

  // 1. Transient cloud_background null at revision 110 -> preserves flops:a, advances revision to 110.
  state = reduceInboxBackgroundTasks(state, {
    type: "cloud_background",
    cloud_tasks: null,
    cloud_revision: "110",
  });
  assert.deepEqual(Object.keys(state.c1).sort(), ["exec-1", "flops:a"]);
  assert.equal(state[CLOUD_REVISION_KEY], "110");

  // 2. Stale older healthy cloud_background (revision 105 < 110) MUST be ignored (cannot false-clear flops:a).
  const beforeStale = state;
  state = reduceInboxBackgroundTasks(state, {
    type: "cloud_background",
    cloud_tasks: {},
    cloud_revision: "105",
  });
  assert.strictEqual(state, beforeStale);
  assert.deepEqual(Object.keys(state.c1).sort(), ["exec-1", "flops:a"]);

  // 3. Stale older null broadcast (revision 100 < 110) cannot regress revision.
  state = reduceInboxBackgroundTasks(state, {
    type: "cloud_background",
    cloud_tasks: null,
    cloud_revision: "100",
  });
  assert.strictEqual(state, beforeStale);
  assert.equal(state[CLOUD_REVISION_KEY], "110");

  // 4. Healthy recovery cloud_background at revision 120 -> clears flops:a while preserving exec-1.
  state = reduceInboxBackgroundTasks(state, {
    type: "cloud_background",
    cloud_tasks: {},
    cloud_revision: "120",
  });
  assert.deepEqual(Object.keys(state.c1), ["exec-1"]);
  assert.equal(state[CLOUD_REVISION_KEY], "120");
});

test("unknown task_status and malformed snapshot fields never falsely clear running tasks", () => {
  let state = reduceInboxBackgroundTasks({}, {
    type: "inbox_snapshot",
    tasks: { c1: ["exec-1"] },
    cloud_tasks: { c1: { "flops:a": cloudTask("a") } },
    cloud_revision: "10",
  });

  // Unknown task_status must not fall into delete branch.
  assert.strictEqual(
    reduceInboxBackgroundTasks(state, { type: "task_status", conversation_id: "c1", task_id: "exec-1", status: null }),
    state,
  );
  assert.strictEqual(
    reduceInboxBackgroundTasks(state, { type: "task_status", conversation_id: "c1", task_id: "exec-1", status: "mystery" }),
    state,
  );

  // Malformed tasks/cloud_tasks arrays/primitives treated as unknown -> preserve both domains.
  const malformed = reduceInboxBackgroundTasks(state, {
    type: "inbox_snapshot",
    tasks: { c1: "not-an-array" },
    cloud_tasks: [],
    cloud_revision: "10",
  });
  assert.strictEqual(malformed, state);

  // Known terminal status removes only that executor task.
  state = reduceInboxBackgroundTasks(state, {
    type: "task_status",
    conversation_id: "c1",
    task_id: "exec-1",
    status: "exited",
  });
  assert.deepEqual(Object.keys(state.c1), ["flops:a"]);

  // External-wait terminal states and executor reap/disconnect states must also clear running entries.
  for (const terminalStatus of ["succeeded", "revoked", "expired", "timed_out", "disconnected", "interrupted", "completed", "superseded"]) {
    const tid = `xw_${terminalStatus}`;
    state = reduceInboxBackgroundTasks(state, {
      type: "task_status",
      conversation_id: "c1",
      task_id: tid,
      status: "running",
      device_id: "",
      description: "https://demo.example.com",
    });
    assert.ok(state.c1[tid], `expected ${tid} running`);
    state = reduceInboxBackgroundTasks(state, {
      type: "task_status",
      conversation_id: "c1",
      task_id: tid,
      status: terminalStatus,
      device_id: "",
    });
    assert.equal(state.c1[tid], undefined, `expected ${terminalStatus} to clear ${tid}`);
  }
  assert.deepEqual(Object.keys(state.c1), ["flops:a"]);
});

test("production onInbox drives both top ChatTab and composer BackgroundTasksPill across null snapshot, stale revision, and recovery", () => {
  const { makeOnInbox, renderTab, BackgroundTasksPill } = loadProductionIndicators();
  const noop = () => {};
  let panelRunningTasksById = {};
  const setPanelRunningTasksById = (updater) => {
    panelRunningTasksById = typeof updater === "function" ? updater(panelRunningTasksById) : updater;
  };

  const onInbox = makeOnInbox({
    dispatchInboxHistoryEvent: noop,
    account: "acct",
    runStateRef: { current: { inbox: noop } },
    setPanelUnreadById: noop,
    setPanelRunningTasksById,
    reduceInboxBackgroundTasks,
    session: { device_id: "dev-mac" },
    pinSyncRef: { current: null },
    loadHistoryList: noop,
    pinMetadataRef: { current: new Map() },
    decryptConvListTitles: (x) => x,
    refreshPinTabMetadata: (x) => x,
    conversationListRef: { current: [] },
    setConversationListState: noop,
    mintedChildrenRef: { current: new Set() },
    fetchRuntimeCoreOrV1: noop,
    coreApi: { runtimeBaseUrl: "http://127.0.0.1:18300" },
  });

  const renderIndicators = (cid, { deviceIds = [], streaming = false, collapsed = false } = {}) => {
    const tabHtml = renderToStaticMarkup(
      renderTab({
        c: { id: cid, title: "后台任务测试会话", collapsed },
        panelStreamingById: streaming ? { [cid]: true } : {},
        panelRunningTasksById,
        panelUnreadById: {},
        conversationId: cid,
      }),
    );
    const pillHtml = renderToStaticMarkup(
      React.createElement(BackgroundTasksPill, {
        DetailModal: () => null,
        deviceIds,
        coreApi: {},
        active: true,
        conversationId: cid,
        runningTasks: panelRunningTasksById?.[cid],
      }),
    );
    return { tabHtml, pillHtml };
  };

  // 1. Live Mac regression scenario: inbox_snapshot has executor tasks and cloud_tasks: null.
  onInbox({
    type: "inbox_snapshot",
    running: {},
    unread: {},
    tasks: {
      c1: ["374d80c8efd84b57b7c95e234d321b36", "c0e4b69f8e294097bcf56e63bbc8fb77"],
    },
    cloud_tasks: null,
    cloud_revision: "1796356148193154547",
  });

  let ui = renderIndicators("c1", { deviceIds: [] });
  assert.match(ui.tabHtml, /is-tasks-running/);
  assert.match(ui.tabHtml, /conversation-tab-task-icon/);
  assert.match(ui.tabHtml, /有未完成后台任务/);
  assert.match(ui.pillHtml, /composer-executor-pill-count">2</);
  assert.match(ui.pillHtml, /composer-executor-pill-running-dot/);

  // Collapsed tab also shows status dot while tasks are running.
  const collapsedUi = renderIndicators("c1", { collapsed: true });
  assert.match(collapsedUi.tabHtml, /conversation-tab-collapsed-dot/);

  // 2. Cloud recovery adds a cloud task (total = 3).
  onInbox({
    type: "cloud_background",
    cloud_tasks: { c1: { "flops:child": cloudTask("child", "waiting_notification") } },
    cloud_revision: "1796356148193154550",
  });
  ui = renderIndicators("c1", { deviceIds: [] });
  assert.match(ui.tabHtml, /conversation-tab-task-icon/);
  assert.match(ui.pillHtml, /composer-executor-pill-count">3</);

  // 3. Executor tasks finish + cloud_tasks degrades to null -> known cloud task (1) MUST remain visible!
  onInbox({
    type: "inbox_snapshot",
    running: {},
    tasks: {},
    cloud_tasks: null,
    cloud_revision: "1796356148193154560",
  });
  ui = renderIndicators("c1", { deviceIds: [] });
  assert.match(ui.tabHtml, /is-tasks-running/);
  assert.match(ui.tabHtml, /conversation-tab-task-icon/);
  assert.match(ui.pillHtml, /composer-executor-pill-count">1</);
  assert.match(ui.pillHtml, /composer-executor-pill-running-dot/);

  // 4. Stale older healthy cloud_background (revision < 560) MUST NOT clear the indicators!
  onInbox({
    type: "cloud_background",
    cloud_tasks: {},
    cloud_revision: "1796356148193154555",
  });
  ui = renderIndicators("c1", { deviceIds: [] });
  assert.match(ui.tabHtml, /conversation-tab-task-icon/);
  assert.match(ui.pillHtml, /composer-executor-pill-count">1</);

  // 5. Newer healthy cloud_background confirms empty -> both indicators clear cleanly.
  onInbox({
    type: "cloud_background",
    cloud_tasks: {},
    cloud_revision: "1796356148193154570",
  });
  ui = renderIndicators("c1", { deviceIds: ["dev-mac"] });
  assert.doesNotMatch(ui.tabHtml, /is-tasks-running/);
  assert.doesNotMatch(ui.tabHtml, /conversation-tab-task-icon/);
  assert.doesNotMatch(ui.pillHtml, /composer-executor-pill-count/);
  assert.doesNotMatch(ui.pillHtml, /composer-executor-pill-running-dot/);
});

test("hover keeps the inbox key and resolves detail with the provided raw task ID", async () => {
  const { loadConversationHoverTasks } = await import("../src/utils/conversationHoverTasks.js");
  const key = "logical-key-for-session";
  const core = {
    localExecutorBgTasks: async ({ deviceId }) => ({ tasks: deviceId === "executor" ? [{
      task_id: "raw-executor-task", conversation_id: "conv", description: "Executor title",
    }] : [] }),
  };
  const [task] = await loadConversationHoverTasks(core, "conv", [{
    id: key, task_id: "raw-executor-task", deviceId: "executor",
  }]);
  assert.equal(task.id, key);
  assert.equal(task.task_id, "raw-executor-task");
  assert.equal(task.description, "Executor title");
});
