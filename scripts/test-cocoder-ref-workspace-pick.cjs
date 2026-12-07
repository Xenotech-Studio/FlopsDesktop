// Real Electron integration test for code-reference click workspace承接
// (reusing CoBrowser showDocument's CocoderAddRootModal flow).
// Run from FlopsDesktop: node scripts/test-cocoder-ref-workspace-pick.cjs
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const out = fs.mkdtempSync(path.join(os.tmpdir(), "flops-coderef-pick-"));

fs.writeFileSync(
  path.join(out, "entry.jsx"),
  `
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import CodeRefPill from ${JSON.stringify(path.join(root, "src/flops-chat-ui/CodeRefPill.jsx"))};
import { CocoderRefContext } from ${JSON.stringify(path.join(root, "src/flops-chat-ui/CocoderRefContext.js"))};
import CocoderAddRootModal from ${JSON.stringify(path.join(root, "src/cocoder-ui-core/components/CocoderAddRootModal.jsx"))};
import CocoderFileView from ${JSON.stringify(path.join(root, "src/cocoder-ui-core/components/CocoderFileView.jsx"))};
import {
  cocoderStatFile,
  isPathWithinRoot,
  rootFromId,
  rootIdFor,
} from ${JSON.stringify(path.join(root, "src/cocoder-ui-core/lib/cocoderFs.js"))};
import {
  formatCocoderOpenErrorMessage,
  isUnknownStatToolError,
  mergePickModalDevices,
  normalizeRefLineRange,
  resolvePickedTargetPath,
  showDocReasonFromError,
  suggestRootDirForRef,
} from ${JSON.stringify(path.join(root, "src/cocoder-ui-core/lib/cocoderRefWorkspacePick.js"))};
import { useBrowserOcclusionClaim, useIsBrowserOccluded } from ${JSON.stringify(path.join(root, "src/lib/browserOcclusionRegistry.js"))};

const MOCK_FILES = {
  "dev_local:/ws/open/already.js": {
    path: "/ws/open/already.js",
    content: "line1\\nline2\\nline3\\nline4\\nline5\\n",
  },
  "dev_remote:/srv/repo/src/target.py": {
    path: "/srv/repo/src/target.py",
    content: Array.from({ length: 60 }, (_, i) => "py_line_" + (i + 1)).join("\\n") + "\\n",
  },
  "dev_shared@shared:owner_9:/shared/app/index.ts": {
    path: "/shared/app/index.ts",
    content: Array.from({ length: 40 }, (_, i) => "ts_line_" + (i + 1)).join("\\n") + "\\n",
  },
};

const MOCK_ERRORS = {
  "dev_remote:/secret/outside.txt": { status: 200, body: { ok: false, error: "Path is outside workspace root" } },
  "dev_offline:/srv/offline.py": { status: 400, body: { detail: "Executor dev_offline is offline" } },
  "dev_remote:/srv/missing.py": { status: 200, body: { ok: false, error: "File does not exist" } },
};

window.__fetchCalls = [];
window.fetch = async (url, init = {}) => {
  const u = String(url);
  const body = init.body ? JSON.parse(String(init.body)) : {};
  window.__fetchCalls.push({ url: u, body });
  const key = body.device_id + ":" + body.path;
  if (u.endsWith("/api/cocoder/stat_file")) {
    if (MOCK_ERRORS[key]) {
      const err = MOCK_ERRORS[key];
      return new Response(JSON.stringify(err.body), { status: err.status, headers: { "Content-Type": "application/json" } });
    }
    const f = MOCK_FILES[key];
    if (!f) {
      return new Response(JSON.stringify({ ok: false, error: "File does not exist" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, path: f.path, size_bytes: f.content.length, mtime: 1000, head_hash: 1 }), { status: 200 });
  }
  if (u.endsWith("/api/cocoder/list_dirs")) {
    const p = (body.paths && body.paths[0]) || "";
    return new Response(JSON.stringify({
      ok: true,
      results: {
        [p]: { ok: true, base_path: p, entries: [{ path: "sub", type: "dir", depth: 0 }] },
      },
    }), { status: 200 });
  }
  if (u.endsWith("/api/cocoder/read_file")) {
    const f = MOCK_FILES[key];
    if (!f) return new Response(JSON.stringify({ ok: false, error: "File does not exist" }), { status: 200 });
    return new Response(JSON.stringify({ ok: true, content: f.content }), { status: 200 });
  }
  return new Response(JSON.stringify({ ok: false, error: "not mocked: " + u }), { status: 404 });
};

const session = { server_base_url: "http://mock.local", access_token: "tok" };

function Harness() {
  const [layoutMode, setLayoutMode] = useState("cobrowser");
  const [rootIds, setRootIds] = useState([rootIdFor("dev_local", "/ws/open")]);
  const [activeFile, setActiveFile] = useState(null);
  const [revealTarget, setRevealTarget] = useState(null);
  const [pick, setPick] = useState(null);
  const [openAfterRoot, setOpenAfterRoot] = useState(null);
  const [toast, setToast] = useState("");
  // Intentionally omit dev_shared@shared:owner_9 initially to verify mergePickModalDevices prevents wrong-device fallback!
  const [devices] = useState([
    { deviceId: "dev_local", name: "Local Mac", online: true, capabilities: [] },
    { deviceId: "dev_remote", name: "Remote Linux", online: true, capabilities: [] },
  ]);

  const roots = useMemo(() => rootIds.map(rootFromId), [rootIds]);
  const rootsRef = useRef(roots);
  rootsRef.current = roots;
  const revealNonceRef = useRef(0);
  const pickNonceRef = useRef(0);
  const modalOpenCountRef = useRef(0);
  const openPickModal = useCallback((next) => {
    modalOpenCountRef.current += 1;
    setPick(next);
  }, []);

  useBrowserOcclusionClaim(!!pick);
  const browserOccluded = useIsBrowserOccluded();

  const isInWorkspace = useCallback((dev, p) => {
    return rootsRef.current.some((r) => r.deviceId === dev && isPathWithinRoot(p, r.path));
  }, []);

  const openNow = useCallback(({ deviceId, path, lineStart, lineEnd }) => {
    const { lineStart: ls, lineEnd: le } = normalizeRefLineRange(lineStart, lineEnd);
    setLayoutMode("cocoder");
    setActiveFile({ deviceId, path });
    revealNonceRef.current += 1;
    setRevealTarget({ nonce: revealNonceRef.current, fileKey: rootIdFor(deviceId, path), lineStart: ls, lineEnd: le });
  }, []);

  const openRef = useCallback(({ deviceId, path, lineStart, lineEnd } = {}) => {
    const dev = String(deviceId || "").trim();
    const p = String(path || "").trim();
    if (!dev || !p) return;
    if (isInWorkspace(dev, p)) {
      openNow({ deviceId: dev, path: p, lineStart, lineEnd });
      return;
    }
    const { lineStart: ls, lineEnd: le } = normalizeRefLineRange(lineStart, lineEnd);
    const nonce = ++pickNonceRef.current;
    void (async () => {
      let realPath = "";
      try {
        const stat = await cocoderStatFile({ session, deviceId: dev, path: p });
        if (stat && stat.path) realPath = stat.path;
      } catch (e) {
        if (pickNonceRef.current !== nonce) return;
        if (!isUnknownStatToolError(e)) {
          setToast(formatCocoderOpenErrorMessage(p, showDocReasonFromError(e)));
          return;
        }
      }
      if (pickNonceRef.current !== nonce) return;
      openPickModal({
        source: "coderef",
        deviceId: dev,
        dir: suggestRootDirForRef(realPath || p, "file"),
        target: { path: p, realPath, kind: "file", selection: { lineStart: ls, lineEnd: le } },
      });
    })();
  }, [isInWorkspace, openNow]);

  useEffect(() => {
    const t = openAfterRoot;
    if (!t) return;
    if (!roots.some((r) => r.id === t.rootId)) return;
    setOpenAfterRoot(null);
    void (async () => {
      try {
        await cocoderStatFile({ session, deviceId: t.deviceId, path: t.path });
      } catch (e) {
        if (!isUnknownStatToolError(e)) {
          setToast(formatCocoderOpenErrorMessage(t.path, showDocReasonFromError(e)));
          return;
        }
      }
      openNow({
        deviceId: t.deviceId,
        path: t.path,
        lineStart: t.selection?.lineStart,
        lineEnd: t.selection?.lineEnd,
      });
    })();
  }, [roots, openAfterRoot, openNow]);

  const modalDevices = useMemo(
    () => (pick ? mergePickModalDevices(devices, pick.deviceId, pick.deviceId) : devices),
    [devices, pick],
  );

  window.__state = { layoutMode, rootIds, activeFile, revealTarget, toast, browserOccluded, hasPick: !!pick, modalOpenCount: modalOpenCountRef.current };

  return (
    <CocoderRefContext.Provider value={openRef}>
      <div id="pills">
        <span id="pill-open"><CodeRefPill deviceId="dev_local" path="/ws/open/already.js" lineStart={3} lineEnd={4} /></span>
        <span id="pill-remote"><CodeRefPill deviceId="dev_remote" path="/srv/repo/src/target.py" lineStart={42} lineEnd={45} /></span>
        <span id="pill-shared"><CodeRefPill deviceId="dev_shared@shared:owner_9" path="/shared/app/index.ts" lineStart={22} lineEnd={25} /></span>
        <span id="pill-outside"><CodeRefPill deviceId="dev_remote" path="/secret/outside.txt" lineStart={1} lineEnd={1} /></span>
        <span id="pill-offline"><CodeRefPill deviceId="dev_offline" path="/srv/offline.py" lineStart={5} lineEnd={5} /></span>
        <span id="pill-missing"><CodeRefPill deviceId="dev_remote" path="/srv/missing.py" lineStart={9} lineEnd={9} /></span>
      </div>
      <div id="toast">{toast}</div>
      {activeFile ? (
        <div style={{ width: 600, height: 300 }}>
          <CocoderFileView session={session} file={activeFile} revealTarget={revealTarget} active />
        </div>
      ) : null}
      {pick ? (
        <CocoderAddRootModal
          key={pick.source + ":" + pick.deviceId + ":" + pick.dir + ":" + pick.target.path}
          session={session}
          devices={modalDevices}
          preferredDeviceIds={[pick.deviceId, "dev_local"]}
          initialPath={pick.dir}
          title="该路径不在已打开的工作区内 —— 选择要添加为工作区根的目录"
          confirmLabel="添加并打开"
          ariaLabel="选择要添加为工作区根的目录"
          onAdd={(dev, absPath) => {
            const p = pick;
            const id = rootIdFor(dev, absPath);
            setRootIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
            const res = resolvePickedTargetPath({ pickDeviceId: p.deviceId, pickedDeviceId: dev, pickedRootPath: absPath, target: p.target });
            if (!res.ok) {
              setPick(null);
              setToast(formatCocoderOpenErrorMessage(p.target.path, res.reason, { rootPath: absPath }));
              return;
            }
            setPick(null);
            setOpenAfterRoot({ rootId: id, deviceId: dev, path: res.path, selection: p.target.selection });
          }}
          onClose={() => setPick(null)}
        />
      ) : null}
    </CocoderRefContext.Provider>
  );
}

createRoot(document.getElementById("root")).render(<Harness />);
`,
);

