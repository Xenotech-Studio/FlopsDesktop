"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const { uninstallLocalSkillViaTrash } = require("../main/localSkillUninstall");

function makeTempWorkspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "flops-skill-trash-test-"));
  const ws = path.join(base, "workspace");
  fs.mkdirSync(ws, { recursive: true });
  return { base, ws };
}

function createSkillDir(ws, rootRel, slug, { withMd = true } = {}) {
  const skillRoot = path.join(ws, ...rootRel.split("/"));
  const dir = path.join(skillRoot, slug);
  fs.mkdirSync(dir, { recursive: true });
  if (withMd) {
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${slug}\n---\nbody\n`, "utf8");
  }
  fs.writeFileSync(path.join(dir, "generated.txt"), "artifact", "utf8");
  return { skillRoot, dir };
}

test("uninstallLocalSkillViaTrash ignores arbitrary UI paths, moves verified dir to trash, and triggers WS sync", async () => {
  const { base, ws } = makeTempWorkspace();
  try {
    const { skillRoot, dir } = createSkillDir(ws, ".flops/skills", "demo");
    const mockTrash = path.join(base, "mock-trash");
    fs.mkdirSync(mockTrash, { recursive: true });

    let forwardedPayload = null;
    let trashedPath = null;
    let syncCalls = 0;

    const res = await uninstallLocalSkillViaTrash({
      // Deliberately inject untrusted path fields from renderer to verify they are ignored
      payload: {
        skill_slug: "demo",
        skill_md_relative: ".flops/skills/demo/SKILL.md",
        path: "/etc/passwd",
        dirAbs: base,
        skill_dir_abs: ws,
      },
      resolveSkill: async (body) => {
        forwardedPayload = body;
        return {
          ok: true,
          skill_dir_abs: dir,
          skill_root_abs: skillRoot,
          workspace_root: ws,
          removed_relative: ".flops/skills/demo",
          skill_slug: "demo",
        };
      },
      trashItem: async (absPath) => {
        trashedPath = absPath;
        fs.renameSync(absPath, path.join(mockTrash, path.basename(absPath)));
      },
      syncWorkspaceSkills: async () => {
        syncCalls += 1;
        return { ok: true, synced: true };
      },
    });

    assert.deepEqual(forwardedPayload, {
      skill_slug: "demo",
      skill_md_relative: ".flops/skills/demo/SKILL.md",
    });
    assert.equal(trashedPath, dir);
    assert.equal(res.ok, true);
    assert.equal(res.trashed, true);
    assert.equal(res.synced, true);
    assert.equal(syncCalls, 1);
    assert.equal(fs.existsSync(dir), false);
    assert.equal(fs.existsSync(path.join(mockTrash, "demo", "generated.txt")), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("trash failure NEVER silently degrades to permanent deletion and leaves files intact", async () => {
  const { base, ws } = makeTempWorkspace();
  try {
    const { skillRoot, dir } = createSkillDir(ws, ".flops/skills", "precious");
    let syncCalls = 0;

    const res = await uninstallLocalSkillViaTrash({
      payload: {
        skill_slug: "precious",
        skill_md_relative: ".flops/skills/precious/SKILL.md",
      },
      resolveSkill: async () => ({
        ok: true,
        skill_dir_abs: dir,
        skill_root_abs: skillRoot,
        workspace_root: ws,
        removed_relative: ".flops/skills/precious",
        skill_slug: "precious",
      }),
      trashItem: async () => {
        throw new Error("Trash service unavailable");
      },
      syncWorkspaceSkills: async () => {
        syncCalls += 1;
        return { ok: true, synced: true };
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.trashed, false);
    assert.match(res.error, /移入系统废纸篓失败（未执行永久删除）/);
    assert.equal(syncCalls, 0);
    // Files MUST remain untouched on disk
    assert.equal(fs.existsSync(path.join(dir, "SKILL.md")), true);
    assert.equal(fs.existsSync(path.join(dir, "generated.txt")), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("main process defense-in-depth blocks symlinks, missing SKILL.md, nested subdirs, and outside roots even if Core misbehaves", async () => {
  const { base, ws } = makeTempWorkspace();
  try {
    const { skillRoot, dir: realSkill } = createSkillDir(ws, ".flops/skills", "real");
    const { dir: noMdDir } = createSkillDir(ws, ".flops/skills", "no-md", { withMd: false });
    const nestedDir = path.join(skillRoot, "parent", "child");
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(nestedDir, "SKILL.md"), "nested", "utf8");
    const outsideDir = path.join(base, "outside-skill");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "SKILL.md"), "outside", "utf8");
    const symLinkDir = path.join(skillRoot, "sym-link");
    fs.symlinkSync(realSkill, symLinkDir);

    let trashCalled = 0;
    const trashItem = async () => {
      trashCalled += 1;
    };

    // 1. Symlinked skill directory
    const rSym = await uninstallLocalSkillViaTrash({
      payload: { skill_slug: "sym-link" },
      resolveSkill: async () => ({
        ok: true,
        skill_dir_abs: symLinkDir,
        skill_root_abs: skillRoot,
        workspace_root: ws,
      }),
      trashItem,
    });
    assert.equal(rSym.ok, false);
    assert.match(rSym.error, /软链接/);

    // 2. Missing 1-level SKILL.md
    const rNoMd = await uninstallLocalSkillViaTrash({
      payload: { skill_slug: "no-md" },
      resolveSkill: async () => ({
        ok: true,
        skill_dir_abs: noMdDir,
        skill_root_abs: skillRoot,
        workspace_root: ws,
      }),
      trashItem,
    });
    assert.equal(rNoMd.ok, false);
    assert.match(rNoMd.error, /SKILL\.md/);

    // 3. Nested 2-level directory
    const rNested = await uninstallLocalSkillViaTrash({
      payload: { skill_slug: "child" },
      resolveSkill: async () => ({
        ok: true,
        skill_dir_abs: nestedDir,
        skill_root_abs: skillRoot,
        workspace_root: ws,
      }),
      trashItem,
    });
    assert.equal(rNested.ok, false);
    assert.match(rNested.error, /直接一级子目录/);

    // 4. Root outside workspace/.flops/skills or workspace/skills
    const rOutside = await uninstallLocalSkillViaTrash({
      payload: { skill_slug: "outside-skill" },
      resolveSkill: async () => ({
        ok: true,
        skill_dir_abs: outsideDir,
        skill_root_abs: base,
        workspace_root: ws,
      }),
      trashItem,
    });
    assert.equal(rOutside.ok, false);
    assert.match(rOutside.error, /安全校验未通过/);

    assert.equal(trashCalled, 0);
    assert.equal(fs.existsSync(realSkill), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("delete confirmation model displays exact path, artifact warning, and extra warnings for self-authored and legacy skills", async () => {
  const modelUrl = pathToFileURL(
    path.join(__dirname, "..", "src", "lib", "localSkillDeleteModel.mjs"),
  ).href;
  const { buildLocalSkillDeleteConfirmMessage } = await import(modelUrl);

  const managedMsg = buildLocalSkillDeleteConfirmMessage({
    workspaceRoot: "/Users/test/Projects",
    platform: "darwin",
    item: {
      skill_slug: "mineru",
      skill_md_relative: ".flops/skills/mineru/SKILL.md",
      skill_source: { source: "clawhub" },
    },
  });
  assert.match(managedMsg, /\/Users\/test\/Projects\/\.flops\/skills\/mineru/);
  assert.match(managedMsg, /废纸篓/);
  assert.match(managedMsg, /生成物/);
  assert.match(managedMsg, /ClawHub/);
  assert.doesNotMatch(managedMsg, /本机自建或非市场托管技能/);

  const selfAuthoredMsg = buildLocalSkillDeleteConfirmMessage({
    workspaceRoot: "/Users/test/Projects",
    platform: "win32",
    item: {
      skill_slug: "weather",
      skill_md_relative: ".flops/skills/weather/SKILL.md",
    },
  });
  assert.match(selfAuthoredMsg, /\/Users\/test\/Projects\/\.flops\/skills\/weather/);
  assert.match(selfAuthoredMsg, /回收站/);
  assert.match(selfAuthoredMsg, /本机自建或非市场托管技能/);
  assert.match(selfAuthoredMsg, /不会退化为永久删除/);

  const legacyMsg = buildLocalSkillDeleteConfirmMessage({
    workspaceRoot: "/Users/test/Projects",
    platform: "darwin",
    item: {
      skill_slug: "legacy-helper",
      skill_md_relative: "skills/legacy-helper/SKILL.md",
    },
  });
  assert.match(legacyMsg, /\/Users\/test\/Projects\/skills\/legacy-helper/);
  assert.match(legacyMsg, /兼容路径提示/);
});

test("SettingsSkillsDiscoverSection uses device_id (not executor_id) and guards shared devices on uninstall", () => {
  const src = fs.readFileSync(
    path.join(__dirname, "..", "src", "components", "SettingsSkillsDiscoverSection.jsx"),
    "utf8",
  );
  assert.doesNotMatch(src, /\bexecutor_id\s*:/);
  assert.match(src, /const body = \{ device_id: did \}/);
  assert.match(src, /共享执行端不允许卸载机主本地技能/);
});

test("executeLocalSkillDelete handles cancel, duplicate-click guard, failure, and success reload", async () => {
  const modelUrl = pathToFileURL(
    path.join(__dirname, "..", "src", "lib", "localSkillDeleteModel.mjs"),
  ).href;
  const { executeLocalSkillDelete } = await import(modelUrl);

  const item = { skill_slug: "demo", skill_md_relative: ".flops/skills/demo/SKILL.md" };
  const inFlightRef = { current: false };
  let ipcCalls = 0;
  let reloads = 0;

  // 1) User cancels confirm dialog -> zero IPC calls, zero reload
  const cancelled = await executeLocalSkillDelete({
    item,
    workspaceRoot: "/Users/test/Projects",
    platform: "darwin",
    inFlightRef,
    confirmFn: () => false,
    uninstallExecutorSkill: async () => {
      ipcCalls += 1;
      return { ok: true };
    },
    reload: async () => {
      reloads += 1;
    },
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(ipcCalls, 0);
  assert.equal(reloads, 0);

  // 2) Concurrent duplicate click while first delete is in-flight is ignored
  let releaseFirst = null;
  let successMsg = "";
  const p1 = executeLocalSkillDelete({
    item,
    workspaceRoot: "/Users/test/Projects",
    platform: "darwin",
    inFlightRef,
    confirmFn: () => true,
    uninstallExecutorSkill: () =>
      new Promise((resolve) => {
        ipcCalls += 1;
        releaseFirst = () => resolve({ ok: true, trashed: true });
      }),
    onSuccess: ({ message }) => {
      successMsg = message;
    },
    reload: async () => {
      reloads += 1;
    },
  });
  const dup = await executeLocalSkillDelete({
    item,
    workspaceRoot: "/Users/test/Projects",
    platform: "darwin",
    inFlightRef,
    confirmFn: () => true,
    uninstallExecutorSkill: async () => {
      ipcCalls += 1;
      return { ok: true };
    },
  });
  assert.equal(dup.status, "busy");
  assert.equal(ipcCalls, 1);
  releaseFirst();
  const r1 = await p1;
  assert.equal(r1.status, "deleted");
  assert.equal(reloads, 1);
  assert.match(successMsg, /已将「demo」移入废纸篓/);
  assert.equal(inFlightRef.current, false);

  // 3) Failure surfaces error and does NOT trigger reload
  let errText = "";
  const failed = await executeLocalSkillDelete({
    item,
    workspaceRoot: "/Users/test/Projects",
    platform: "darwin",
    inFlightRef,
    confirmFn: () => true,
    uninstallExecutorSkill: async () => ({
      ok: false,
      error: "移入系统废纸篓失败（未执行永久删除）：EACCES",
    }),
    onError: (t) => {
      errText = t;
    },
    reload: async () => {
      reloads += 1;
    },
  });
  assert.equal(failed.status, "failed");
  assert.match(errText, /未执行永久删除/);
  assert.equal(reloads, 1);
});

