import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveBootWorkspaceHint,
  mergeCowriterLayoutUpdate,
} from "../src/utils/bootWorkspaceLayoutHint.js";

test("CoBrowser bucket resolves to xwide without external tree sidebar", () => {
  const hint = resolveBootWorkspaceHint({
    active_mode: "cobrowser",
    cobrowser: { open: true },
  });
  assert.deepEqual(hint, {
    mode: "cobrowser",
    widthBucket: "xwide",
    docKind: "flowbase",
    supportsWideTree: false,
    sidebarAriaLabel: "",
    skeletonVariant: "browser",
  });
});

test("CoBrowser fails closed when closed or missing bucket", () => {
  assert.equal(
    resolveBootWorkspaceHint({ active_mode: "cobrowser", cobrowser: { open: false } }),
    null,
  );
  assert.equal(resolveBootWorkspaceHint({ active_mode: "cobrowser" }), null);
});

test("CoPlanner bucket resolves to xwide with external tree sidebar", () => {
  const hint = resolveBootWorkspaceHint({
    active_mode: "coplanner",
    coplanner: { project_ids: ["proj-1"], active_project_id: "proj-1" },
  });
  assert.deepEqual(hint, {
    mode: "coplanner",
    widthBucket: "xwide",
    docKind: "flowbase",
    supportsWideTree: true,
    sidebarAriaLabel: "项目目录",
    skeletonVariant: "planner",
  });
  assert.equal(
    resolveBootWorkspaceHint({ active_mode: "coplanner", coplanner: { project_ids: [] } }),
    null,
  );
});

test("CoCoder resolves narrow for file tabs, flowbase wide for git/lens, and null without real roots", () => {
  const fileHint = resolveBootWorkspaceHint({
    active_mode: "cocoder",
    cocoder: {
      project_ids: ["dev1:/repo"],
      open_files: ["pref:md_default_view=preview", "term:dev1:t1||Shell", "dev1:/repo/app.js"],
      active_file: "dev1:/repo/app.js",
    },
  });
  assert.deepEqual(fileHint, {
    mode: "cocoder",
    widthBucket: "",
    docKind: "",
    supportsWideTree: true,
    sidebarAriaLabel: "代码目录",
    skeletonVariant: "code",
  });

  const gitHint = resolveBootWorkspaceHint({
    active_mode: "cocoder",
    cocoder: {
      project_ids: ["dev1:/repo"],
      open_files: ["dev1:/repo/app.js", "git:dev1:/repo"],
      active_file: "git:dev1:/repo",
    },
  });
  assert.equal(gitHint.mode, "cocoder");
  assert.equal(gitHint.widthBucket, "flowbase");
  assert.equal(gitHint.docKind, "flowbase");
  assert.equal(gitHint.supportsWideTree, true);

  const lensHint = resolveBootWorkspaceHint({
    active_mode: "cocoder",
    cocoder: {
      project_ids: ["dev1:/repo"],
      open_files: ["lens:dev1:/repo"],
      active_file: "lens:dev1:/repo",
    },
  });
  assert.equal(lensHint.widthBucket, "flowbase");

  // Placeholder "cocoder" without a real device:path root must not show a phantom pane
  assert.equal(
    resolveBootWorkspaceHint({
      active_mode: "cocoder",
      cocoder: { project_ids: ["cocoder"] },
    }),
    null,
  );
});

test("CoWriter resolves narrow by default and flowbase wide when doc snapshot reports flowbase", () => {
  const unknownTypeHint = resolveBootWorkspaceHint({
    active_mode: "cowriter",
    cowriter: { doc_ids: ["doc-1"], active_doc_id: "doc-1" },
  });
  assert.deepEqual(unknownTypeHint, {
    mode: "cowriter",
    widthBucket: "",
    docKind: "",
    supportsWideTree: true,
    sidebarAriaLabel: "外置文档目录",
    skeletonVariant: "doc",
  });

  const flowbaseHint = resolveBootWorkspaceHint(
    {
      active_mode: "cowriter",
      cowriter: { doc_ids: ["doc-1", "doc-fb"], active_doc_id: "doc-fb" },
    },
    { readDocType: (id) => (id === "doc-fb" ? "flowbase" : "document") },
  );
  assert.equal(flowbaseHint.widthBucket, "flowbase");
  assert.equal(flowbaseHint.docKind, "flowbase");
  assert.equal(flowbaseHint.supportsWideTree, true);
});

test("Bucket fallback mirrors hydrate when active_mode is default but another bucket survives", () => {
  const fallbackBrowser = resolveBootWorkspaceHint({
    active_mode: "default",
    cobrowser: { open: true },
  });
  assert.equal(fallbackBrowser?.mode, "cobrowser");
  assert.equal(fallbackBrowser?.supportsWideTree, false);

  const fallbackOrder = resolveBootWorkspaceHint({
    active_mode: "default",
    coplanner: { project_ids: ["p1"] },
    cobrowser: { open: true },
  });
  assert.equal(fallbackOrder?.mode, "coplanner");
});

test("Unknown, null, empty, and unrecognized modes fail closed without guessing", () => {
  assert.equal(resolveBootWorkspaceHint(null), null);
  assert.equal(resolveBootWorkspaceHint(undefined), null);
  assert.equal(resolveBootWorkspaceHint("cowriter"), null);
  assert.equal(resolveBootWorkspaceHint({ active_mode: "default" }), null);
  assert.equal(
    resolveBootWorkspaceHint({
      active_mode: "unknown_future_mode",
      cobrowser: { open: true },
    }),
    null,
  );
  assert.equal(resolveBootWorkspaceHint({ layout_mode: "default", doc_ids: ["d1"] }), null);
  assert.equal(resolveBootWorkspaceHint({ layout_mode: "unknown", doc_ids: ["d1"] }), null);
});

test("Legacy single-slot layouts still resolve cleanly", () => {
  const cw = resolveBootWorkspaceHint({ layout_mode: "cowriter", doc_ids: ["d1"] });
  assert.equal(cw?.mode, "cowriter");
  assert.equal(cw?.skeletonVariant, "doc");

  const cb = resolveBootWorkspaceHint({ layout_mode: "cobrowser", open: true });
  assert.equal(cb?.mode, "cobrowser");
  assert.equal(cb?.supportsWideTree, false);
});

test("mergeCowriterLayoutUpdate handles full buckets, clears, and single-slot tool deltas", () => {
  const full = mergeCowriterLayoutUpdate(
    { active_mode: "cowriter", cowriter: { doc_ids: ["d1"] } },
    { active_mode: "cobrowser", cobrowser: { open: true } },
  );
  assert.deepEqual(full, { active_mode: "cobrowser", cobrowser: { open: true } });

  assert.equal(mergeCowriterLayoutUpdate(full, null), null);

  const mergedDelta = mergeCowriterLayoutUpdate(
    { active_mode: "cobrowser", cobrowser: { open: true } },
    { layout_mode: "coplanner", project_ids: ["p1"], active_project_id: "p1" },
  );
  assert.deepEqual(mergedDelta, {
    active_mode: "coplanner",
    cobrowser: { open: true },
    coplanner: { project_ids: ["p1"], active_project_id: "p1" },
  });

  const popped = mergeCowriterLayoutUpdate(mergedDelta, { layout_mode: "default" });
  assert.deepEqual(popped, {
    active_mode: "cobrowser",
    cobrowser: { open: true },
  });
});