fs.writeFileSync(
  path.join(out, "index.html"),
  '<meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>',
);

fs.writeFileSync(
  path.join(out, "probe.cjs"),
  `
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
app.disableHardwareAcceleration();
app.setPath("userData", ${JSON.stringify(out)});

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1000, height: 700, webPreferences: { backgroundThrottling: false } });
  try {
    await win.loadFile(${JSON.stringify(path.join(out, "index.html"))});
    const run = (s) => win.webContents.executeJavaScript(s);
    const wait = async (s, msg = s) => {
      for (let i = 0; i < 120; i++) {
        if (await run(s)) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error("timed out: " + msg + " state=" + JSON.stringify(await run("window.__state")));
    };

    // 1. Out-of-workspace cross-device ref -> opens CocoderAddRootModal with target device & parent dir, claims browser occlusion
    await run('document.querySelector("#pill-remote button").click()');
    await wait('!!document.querySelector(".cocoder-add-modal")', "modal open for remote ref");
    let st = await run('({ st: window.__state, dev: document.querySelector(".cocoder-add-select").value, input: document.querySelector(".cocoder-add-input").value, title: document.querySelector(".cocoder-add-title").textContent, confirm: document.querySelector(".cocoder-add-confirm").textContent })');
    assert.equal(st.dev, "dev_remote");
    assert.equal(st.input, "/srv/repo/src");
    assert.equal(st.confirm, "添加并打开");
    assert.equal(st.st.browserOccluded, true);
    assert.equal(st.st.layoutMode, "cobrowser"); // not switched before confirm!

    // 2. Cancel does NOT change layout mode, roots, active file, or toast; releases occlusion
    await run('document.querySelector(".cocoder-add-cancel").click()');
    await wait('!document.querySelector(".cocoder-add-modal")', "modal closed on cancel");
    st = await run("window.__state");
    assert.equal(st.layoutMode, "cobrowser");
    assert.equal(st.rootIds.length, 1);
    assert.equal(st.activeFile, null);
    assert.equal(st.browserOccluded, false);
    assert.equal(st.toast, "");

    // 3. Error cases (outside executor workspace root, offline executor, missing file) -> no modal, clear toast, state unchanged
    for (const [sel, pattern] of [
      ["#pill-outside", /无权访问|超出执行端工作区/],
      ["#pill-offline", /离线或不可用/],
      ["#pill-missing", /不存在/],
    ]) {
      await run('document.querySelector(' + JSON.stringify(sel + " button") + ').click()');
      await wait('document.querySelector("#toast").textContent.length > 0', "toast for " + sel);
      const toastText = await run('document.querySelector("#toast").textContent');
      assert.match(toastText, pattern);
      st = await run("window.__state");
      assert.equal(st.hasPick, false);
      assert.equal(st.layoutMode, "cobrowser");
      assert.equal(st.rootIds.length, 1);
    }

    // 4. Cross-device mismatch in modal: user picks wrong device (dev_local) -> does NOT switch mode or open file, shows clear toast
    await run('document.querySelector("#pill-remote button").click()');
    await wait('!!document.querySelector(".cocoder-add-modal")', "modal reopen");
    await run('const sel = document.querySelector(".cocoder-add-select"); sel.value = "dev_local"; sel.dispatchEvent(new Event("change", { bubbles: true }));');
    await run('document.querySelector(".cocoder-add-confirm").click()');
    await wait('!document.querySelector(".cocoder-add-modal")', "modal closed after mismatch");
    st = await run("window.__state");
    assert.equal(st.layoutMode, "cobrowser");
    assert.equal(st.activeFile, null);
    assert.match(st.toast, /另一台执行端/);

    // 5. Confirm parent root (/srv/repo) on target device (dev_remote) -> adds root, switches to cocoder, opens original file + reveals lines 42-45 in real CocoderFileView
    await run('document.querySelector("#pill-remote button").click()');
    await wait('!!document.querySelector(".cocoder-add-modal")', "modal open for confirm");
    await run('const inp = document.querySelector(".cocoder-add-input"); const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; setter.call(inp, "/srv/repo"); inp.dispatchEvent(new Event("input", { bubbles: true }));');
    await wait('document.querySelector(".cocoder-add-input").value === "/srv/repo"');
    await run('document.querySelector(".cocoder-add-confirm").click()');
    await wait('window.__state.layoutMode === "cocoder" && window.__state.activeFile?.path === "/srv/repo/src/target.py"', "file opened after add root");
    await wait('document.body.textContent.includes("py_line_42")', "CocoderFileView loaded file");
    await wait('document.querySelectorAll(".cocoder-reveal-line").length > 0', "line 42-45 revealed in CocoderFileView");
    st = await run("window.__state");
    assert.equal(st.activeFile.deviceId, "dev_remote");
    assert.equal(st.revealTarget.lineStart, 42);
    assert.equal(st.revealTarget.lineEnd, 45);

    // 6. Shared device not yet in stale device list -> pre-selected via mergePickModalDevices, confirm opens & reveals lines 22-25!
    await run('document.querySelector("#pill-shared button").click()');
    await wait('!!document.querySelector(".cocoder-add-modal")', "modal open for shared device");
    const sharedDev = await run('document.querySelector(".cocoder-add-select").value');
    assert.equal(sharedDev, "dev_shared@shared:owner_9");
    await run('document.querySelector(".cocoder-add-confirm").click()');
    await wait('window.__state.activeFile?.deviceId === "dev_shared@shared:owner_9" && window.__state.activeFile?.path === "/shared/app/index.ts"', "shared file opened");
    await wait('document.body.textContent.includes("ts_line_22")', "shared file loaded");
    await wait('document.querySelectorAll(".cocoder-reveal-line").length > 0', "shared file line 22-25 revealed via revealFileKeyMatches");

    // 7. Already-open workspace ref fast path -> zero modal, opens immediately with line 3-4!
    const modalCountBefore = await run("window.__state.modalOpenCount");
    await run('document.querySelector("#pill-open button").click()');
    await wait('window.__state.activeFile?.path === "/ws/open/already.js"', "fast path opened");
    await wait('document.body.textContent.includes("line3") && document.querySelectorAll(".cocoder-reveal-line").length > 0', "fast path line 3-4 revealed");
    st = await run("window.__state");
    assert.equal(st.modalOpenCount, modalCountBefore, "already-open workspace ref must not open workspace picker modal");
    assert.equal(st.hasPick, false);
    assert.equal(st.revealTarget.lineStart, 3);
    assert.equal(st.revealTarget.lineEnd, 4);

    console.log("PASS real Electron code-ref workspace pick: cross-device, shared device reveal, cancel no-op, error feedback, wrong-device guard, fast-path no-regression");
    app.exit(0);
  } catch (e) {
    console.error(e);
    app.exit(1);
  }
});
`,
);

const base = require(path.join(root, "config/webpack.config"));
require("webpack")(
  {
    ...base,
    mode: "development",
    entry: path.join(out, "entry.jsx"),
    output: { path: out, filename: "bundle.js" },
    plugins: [],
    devtool: false,
    resolveLoader: { modules: [path.join(root, "node_modules")] },
  },
  (error, stats) => {
    if (error || stats.hasErrors()) {
      console.error(error || stats.toString({ all: false, errors: true }));
      process.exitCode = 1;
      return;
    }
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    try {
      process.exitCode =
        spawnSync(require("electron"), [path.join(out, "probe.cjs"), "--user-data-dir=" + out], {
          env,
          stdio: "inherit",
          timeout: 60000,
        }).status ?? 1;
    } finally {
      try {
        fs.rmSync(out, { recursive: true, force: true });
      } catch (_e) {}
    }
  },
);
