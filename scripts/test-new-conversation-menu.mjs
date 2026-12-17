import test from "node:test";
import assert from "node:assert/strict";

import {
  MISSING_KUSER_ERROR,
  NEW_CONVERSATION_PREF_KEY,
  buildAccountIdentity,
  buildFolderTree,
  buildLocationTreeRows,
  computeSubmenuPosition,
  createConversationWithTarget,
  isNewConversationMenuChord,
  isRestorableFocusTarget,
  parseNewConversationPreference,
  readNewConversationPreference,
  resolveDefaultAgentSelection,
  resolveLocationDisplayLabel,
  saveNewConversationPreference,
  serializeNewConversationPreference,
  shouldConfirmOnMainMenuEnter,
  shouldToggleNewConversationMenuShortcut,
  sortProjectsForPicker,
  validateSavedNewConversationTarget,
} from "../src/lib/newConversationMenu.mjs";

test("resolveDefaultAgentSelection prefers default, otherwise first valid id", () => {
  assert.equal(resolveDefaultAgentSelection(["coder", "default", "writer"]), "default");
  assert.equal(resolveDefaultAgentSelection(["coder", "writer"]), "coder");
  assert.equal(resolveDefaultAgentSelection([]), "");
  assert.equal(resolveDefaultAgentSelection(null), "");
});

test("sortProjectsForPicker orders active before archived in zh-Hans-CN order", () => {
  const sorted = sortProjectsForPicker([
    { id: "p3", name: "Beta", archived: false },
    { id: "p1", name: "Alpha", archived: true },
    { id: "p2", name: "Alpha", archived: false },
  ]);
  assert.deepEqual(
    sorted.map((p) => p.id),
    ["p2", "p3", "p1"],
  );
});

test("buildFolderTree constructs nested folders, promotes orphans, and breaks cycles", () => {
  const tree = buildFolderTree([
    { id: "f1", name: "研发", parent_id: null },
    { id: "f2", name: "前端", parent_id: "f1" },
    { id: "f3", name: "组件", parent_id: "f2" },
    { id: "f_orphan", name: "孤儿", parent_id: "missing_parent" },
    { id: "c1", name: "环A", parent_id: "c2" },
    { id: "c2", name: "环B", parent_id: "c1" },
  ]);
  assert.deepEqual(
    tree.map((n) => n.id),
    ["f1", "f_orphan", "c1", "c2"],
  );
  assert.deepEqual(
    tree[0].children.map((n) => n.id),
    ["f2"],
  );
  assert.deepEqual(
    tree[0].children[0].children.map((n) => n.id),
    ["f3"],
  );
  // Cyclical nodes promote cleanly to root without infinite recursion
  assert.equal(tree[2].children.length, 0);
  assert.equal(tree[3].children.length, 0);
});

test("buildLocationTreeRows flattens no-project, projects, and nested folders with collapse support", () => {
  const projects = [{ id: "p1", name: "项目A", archived: false }];
  const foldersByProject = {
    p1: {
      loading: false,
      folders: [
        { id: "f1", name: "研发", parent_id: null },
        { id: "f2", name: "前端", parent_id: "f1" },
        { id: "f3", name: "组件", parent_id: "f2" },
      ],
    },
  };

  const expandedRows = buildLocationTreeRows({
    projects,
    expandedProjectIds: new Set(["p1"]),
    foldersByProject,
    collapsedFolderIds: new Set(),
  });
  assert.deepEqual(
    expandedRows.map((r) => [r.key, r.depth, r.pathLabel]),
    [
      ["none", 0, "无项目"],
      ["project:p1", 0, "项目A"],
      ["folder:p1:f1", 1, "项目A / 研发"],
      ["folder:p1:f2", 2, "项目A / 研发 / 前端"],
      ["folder:p1:f3", 3, "项目A / 研发 / 前端 / 组件"],
    ],
  );

  const collapsedRows = buildLocationTreeRows({
    projects,
    expandedProjectIds: new Set(["p1"]),
    foldersByProject,
    collapsedFolderIds: new Set(["f2"]),
  });
  assert.deepEqual(
    collapsedRows.map((r) => r.key),
    ["none", "project:p1", "folder:p1:f1", "folder:p1:f2"],
  );
});

