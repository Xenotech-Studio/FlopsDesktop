import test from "node:test";
import assert from "node:assert/strict";

import {
  MISSING_KUSER_ERROR,
  buildFolderTree,
  buildLocationTreeRows,
  createConversationWithTarget,
  isNewConversationMenuChord,
  isRestorableFocusTarget,
  resolveDefaultAgentSelection,
  shouldToggleNewConversationMenuShortcut,
  sortProjectsForPicker,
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

test("isRestorableFocusTarget filters out body, popover children, inert, and hidden targets", () => {
  const popover = { contains: (el) => el === inside };
  const inside = { tagName: "BUTTON", focus() {}, isConnected: true, getClientRects: () => [{ width: 10, height: 10 }] };
  const outside = { tagName: "TEXTAREA", focus() {}, isConnected: true, closest: () => null, getClientRects: () => [{ width: 100, height: 30 }] };
  const body = { tagName: "BODY", focus() {}, isConnected: true };
  const inertEl = { tagName: "BUTTON", focus() {}, isConnected: true, closest: () => ({}) };

  assert.equal(isRestorableFocusTarget(outside, popover), true);
  assert.equal(isRestorableFocusTarget(inside, popover), false);
  assert.equal(isRestorableFocusTarget(body, popover), false);
  assert.equal(isRestorableFocusTarget(inertEl, popover), false);
});