test("createConversationWithTarget blocks creation when K_user is missing", async () => {
  let called = 0;
  const res = await createConversationWithTarget({
    coreApi: {
      startConversation: async () => {
        called += 1;
        return { ok: true, conversation: { id: "c1" } };
      },
    },
    boundAgentId: "default",
    hasKUser: () => false,
  });
  assert.equal(res.ok, false);
  assert.equal(res.stage, "validate");
  assert.equal(res.error, MISSING_KUSER_ERROR);
  assert.equal(called, 0);
});

test("createConversationWithTarget creates unassigned conversation with chosen agent", async () => {
  const calls = [];
  const res = await createConversationWithTarget({
    coreApi: {
      startConversation: async (payload) => {
        calls.push(payload);
        return {
          ok: true,
          conversation: {
            id: "conv_unassigned",
            title: "新对话",
            encrypted: true,
            bound_agent_id: payload.bound_agent_id,
            agent_profile: { display_name: "研究员" },
          },
        };
      },
    },
    boundAgentId: "research",
    projectId: null,
    folderId: null,
    hasKUser: () => true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.id, "conv_unassigned");
  assert.equal(res.seed.insertAtStart, true);
  assert.equal(res.seed.bound_agent_id, "research");
  assert.deepEqual(calls, [{ encrypted: true, bound_agent_id: "research" }]);
});

test("createConversationWithTarget binds nested folder atomically via /placement", async () => {
  const fetchCalls = [];
  let setProjectCalled = false;
  const res = await createConversationWithTarget({
    coreApi: {
      startConversation: async (payload) => ({
        ok: true,
        conversation: {
          id: "conv_folder_1",
          encrypted: true,
          bound_agent_id: payload.bound_agent_id,
        },
      }),
      setConversationFlowtaskProject: async () => {
        setProjectCalled = true;
        return { ok: true };
      },
    },
    boundAgentId: "coder",
    projectId: "proj_1",
    folderId: "f_nested_3",
    sessionBase: "http://127.0.0.1:9999",
    buildAuthHeaders: () => ({ Authorization: "Bearer tok" }),
    hasKUser: () => true,
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, method: init.method, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(setProjectCalled, false);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, "http://127.0.0.1:9999/api/conversations/conv_folder_1/placement");
  assert.deepEqual(fetchCalls[0].body, {
    flowtask_project_id: "proj_1",
    flowtask_folder_id: "f_nested_3",
  });
});

test("createConversationWithTarget returns stage='bind' with created id on placement failure", async () => {
  const res = await createConversationWithTarget({
    coreApi: {
      startConversation: async () => ({
        ok: true,
        conversation: { id: "conv_partial", encrypted: true, bound_agent_id: "coder" },
      }),
    },
    boundAgentId: "coder",
    projectId: "proj_1",
    folderId: "f_bad",
    sessionBase: "http://127.0.0.1:9999",
    buildAuthHeaders: () => ({ Authorization: "Bearer tok" }),
    hasKUser: () => true,
    fetchImpl: async () => ({
      ok: false,
      status: 404,
      json: async () => ({ detail: "文件夹不存在" }),
    }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.stage, "bind");
  assert.equal(res.id, "conv_partial");
  assert.equal(res.error, "文件夹不存在");
  assert.equal("flowtask_project_id" in res.seed, false, "Failed bind seed must NOT contain unapplied flowtask_project_id");
  assert.equal("flowtask_folder_id" in res.seed, false, "Failed bind seed must NOT contain unapplied flowtask_folder_id");
});

test("isNewConversationMenuChord matches exact Mac Cmd+N and Windows/Linux Ctrl+N", () => {
  assert.equal(
    isNewConversationMenuChord({ key: "n", code: "KeyN", metaKey: true }, { mac: true }),
    true,
  );
  assert.equal(
    isNewConversationMenuChord({ key: "N", code: "KeyN", metaKey: true, shiftKey: true }, { mac: true }),
    false,
  );
  assert.equal(
    isNewConversationMenuChord({ key: "n", code: "KeyN", ctrlKey: true }, { mac: true }),
    false,
  );
  assert.equal(
    isNewConversationMenuChord({ key: "n", code: "KeyN", ctrlKey: true }, { mac: false }),
    true,
  );
  assert.equal(
    isNewConversationMenuChord({ key: "n", code: "KeyN", metaKey: true }, { mac: false }),
    false,
  );
  assert.equal(
    isNewConversationMenuChord({ key: "n", code: "KeyN", metaKey: true, repeat: true }, { mac: true }),
    false,
  );
  assert.equal(
    isNewConversationMenuChord({ key: "n", code: "KeyN", metaKey: true, isComposing: true }, { mac: true }),
    false,
  );
});

test("shouldToggleNewConversationMenuShortcut respects modal, overlay, and Windows xterm priority", () => {
  const macCmdN = { key: "n", code: "KeyN", metaKey: true };
  const winCtrlN = { key: "n", code: "KeyN", ctrlKey: true };
  const xtermNode = { closest: (sel) => (sel === ".xterm" ? {} : null) };

  assert.equal(
    shouldToggleNewConversationMenuShortcut(macCmdN, { mac: true, enabled: false }),
    false,
  );
  assert.equal(
    shouldToggleNewConversationMenuShortcut(macCmdN, {
      mac: true,
      enabled: true,
      hasBlockingModal: true,
      isOpen: false,
    }),
    false,
  );
  assert.equal(
    shouldToggleNewConversationMenuShortcut(macCmdN, {
      mac: true,
      enabled: true,
      hasBlockingModal: true,
      isOpen: true,
    }),
    false,
  );
  assert.equal(
    shouldToggleNewConversationMenuShortcut(macCmdN, {
      mac: true,
      enabled: true,
      hasBlockingOverlay: true,
      isOpen: false,
    }),
    false,
  );
  assert.equal(
    shouldToggleNewConversationMenuShortcut(macCmdN, {
      mac: true,
      enabled: true,
      hasBlockingOverlay: true,
      isOpen: true,
      submitting: false,
    }),
    true,
  );
  assert.equal(
    shouldToggleNewConversationMenuShortcut(macCmdN, {
      mac: true,
      enabled: true,
      hasBlockingOverlay: true,
      isOpen: true,
      submitting: true,
    }),
    false,
  );
  // Windows/Linux Ctrl+N yields to xterm ^N; macOS Cmd+N still works
  assert.equal(
    shouldToggleNewConversationMenuShortcut(
      { ...winCtrlN, target: xtermNode },
      { mac: false, enabled: true, activeElement: xtermNode },
    ),
    false,
  );
  assert.equal(
    shouldToggleNewConversationMenuShortcut(
      { ...macCmdN, target: xtermNode },
      { mac: true, enabled: true, activeElement: xtermNode },
    ),
    true,
  );
});

test("isRestorableFocusTarget filters out body, popover/submenu children, inert, and hidden targets", () => {
  const inside = { tagName: "BUTTON", focus() {}, isConnected: true, getClientRects: () => [{ width: 10, height: 10 }] };
  const insideSub = { tagName: "BUTTON", focus() {}, isConnected: true, getClientRects: () => [{ width: 10, height: 10 }] };
  const popover = { contains: (el) => el === inside };
  const submenu = { contains: (el) => el === insideSub };
  const outside = { tagName: "TEXTAREA", focus() {}, isConnected: true, closest: () => null, getClientRects: () => [{ width: 100, height: 30 }] };
  const body = { tagName: "BODY", focus() {}, isConnected: true };
  const inertEl = { tagName: "BUTTON", focus() {}, isConnected: true, closest: () => ({}) };

  assert.equal(isRestorableFocusTarget(outside, [popover, submenu]), true);
  assert.equal(isRestorableFocusTarget(inside, [popover, submenu]), false);
  assert.equal(isRestorableFocusTarget(insideSub, [popover, submenu]), false);
  assert.equal(isRestorableFocusTarget(body, [popover, submenu]), false);
  assert.equal(isRestorableFocusTarget(inertEl, [popover, submenu]), false);
});

test("computeSubmenuPosition places right on wide viewport, flips left when right overflows, stacks below on narrow screen", () => {
  const rightPos = computeSubmenuPosition({
    anchorRect: { left: 20, right: 280, top: 80, bottom: 116 },
    popoverRect: { left: 12, right: 284, top: 50, bottom: 210 },
    submenuWidth: 264,
    viewportWidth: 1024,
    viewportHeight: 768,
  });
  assert.equal(rightPos.placement, "right");
  assert.equal(rightPos.left, 290);
  assert.ok(rightPos.left + rightPos.width <= 1024 - 8);

  const leftPos = computeSubmenuPosition({
    anchorRect: { left: 740, right: 1000, top: 80, bottom: 116 },
    popoverRect: { left: 730, right: 1002, top: 50, bottom: 210 },
    submenuWidth: 264,
    viewportWidth: 1024,
    viewportHeight: 768,
  });
  assert.equal(leftPos.placement, "left");
  assert.ok(leftPos.left >= 8);
  assert.ok(leftPos.left + leftPos.width <= 730);

  const narrowPos = computeSubmenuPosition({
    anchorRect: { left: 16, right: 344, top: 80, bottom: 116 },
    popoverRect: { left: 8, right: 352, top: 50, bottom: 210 },
    submenuWidth: 264,
    viewportWidth: 360,
    viewportHeight: 640,
  });
  assert.equal(narrowPos.placement, "below");
  assert.ok(narrowPos.left >= 8);
  assert.ok(narrowPos.left + narrowPos.width <= 360 - 8);
  assert.ok(narrowPos.top >= 116);
});

test("shouldConfirmOnMainMenuEnter enforces submenu, IME, repeat, submitting, and Cancel button guards", () => {
  const plainEnter = { key: "Enter" };
  const rowBtn = { getAttribute: () => null };
  const cancelBtn = { getAttribute: (k) => (k === "data-new-conv-cancel" ? "true" : null) };
  const secondaryBtn = { getAttribute: (k) => (k === "data-new-conv-secondary-action" ? "true" : null) };

  assert.equal(
    shouldConfirmOnMainMenuEnter(plainEnter, { activeSubmenu: null, canConfirm: true, submitting: false, activeElement: rowBtn }),
    true,
  );
  assert.equal(
    shouldConfirmOnMainMenuEnter(plainEnter, { activeSubmenu: "agent", canConfirm: true, submitting: false, activeElement: rowBtn }),
    false,
  );
  assert.equal(
    shouldConfirmOnMainMenuEnter(plainEnter, { activeSubmenu: "location", canConfirm: true, submitting: false, activeElement: rowBtn }),
    false,
  );
  assert.equal(
    shouldConfirmOnMainMenuEnter({ key: "Enter", isComposing: true }, { activeSubmenu: null, canConfirm: true, activeElement: rowBtn }),
    false,
  );
  assert.equal(
    shouldConfirmOnMainMenuEnter({ key: "Enter", keyCode: 229 }, { activeSubmenu: null, canConfirm: true, activeElement: rowBtn }),
    false,
  );
  assert.equal(
    shouldConfirmOnMainMenuEnter({ key: "Enter", repeat: true }, { activeSubmenu: null, canConfirm: true, activeElement: rowBtn }),
    false,
  );
  assert.equal(
    shouldConfirmOnMainMenuEnter(plainEnter, { activeSubmenu: null, canConfirm: true, submitting: true, activeElement: rowBtn }),
    false,
  );
  assert.equal(
    shouldConfirmOnMainMenuEnter(plainEnter, { activeSubmenu: null, canConfirm: false, submitting: false, activeElement: rowBtn }),
    false,
  );
  assert.equal(
    shouldConfirmOnMainMenuEnter(plainEnter, { activeSubmenu: null, canConfirm: true, activeElement: cancelBtn }),
    false,
  );
  assert.equal(
    shouldConfirmOnMainMenuEnter(plainEnter, { activeSubmenu: null, canConfirm: true, activeElement: secondaryBtn }),
    false,
  );
  assert.equal(
    shouldConfirmOnMainMenuEnter({ key: "Enter", metaKey: true }, { activeSubmenu: null, canConfirm: true, activeElement: cancelBtn }),
    true,
  );
});

test("buildAccountIdentity isolates accounts while remaining stable across token refresh", () => {
  const a1 = buildAccountIdentity({ server_base_url: "https://api.example.com/", user_id: "u_a", access_token: "tok1" });
  const a2 = buildAccountIdentity({ server_base_url: "https://api.example.com", user_id: "u_a", access_token: "tok2" });
  const b1 = buildAccountIdentity({ server_base_url: "https://api.example.com", user_id: "u_b", access_token: "tok3" });
  const loggedOut = buildAccountIdentity(null);

  assert.equal(a1, a2);
  assert.notEqual(a1, b1);
  assert.equal(loggedOut, "");
});

test("parseNewConversationPreference and serializeNewConversationPreference validate shapes strictly", () => {
  assert.deepEqual(parseNewConversationPreference(null), { status: "missing", value: null });
  assert.deepEqual(parseNewConversationPreference("bad"), { status: "invalid", value: null });
  assert.deepEqual(parseNewConversationPreference({ agent_id: "" }), { status: "invalid", value: null });
  assert.deepEqual(parseNewConversationPreference({ agent_id: "coder", project_id: null, folder_id: "f1" }), {
    status: "invalid",
    value: null,
  });

  const payload = serializeNewConversationPreference({
    agentId: "coder",
    projectId: "proj_alpha",
    folderId: "f_ui",
    projectName: "项目 Alpha",
    folderPath: "项目 Alpha / 研发 / 交互组件",
  });
  assert.deepEqual(payload, {
    agent_id: "coder",
    project_id: "proj_alpha",
    folder_id: "f_ui",
    project_name: "项目 Alpha",
    folder_path: "项目 Alpha / 研发 / 交互组件",
  });
  assert.deepEqual(parseNewConversationPreference(payload), {
    status: "valid",
    value: {
      agentId: "coder",
      projectId: "proj_alpha",
      folderId: "f_ui",
      projectName: "项目 Alpha",
      folderPath: "项目 Alpha / 研发 / 交互组件",
    },
  });
});

test("readNewConversationPreference and saveNewConversationPreference use Core IPC and HTTP fallback without localStorage", async () => {
  const remoteStore = {};
  const ipcCoreApi = {
    getLayoutPreferences: async () => ({ ok: true, preferences: { ...remoteStore } }),
    setLayoutPreferences: async (patch) => {
      Object.assign(remoteStore, patch);
      return { ok: true, preferences: { ...remoteStore } };
    },
  };

  let res = await readNewConversationPreference({ coreApi: ipcCoreApi });
  assert.equal(res.ok, true);
  assert.equal(res.status, "missing");

  const saveRes = await saveNewConversationPreference(
    { agentId: "coder", projectId: "proj_alpha", folderId: "f_ui", projectName: "项目 Alpha", folderPath: "项目 Alpha / 交互组件" },
    { coreApi: ipcCoreApi },
  );
  assert.equal(saveRes.ok, true);
  assert.equal(remoteStore[NEW_CONVERSATION_PREF_KEY].agent_id, "coder");

  res = await readNewConversationPreference({ coreApi: ipcCoreApi });
  assert.equal(res.ok, true);
  assert.equal(res.status, "valid");
  assert.equal(res.value.agentId, "coder");
  assert.equal(res.value.projectId, "proj_alpha");
  assert.equal(res.value.folderId, "f_ui");

  // Direct HTTP fallback when Core IPC does not expose layout preference methods
  const httpStore = {};
  const fetchImpl = async (url, init = {}) => {
    assert.equal(url, "http://127.0.0.1:9999/api/user/layout-preferences");
    if (init.method === "POST") {
      Object.assign(httpStore, JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ message: "ok", preferences: { ...httpStore } }) };
    }
    return { ok: true, status: 200, json: async () => ({ ...httpStore }) };
  };

  const httpSave = await saveNewConversationPreference(
    { agentId: "research", projectId: null, folderId: null },
    {
      coreApi: {},
      sessionBase: "http://127.0.0.1:9999",
      buildAuthHeaders: () => ({ Authorization: "Bearer tok_a" }),
      fetchImpl,
    },
  );
  assert.equal(httpSave.ok, true);
  const httpRead = await readNewConversationPreference({
    coreApi: {},
    sessionBase: "http://127.0.0.1:9999",
    buildAuthHeaders: () => ({ Authorization: "Bearer tok_a" }),
    fetchImpl,
  });
  assert.equal(httpRead.ok, true);
  assert.equal(httpRead.status, "valid");
  assert.equal(httpRead.value.agentId, "research");
  assert.equal(httpRead.value.projectId, null);

  // Error propagation on network failure
  const errRead = await readNewConversationPreference({
    coreApi: { getLayoutPreferences: async () => ({ ok: false, error: "503 Service Unavailable" }) },
  });
  assert.equal(errRead.ok, false);
  assert.equal(errRead.status, "error");
  assert.match(errRead.error, /503/);
});

test("resolveLocationDisplayLabel resolves nested folder path even before tree expansion", () => {
  const projects = [{ id: "p1", name: "项目 Alpha" }];
  const foldersByProject = {
    p1: {
      loading: false,
      folders: [
        { id: "f1", name: "研发", parent_id: null },
        { id: "f2", name: "前端", parent_id: "f1" },
        { id: "f3", name: "交互组件", parent_id: "f2" },
      ],
    },
  };
  assert.equal(resolveLocationDisplayLabel({ projectId: null, folderId: null }), "无项目");
  assert.equal(resolveLocationDisplayLabel({ projectId: "p1", folderId: null, projects }), "项目 Alpha");
  assert.equal(
    resolveLocationDisplayLabel({ projectId: "p1", folderId: "f3", projects, foldersByProject }),
    "项目 Alpha / 研发 / 前端 / 交互组件",
  );
  assert.equal(
    resolveLocationDisplayLabel({
      projectId: "p_gone",
      folderId: "f_gone",
      projects,
      foldersByProject: {},
      fallbackProjectName: "已删项目",
      fallbackFolderPath: "已删项目 / 旧目录",
    }),
    "已删项目 / 旧目录",
  );
});

test("validateSavedNewConversationTarget blocks unavailable agent, deleted project, deleted folder, and load errors until re-selected", () => {
  const saved = {
    agentId: "coder",
    projectId: "proj_alpha",
    folderId: "f_ui",
    projectName: "项目 Alpha",
    folderPath: "项目 Alpha / 研发 / 交互组件",
  };
  const projects = [{ id: "proj_alpha", name: "项目 Alpha" }];
  const foldersOk = {
    proj_alpha: { loading: false, error: null, folders: [{ id: "f_ui", name: "交互组件", parent_id: null }] },
  };

  // Waiting while projects or folders are still loading
  const waitingProj = validateSavedNewConversationTarget({
    savedPref: saved,
    agentIds: ["default", "coder"],
    agentsLoaded: true,
    projects: [],
    projectsLoaded: false,
  });
  assert.equal(waitingProj.waitingVerification, true);
  assert.equal(waitingProj.isBlocked, true);

  // Valid target passes cleanly
  const ok = validateSavedNewConversationTarget({
    savedPref: saved,
    agentIds: ["default", "coder"],
    agentsLoaded: true,
    projects,
    projectsLoaded: true,
    foldersByProject: foldersOk,
  });
  assert.equal(ok.isBlocked, false);
  assert.equal(ok.agentIssue, null);
  assert.equal(ok.locationIssue, null);

  // Revoked/deleted agent blocks creation until user explicitly chooses another
  const badAgent = validateSavedNewConversationTarget({
    savedPref: saved,
    agentIds: ["default"],
    agentsLoaded: true,
    projects,
    projectsLoaded: true,
    foldersByProject: foldersOk,
  });
  assert.equal(badAgent.isBlocked, true);
  assert.equal(badAgent.agentIssue?.kind, "agent_unavailable");

  // Once user explicitly picks a replacement agent, agentIssue clears
  const touchedAgent = validateSavedNewConversationTarget({
    savedPref: saved,
    userTouchedAgent: true,
    agentIds: ["default"],
    agentsLoaded: true,
    projects,
    projectsLoaded: true,
    foldersByProject: foldersOk,
  });
  assert.equal(touchedAgent.agentIssue, null);
  assert.equal(touchedAgent.isBlocked, false);

  // Deleted project blocks creation
  const badProject = validateSavedNewConversationTarget({
    savedPref: saved,
    agentIds: ["default", "coder"],
    agentsLoaded: true,
    projects: [{ id: "proj_other", name: "其他项目" }],
    projectsLoaded: true,
    foldersByProject: {},
  });
  assert.equal(badProject.isBlocked, true);
  assert.equal(badProject.locationIssue?.kind, "project_unavailable");

  // Deleted folder inside existing project blocks creation
  const badFolder = validateSavedNewConversationTarget({
    savedPref: saved,
    agentIds: ["default", "coder"],
    agentsLoaded: true,
    projects,
    projectsLoaded: true,
    foldersByProject: { proj_alpha: { loading: false, error: null, folders: [{ id: "f_other", name: "其他" }] } },
  });
  assert.equal(badFolder.isBlocked, true);
  assert.equal(badFolder.locationIssue?.kind, "folder_unavailable");

  // Once user explicitly picks a new location, locationIssue clears
  const touchedLoc = validateSavedNewConversationTarget({
    savedPref: saved,
    userTouchedLocation: true,
    agentIds: ["default", "coder"],
    agentsLoaded: true,
    projects,
    projectsLoaded: true,
    foldersByProject: { proj_alpha: { loading: false, error: null, folders: [] } },
  });
  assert.equal(touchedLoc.locationIssue, null);
  assert.equal(touchedLoc.isBlocked, false);
});
