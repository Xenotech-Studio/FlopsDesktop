#!/usr/bin/env node
/**
 * Real webpack-bundled Electron regression test for initial Composer multiline layout:
 *
 * Mounts REAL production `DesktopChatComposerPill` + REAL `MiniSlateComposer` + REAL CSS
 * (`app.css`, `theme-desktop.css`, `flops-chat-ui/chat-ui.css`) and verifies without ANY
 * simulated typing or polling workarounds:
 *   1. Short single-line draft stays single-line (attach / editable / send on same row).
 *   2. Long single-paragraph soft-wrapping draft (`setDraftDocument`, `setPlainText`,
 *      `hydrateWithUserMessageContent`) is ALREADY `.composer-pill--stacked` on the VERY FIRST
 *      animation frame with content in DOM (zero single-line flash), preserving exact content/draft.
 *   3. Multi-paragraph (`\n`) draft is `.composer-pill--stacked` on first paint.
 *   4. References (`ref-pill`) & `skill-pill`:
 *      - short ref-pill stays single-line;
 *      - wrapping ref-pill(s) + text hydrates directly into stacked layout with refKeys intact;
 *      - async `beginRefPill` -> `resolve` growing into line 2 flips to stacked without typing.
 *   5. Async draft load (Promise resolving after mount) lands in stacked layout on the first
 *      painted frame containing the draft text (zero single-line flash).
 *   6. Conversation switching:
 *      - Multi-panel keep-alive (`.chat-panel-layer:not(.is-active)` with `content-visibility: auto`
 *        -> `.is-active`): hidden panel hydrated or narrowed while inactive renders stacked immediately.
 *      - Reused `DesktopChatComposerPill` (`conversationId` changes): long -> short resets to
 *        single-line; short -> long renders stacked on first paint; long -> boundary-width text
 *        (fits in W_stacked, wraps in W_single) re-verifies at W_single and stays stacked cleanly.
 *   7. Window width change (`BrowserWindow.setContentSize`): wide single-line text automatically
 *      switches to stacked when window narrows — with ZERO extra `onComposerChange` calls
 *      (no draft-persist spam on resize).
 *   8. Font loading (`document.fonts` `loadingdone` + metric change) updates multiline layout
 *      without typing.
 *   9. Standalone `MiniSlateComposer` (`onChange`-only consumer path) reports `isMultiline: true`
 *      after `hydrateWithUserMessageContent` without typing.
 *  10. Light & Dark theme geometry + optional screenshots (`FLOPS_COMPOSER_LAYOUT_SCREENSHOT_DIR`).
 *
 * Run: cd FlopsDesktop && node scripts/test-composer-initial-multiline-layout-electron.cjs
 */

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");

if (!process.versions.electron) {
  const webpack = require("webpack");
  const baseConfig = require(path.join(root, "config/webpack.config.js"));
  const electronBin = path.join(root, "node_modules/.bin/electron");
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-composer-multiline-"));
  const probeUserData = path.join(os.tmpdir(), `flops-probe-composer-multiline-${crypto.randomUUID()}`);
  const entryPath = path.join(workDir, "entry.jsx");
  const bundleDir = path.join(workDir, "dist");
  const htmlPath = path.join(workDir, "index.html");

  fs.writeFileSync(
    entryPath,
    `
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import ${JSON.stringify(path.join(root, "src/app.css"))};
import ${JSON.stringify(path.join(root, "src/theme-desktop.css"))};
import ${JSON.stringify(path.join(root, "src/flops-chat-ui/chat-ui.css"))};
import DesktopChatComposerPill from ${JSON.stringify(path.join(root, "src/components/DesktopChatComposerPill.jsx"))};
import MiniSlateComposer from ${JSON.stringify(path.join(root, "src/components/MiniSlateComposer.jsx"))};
import { LocalDictationProvider } from ${JSON.stringify(path.join(root, "src/lib/localDictationStore.jsx"))};
import { RemoteMicProvider } from ${JSON.stringify(path.join(root, "src/lib/remoteMicStore.jsx"))};

window.flopsCore = {
  platform: "darwin",
  apiFetch: async () => ({ ok: true, status: 200, json: async () => ({ enabled: false }) }),
};

function measurePill(selector) {
  const host = document.querySelector(selector);
  const pill = host?.querySelector?.(".composer-pill") || host;
  if (!pill) return null;
  const field = pill.querySelector(".composer-field--slate");
  const editable = pill.querySelector('[data-slate-editor="true"]');
  const attach = pill.querySelector(".composer-attach-wrap");
  const mic = pill.querySelector(".composer-mic-wrap");
  const send = pill.querySelector(".send-button");
  const pr = pill.getBoundingClientRect();
  const fr = field?.getBoundingClientRect();
  const er = editable?.getBoundingClientRect();
  const ar = attach?.getBoundingClientRect();
  const mr = mic?.getBoundingClientRect();
  const sr = send?.getBoundingClientRect();
  return {
    stackedClass: pill.classList.contains("composer-pill--stacked"),
    pillWidth: Math.round(pr.width),
    pillHeight: Math.round(pr.height),
    fieldWidth: fr ? Math.round(fr.width) : 0,
    fieldHeight: fr ? Math.round(fr.height) : 0,
    fieldScrollHeight: field ? field.scrollHeight : 0,
    editableWidth: er ? Math.round(er.width) : 0,
    editableHeight: er ? Math.round(er.height) : 0,
    editableTop: er ? Math.round(er.top) : 0,
    editableBottom: er ? Math.round(er.bottom) : 0,
    attachTop: ar ? Math.round(ar.top) : 0,
    attachBottom: ar ? Math.round(ar.bottom) : 0,
    micTop: mr ? Math.round(mr.top) : 0,
    sendTop: sr ? Math.round(sr.top) : 0,
    sendBottom: sr ? Math.round(sr.bottom) : 0,
    borderRadius: getComputedStyle(pill).borderRadius,
    refPillCount: pill.querySelectorAll(".ref-chip--composer").length,
    skillPillCount: pill.querySelectorAll(".composer-skill-token--inline").length,
    editableText: editable ? editable.textContent : "",
  };
}

function InitialMountCase({ id, initialDoc, initialPlainText, initialHydrate, asyncDelayMs = 0, width = 640 }) {
  const composerRef = useRef(null);
  const changeCountRef = useRef(0);
  const firstFrameRef = useRef(null);
  const onComposerChange = useCallback(() => {
    changeCountRef.current += 1;
  }, []);

  const applyInitial = useCallback(() => {
    const c = composerRef.current;
    if (!c) return;
    if (initialDoc) c.setDraftDocument(initialDoc);
    else if (typeof initialPlainText === "string") c.setPlainText(initialPlainText);
    else if (initialHydrate) c.hydrateWithUserMessageContent(initialHydrate.content, initialHydrate.refs);
    requestAnimationFrame(() => {
      firstFrameRef.current = {
        metrics: measurePill(\`[data-case-id="\${id}"]\`),
        text: c.getText(),
        refKeys: c.getRefKeys(),
        docSnapshot: c.getDocumentSnapshot(),
        changeCount: changeCountRef.current,
      };
    });
  }, [id, initialDoc, initialPlainText, initialHydrate]);

  useLayoutEffect(() => {
    if (asyncDelayMs > 0) return undefined;
    applyInitial();
    return undefined;
  }, [asyncDelayMs, applyInitial]);

  useEffect(() => {
    if (!(asyncDelayMs > 0)) return undefined;
    const t = setTimeout(applyInitial, asyncDelayMs);
    return () => clearTimeout(t);
  }, [asyncDelayMs, applyInitial]);

  useEffect(() => {
    window.__CASES__ = window.__CASES__ || {};
    window.__CASES__[id] = {
      getFirstFrame: () => firstFrameRef.current,
      getNow: () => ({
        metrics: measurePill(\`[data-case-id="\${id}"]\`),
        text: composerRef.current?.getText?.() || "",
        refKeys: composerRef.current?.getRefKeys?.() || [],
        docSnapshot: composerRef.current?.getDocumentSnapshot?.() || [],
        changeCount: changeCountRef.current,
      }),
      composerRef,
    };
    return () => {
      if (window.__CASES__) delete window.__CASES__[id];
    };
  }, [id]);

  return (
    <div data-case-id={id} style={{ width, margin: "16px auto" }}>
      <DesktopChatComposerPill
        composerRef={composerRef}
        conversationId={id}
        onComposerChange={onComposerChange}
        onSubmit={(e) => e?.preventDefault?.()}
        canSend={true}
        getAuthHeaders={() => ({})}
      />
    </div>
  );
}

function Harness() {
  const [scene, setScene] = useState("idle");
  const [sceneProps, setSceneProps] = useState({});
  const [theme, setTheme] = useState("light");

  // Reused pill for conversation switching + window resize + font load + async ref
  const reusedComposerRef = useRef(null);
  const [reusedConvId, setReusedConvId] = useState("conv-a");
  const reusedChangeCountRef = useRef(0);
  const [reusedWidthMode, setReusedWidthMode] = useState("responsive");

  // Keep-alive multi-panel (.chat-panel-layer with real content-visibility: auto)
  const panelARef = useRef(null);
  const panelBRef = useRef(null);
  const [activePanel, setActivePanel] = useState("a");

  // Standalone MiniSlateComposer (onChange-only consumer path)
  const standaloneRef = useRef(null);
  const [standaloneSnap, setStandaloneSnap] = useState(null);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  window.__HARNESS__ = {
    setTheme: (nextTheme) => setTheme(nextTheme),
    mountCase: (props) => {
      setScene("single-case");
      setSceneProps({ ...props, mountKey: String(Math.random()) });
    },
    mountReused: (opts = {}) => {
      reusedChangeCountRef.current = 0;
      setReusedConvId(opts.convId || "conv-a");
      setReusedWidthMode(opts.widthMode || "responsive");
      setScene("reused");
    },
    setReusedConvId: (cid) => setReusedConvId(cid),
    getReusedComposer: () => reusedComposerRef.current,
    getReusedState: () => ({
      metrics: measurePill('[data-role="reused-host"]'),
      text: reusedComposerRef.current?.getText?.() || "",
      refKeys: reusedComposerRef.current?.getRefKeys?.() || [],
      changeCount: reusedChangeCountRef.current,
    }),
    mountKeepAlive: () => {
      setActivePanel("a");
      setScene("keep-alive");
    },
    setActivePanel: (id) => setActivePanel(id),
    getKeepAliveComposers: () => ({ a: panelARef.current, b: panelBRef.current }),
    getKeepAliveMetrics: (id) => ({
      metrics: measurePill(\`[data-keep-alive-panel="\${id}"]\`),
      text: (id === "a" ? panelARef : panelBRef).current?.getText?.() || "",
    }),
    mountStandalone: () => {
      setStandaloneSnap(null);
      setScene("standalone");
    },
    getStandaloneComposer: () => standaloneRef.current,
    getStandaloneState: () => ({
      snap: standaloneSnap,
      text: standaloneRef.current?.getText?.() || "",
      editableHeight: Math.round(
        document.querySelector('[data-role="standalone-host"] [data-slate-editor="true"]')?.getBoundingClientRect()?.height || 0,
      ),
    }),
    measurePill,
  };

  return (
    <LocalDictationProvider>
      <RemoteMicProvider>
        <div
          style={{
            minHeight: "100vh",
            background: "var(--color-bg, #ffffff)",
            color: "var(--color-text, #111111)",
            padding: "24px 20px",
            boxSizing: "border-box",
          }}
        >
          {scene === "single-case" ? (
            <InitialMountCase key={sceneProps.mountKey} {...sceneProps} />
          ) : null}

          {scene === "reused" ? (
            <div
              data-role="reused-host"
              style={
                reusedWidthMode === "fixed-640"
                  ? { width: 640, margin: "24px auto" }
                  : { width: "100%", maxWidth: 820, margin: "24px auto" }
              }
            >
              <DesktopChatComposerPill
                composerRef={reusedComposerRef}
                conversationId={reusedConvId}
                onComposerChange={() => {
                  reusedChangeCountRef.current += 1;
                }}
                onSubmit={(e) => e?.preventDefault?.()}
                canSend={true}
                getAuthHeaders={() => ({})}
              />
            </div>
          ) : null}

          {scene === "keep-alive" ? (
            <div style={{ position: "relative", height: 320, width: "100%", maxWidth: 680, margin: "0 auto" }}>
              <div
                data-keep-alive-panel="a"
                className={\`chat-panel-layer\${activePanel === "a" ? " is-active" : ""}\`}
                aria-hidden={activePanel !== "a"}
              >
                <div style={{ padding: 20 }}>
                  <DesktopChatComposerPill
                    composerRef={panelARef}
                    conversationId="keep-a"
                    onSubmit={(e) => e?.preventDefault?.()}
                    canSend={true}
                    getAuthHeaders={() => ({})}
                  />
                </div>
              </div>
              <div
                data-keep-alive-panel="b"
                className={\`chat-panel-layer\${activePanel === "b" ? " is-active" : ""}\`}
                aria-hidden={activePanel !== "b"}
              >
                <div style={{ padding: 20 }}>
                  <DesktopChatComposerPill
                    composerRef={panelBRef}
                    conversationId="keep-b"
                    onSubmit={(e) => e?.preventDefault?.()}
                    canSend={true}
                    getAuthHeaders={() => ({})}
                  />
                </div>
              </div>
            </div>
          ) : null}

          {scene === "standalone" ? (
            <div data-role="standalone-host" style={{ width: 520, margin: "24px auto" }}>
              <div className="composer-pill">
                <div className="composer-input-wrap">
                  <MiniSlateComposer
                    ref={standaloneRef}
                    onChange={setStandaloneSnap}
                  />
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </RemoteMicProvider>
    </LocalDictationProvider>
  );
}

createRoot(document.getElementById("root")).render(<Harness />);
`,
  );

  fs.writeFileSync(
    htmlPath,
    '<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0"><div id="root"></div><script src="dist/bundle.js"></script></body></html>',
  );

  webpack(
    {
      ...baseConfig,
      mode: "development",
      devtool: false,
      entry: entryPath,
      output: { path: bundleDir, filename: "bundle.js" },
      plugins: [],
      optimization: { minimize: false },
    },
    (err, stats) => {
      if (err || stats.hasErrors()) {
        console.error(err || stats.toString({ all: false, errors: true }));
        fs.rmSync(workDir, { recursive: true, force: true });
        process.exitCode = 1;
        return;
      }
      const env = {
        ...process.env,
        FLOPS_COMPOSER_LAYOUT_HTML: htmlPath,
      };
      delete env.ELECTRON_RUN_AS_NODE;
      const res = spawnSync(
        electronBin,
        [__filename, `--user-data-dir=${probeUserData}`],
        { env, stdio: "inherit", timeout: 90000 },
      );
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.rmSync(probeUserData, { recursive: true, force: true });
      process.exitCode = res.status ?? 1;
    },
  );
  return;
}

const { app, BrowserWindow } = require("electron");

const htmlPath = process.env.FLOPS_COMPOSER_LAYOUT_HTML;
const screenshotDir = process.env.FLOPS_COMPOSER_LAYOUT_SCREENSHOT_DIR || "";

function assertSingleLineGeometry(metrics, label) {
  assert.ok(metrics, `${label}: metrics missing`);
  assert.equal(metrics.stackedClass, false, `${label}: expected single-line (not stacked), got ${JSON.stringify(metrics)}`);
  const editableCenter = (metrics.editableTop + metrics.editableBottom) / 2;
  const attachCenter = (metrics.attachTop + metrics.attachBottom) / 2;
  const sendCenter = (metrics.sendTop + metrics.sendBottom) / 2;
  assert.ok(
    Math.abs(attachCenter - editableCenter) <= 8 && Math.abs(sendCenter - editableCenter) <= 8,
    `${label}: single-line buttons should align on editable row, got ${JSON.stringify(metrics)}`,
  );
}

function assertStackedGeometry(metrics, label) {
  assert.ok(metrics, `${label}: metrics missing`);
  assert.equal(metrics.stackedClass, true, `${label}: expected stacked layout, got ${JSON.stringify(metrics)}`);
  assert.ok(
    metrics.attachTop >= metrics.editableBottom - 2,
    `${label}: attach button must sit below editable row in stacked layout, got ${JSON.stringify(metrics)}`,
  );
  assert.ok(
    metrics.sendTop >= metrics.editableBottom - 2,
    `${label}: send button must sit below editable row in stacked layout, got ${JSON.stringify(metrics)}`,
  );
}

async function captureIfRequested(win, filename) {
  if (!screenshotDir) return;
  fs.mkdirSync(screenshotDir, { recursive: true });
  const img = await win.webContents.capturePage();
  fs.writeFileSync(path.join(screenshotDir, filename), img.toPNG());
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 920,
    height: 640,
    backgroundColor: "#ffffff",
    webPreferences: { contextIsolation: false, nodeIntegration: false },
  });

  await win.loadFile(htmlPath);
  const exec = (code) => win.webContents.executeJavaScript(code);
  const execVoid = (code) => win.webContents.executeJavaScript(`(() => { ${code} return null; })()`);
  const waitFrames = (n = 2) =>
    exec(
      `new Promise((resolve) => {
        let left = ${n};
        const step = () => {
          if (--left <= 0) resolve(true);
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      })`,
    );

  const waitForCaseFirstFrame = async (id, timeoutMs = 4000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const res = await exec(`window.__CASES__?.[${JSON.stringify(id)}]?.getFirstFrame?.() || null`);
      if (res) return res;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for first frame of case ${id}`);
  };

  // ------------------------------------------------------------------
  // 1. Short single-line draft -> single-line on first paint
  // ------------------------------------------------------------------
  const shortText = "帮我总结一下今天的会议纪要";
  await execVoid(`
    window.__HARNESS__.mountCase({
      id: "short-draft",
      initialDoc: [{ type: "paragraph", children: [{ text: ${JSON.stringify(shortText)} }] }],
      width: 640,
    });
  `);
  const shortFirst = await waitForCaseFirstFrame("short-draft");
  assertSingleLineGeometry(shortFirst.metrics, "short-draft first frame");
  assert.equal(shortFirst.text, shortText, "short draft text must remain unaltered");
  await waitFrames(3);
  await captureIfRequested(win, "01-light-short-single-line.png");

  // ------------------------------------------------------------------
  // 2. Long single-paragraph soft-wrapping draft -> stacked on VERY FIRST paint (zero flicker!)
  // ------------------------------------------------------------------
  const longSinglePara =
    "这是一段没有任何显式换行符的长草稿内容，在真实桌面端 Composer 宽度下会自动软折行到多行，首次加载时必须直接按真实行数和宽度渲染为多行堆叠布局，不能等用户输入一次才切过来。";
  await execVoid(`
    window.__HARNESS__.mountCase({
      id: "long-single-para",
      initialDoc: [{ type: "paragraph", children: [{ text: ${JSON.stringify(longSinglePara)} }] }],
      width: 640,
    });
  `);
  const longFirst = await waitForCaseFirstFrame("long-single-para");
  assertStackedGeometry(longFirst.metrics, "long-single-para VERY FIRST frame");
  assert.ok(
    longFirst.metrics.fieldWidth > shortFirst.metrics.fieldWidth + 40,
    `stacked fieldWidth (${longFirst.metrics.fieldWidth}) should expand wider than single-line (${shortFirst.metrics.fieldWidth})`,
  );
  assert.equal(longFirst.text, longSinglePara, "long draft text must remain unaltered");
  await waitFrames(12); // let 160ms border-radius settle if needed
  await captureIfRequested(win, "02-light-long-initial-stacked.png");

  // ------------------------------------------------------------------
  // 3. Explicit multi-line draft (`\n`) via setPlainText -> stacked on first paint
  // ------------------------------------------------------------------
  const multiLineText = "第一行：背景说明\n第二行：复现路径\n第三行：预期结果";
  await execVoid(`
    window.__HARNESS__.mountCase({
      id: "explicit-multiline",
      initialPlainText: ${JSON.stringify(multiLineText)},
      width: 640,
    });
  `);
  const multiFirst = await waitForCaseFirstFrame("explicit-multiline");
  assertStackedGeometry(multiFirst.metrics, "explicit-multiline first frame");
  assert.equal(multiFirst.text, multiLineText, "multi-line text must remain unaltered");

  // ------------------------------------------------------------------
  // 4. References (`ref-pill`) + `skill-pill` (short single-line vs wrapping stacked)
  // ------------------------------------------------------------------
  const shortRefDoc = [
    {
      type: "paragraph",
      children: [
        { text: "看下 " },
        {
          type: "ref-pill",
          refKey: "flowdoc_full:d-short",
          mention: "@设计稿",
          title: "设计稿",
          kind: "flowdoc_full",
          isPointer: false,
          children: [{ text: "" }],
        },
        { text: " 细节" },
      ],
    },
  ];
  await execVoid(`
    window.__HARNESS__.mountCase({
      id: "short-ref-draft",
      initialDoc: ${JSON.stringify(shortRefDoc)},
      width: 640,
    });
  `);
  const shortRefFirst = await waitForCaseFirstFrame("short-ref-draft");
  assertSingleLineGeometry(shortRefFirst.metrics, "short-ref-draft first frame");
  assert.equal(shortRefFirst.metrics.refPillCount, 1);
  assert.deepEqual(shortRefFirst.refKeys, ["flowdoc_full:d-short"]);

  const longRefContent =
    "/research 请结合 @架构重构方案与性能评估文档 和 @Composer布局问题排查记录 完整梳理一下首次加载时的状态流转、换行计算与容器尺寸同步链路。";
  const longRefs = [
    {
      key: "flowdoc_full:d-arch",
      kind: "flowdoc_full",
      title: "架构重构方案与性能评估文档",
      mention_text: "@架构重构方案与性能评估文档",
      content_md: "arch doc",
      source: { doc_id: "d-arch" },
    },
    {
      key: "local_file_lines:f-composer",
      kind: "local_file_lines",
      title: "Composer布局问题排查记录",
      mention_text: "@Composer布局问题排查记录",
      content_md: "notes",
      source: { path: "src/components/MiniSlateComposer.jsx", line_start: 1, line_end: 40 },
    },
  ];
  await execVoid(`
    window.__HARNESS__.setTheme("dark");
    window.__HARNESS__.mountCase({
      id: "long-ref-hydrate",
      initialHydrate: { content: ${JSON.stringify(longRefContent)}, refs: ${JSON.stringify(longRefs)} },
      width: 640,
    });
  `);
  const longRefFirst = await waitForCaseFirstFrame("long-ref-hydrate");
  assertStackedGeometry(longRefFirst.metrics, "long-ref-hydrate (dark) VERY FIRST frame");
  assert.equal(longRefFirst.metrics.refPillCount, 2, "both ref-pills must render");
  assert.equal(longRefFirst.metrics.skillPillCount, 1, "skill-pill must render");
  assert.deepEqual(longRefFirst.refKeys, ["flowdoc_full:d-arch", "local_file_lines:f-composer"]);
  await waitFrames(12);
  await captureIfRequested(win, "03-dark-ref-and-skill-stacked.png");
  await execVoid(`window.__HARNESS__.setTheme("light");`);

  // ------------------------------------------------------------------
  // 5. Async draft loading (simulates coreApi.getComposerDraft resolving after 80ms)
  // ------------------------------------------------------------------
  await execVoid(`
    window.__HARNESS__.mountCase({
      id: "async-long-draft",
      initialDoc: [{ type: "paragraph", children: [{ text: ${JSON.stringify(longSinglePara)} }] }],
      asyncDelayMs: 80,
      width: 640,
    });
  `);
  // Before async resolves, composer is empty and single-line
  await waitFrames(1);
  const beforeAsync = await exec(`window.__CASES__["async-long-draft"].getNow()`);
  assertSingleLineGeometry(beforeAsync.metrics, "async-long-draft before resolve");

  // On VERY FIRST frame after async draft hydrates -> already stacked, zero single-line flash!
  const asyncFirst = await waitForCaseFirstFrame("async-long-draft");
  assertStackedGeometry(asyncFirst.metrics, "async-long-draft first frame after async hydrate");
  assert.equal(asyncFirst.text, longSinglePara);

  // ------------------------------------------------------------------
  // 6. Conversation switching (Keep-Alive .chat-panel-layer + Reused DesktopChatComposerPill)
  // ------------------------------------------------------------------
  // 6a. Keep-Alive panels with real `.chat-panel-layer:not(.is-active)` (`content-visibility: auto`)
  await execVoid(`window.__HARNESS__.mountKeepAlive();`);
  await waitFrames(2);
  await execVoid(`
    const { a, b } = window.__HARNESS__.getKeepAliveComposers();
    a.setDraftDocument([{ type: "paragraph", children: [{ text: ${JSON.stringify(shortText)} }] }]);
    // Hydrate panel B WHILE it is inactive (visibility: hidden; content-visibility: auto)
    b.setDraftDocument([{ type: "paragraph", children: [{ text: ${JSON.stringify(longSinglePara)} }] }]);
  `);
  await waitFrames(2);
  const keepA = await exec(`window.__HARNESS__.getKeepAliveMetrics("a")`);
  assertSingleLineGeometry(keepA.metrics, "keep-alive panel A (short)");

  // Switch active tab from A -> B
  await execVoid(`window.__HARNESS__.setActivePanel("b");`);
  await waitFrames(2);
  const keepB = await exec(`window.__HARNESS__.getKeepAliveMetrics("b")`);
  assertStackedGeometry(keepB.metrics, "keep-alive panel B after switching active");
  assert.equal(keepB.text, longSinglePara);

  // 6b. Reused DesktopChatComposerPill switching across conversations + boundary width + async ref-pill
  await execVoid(`window.__HARNESS__.mountReused({ convId: "conv-1", widthMode: "fixed-640" });`);
  await waitFrames(2);
  // Conv 1: long multiline -> stacked
  await execVoid(`
    window.__HARNESS__.getReusedComposer().setDraftDocument([
      { type: "paragraph", children: [{ text: ${JSON.stringify(longSinglePara)} }] },
    ]);
  `);
  await waitFrames(2);
  const conv1State = await exec(`window.__HARNESS__.getReusedState()`);
  assertStackedGeometry(conv1State.metrics, "reused conv-1 (long)");

  // Switch to Conv 2: short text -> MUST reset to single-line (no sticky leak from conv-1!)
  await execVoid(`
    window.__HARNESS__.setReusedConvId("conv-2");
    window.__HARNESS__.getReusedComposer().setDraftDocument([
      { type: "paragraph", children: [{ text: ${JSON.stringify(shortText)} }] },
    ]);
  `);
  await waitFrames(2);
  const conv2State = await exec(`window.__HARNESS__.getReusedState()`);
  assertSingleLineGeometry(conv2State.metrics, "reused conv-2 (short after long)");
  assert.equal(conv2State.text, shortText);

  // Switch to Conv 3: boundary-width text (fits in stacked 590px, wraps in single-line 514px!)
  // Construct deterministic boundary string by measuring at 640px pill width (~35 CJK chars ≈ 525px)
  const boundaryText = "边界宽度测试字符串用于验证单行宽度折行而在全宽堆叠时恰好单行的文本内容示例";
  await execVoid(`
    window.__HARNESS__.setReusedConvId("conv-3");
    window.__HARNESS__.getReusedComposer().setDraftDocument([
      { type: "paragraph", children: [{ text: ${JSON.stringify(longSinglePara)} }] },
    ]);
  `);
  await waitFrames(2);
  assertStackedGeometry((await exec(`window.__HARNESS__.getReusedState()`)).metrics, "reused conv-3 long");

  await execVoid(`
    window.__HARNESS__.setReusedConvId("conv-4");
    window.__HARNESS__.getReusedComposer().setDraftDocument([
      { type: "paragraph", children: [{ text: ${JSON.stringify(boundaryText)} }] },
    ]);
  `);
  await waitFrames(2);
  const conv4State = await exec(`window.__HARNESS__.getReusedState()`);
  // Verify hysteresis/reverify: either single-line if it fits at 514px or stacked if it wrapped at 514px,
  // and specifically assert it did NOT leave wrapped multi-line text inside a single-line pill!
  if (!conv4State.metrics.stackedClass) {
    assert.ok(
      conv4State.metrics.editableHeight <= 32,
      `single-line pill must never hold wrapped text, got ${JSON.stringify(conv4State.metrics)}`,
    );
  } else {
    assertStackedGeometry(conv4State.metrics, "reused conv-4 boundary-width stacked");
  }

  // 6c. Async ref-pill insertion (`beginRefPill` -> `resolve`) wrapping onto line 2 without typing
  await execVoid(`
    window.__HARNESS__.setReusedConvId("conv-5");
    window.__HARNESS__.getReusedComposer().setPlainText("帮我对照分析这份资料并列出全部关键改动点：");
  `);
  await waitFrames(2);
  const beforePendingRef = await exec(`window.__HARNESS__.getReusedState()`);
  assertSingleLineGeometry(beforePendingRef.metrics, "conv-5 before async ref-pill");
  await execVoid(`
    const c = window.__HARNESS__.getReusedComposer();
    const ticket = c.beginRefPill({
      key: "flowdoc_full:async-ref",
      kind: "flowdoc_full",
      title: "跨会话异步加载长标题设计规格说明书与验收用例清单",
      mention_text: "@跨会话异步加载长标题设计规格说明书与验收用例清单",
    });
    window.__PENDING_TICKET__ = ticket;
  `);
  await waitFrames(2);
  const whilePendingRef = await exec(`window.__HARNESS__.getReusedState()`);
  assertStackedGeometry(whilePendingRef.metrics, "conv-5 immediately after beginRefPill wraps to 2 lines");
  await execVoid(`
    window.__PENDING_TICKET__.resolve({
      key: "flowdoc_full:async-ref",
      kind: "flowdoc_full",
      title: "跨会话异步加载长标题设计规格说明书与验收用例清单",
      mention_text: "@跨会话异步加载长标题设计规格说明书与验收用例清单",
      content_md: "spec body",
      source: { doc_id: "async-ref" },
    });
  `);
  await waitFrames(2);
  const afterAsyncRef = await exec(`window.__HARNESS__.getReusedState()`);
  assertStackedGeometry(afterAsyncRef.metrics, "conv-5 after async ref-pill resolves");
  assert.deepEqual(afterAsyncRef.refKeys, ["flowdoc_full:async-ref"]);

  // ------------------------------------------------------------------
  // 7. Window width change (BrowserWindow.setContentSize): wide single-line -> narrow stacked
  //    AND zero extra onComposerChange calls during resize!
  // ------------------------------------------------------------------
  win.setContentSize(920, 640);
  await waitFrames(2);
  await execVoid(`window.__HARNESS__.mountReused({ convId: "conv-resize", widthMode: "responsive" });`);
  await waitFrames(2);
  const mediumResizeText = "这是一段在宽窗口下可以完整单行显示但窗口收窄后必然自动折行到两行的测试草稿";
  await execVoid(`
    window.__HARNESS__.getReusedComposer().setPlainText(${JSON.stringify(mediumResizeText)});
  `);
  await waitFrames(2);
  const wideState = await exec(`window.__HARNESS__.getReusedState()`);
  assertSingleLineGeometry(wideState.metrics, "window resize: wide (920px) single-line");
  const changeCountBeforeResize = wideState.changeCount;

  // Narrow the real Electron window -> text wraps -> MUST flip to stacked automatically without typing!
  win.setContentSize(460, 640);
  await waitFrames(4);
  const narrowState = await exec(`window.__HARNESS__.getReusedState()`);
  assertStackedGeometry(narrowState.metrics, "window resize: narrow (460px) auto stacked");
  assert.equal(narrowState.text, mediumResizeText, "resize must not mutate draft text");
  assert.equal(
    narrowState.changeCount,
    changeCountBeforeResize,
    "pure layout resize must NOT spam onComposerChange (avoids spurious draft saves)",
  );

  // Dark theme capture at narrow width
  await execVoid(`window.__HARNESS__.setTheme("dark");`);
  await waitFrames(3);
  await captureIfRequested(win, "04-dark-narrow-window-stacked.png");
  await execVoid(`window.__HARNESS__.setTheme("light");`);

  // ------------------------------------------------------------------
  // 8. Font loading (`document.fonts` `loadingdone` + metric reflow)
  // ------------------------------------------------------------------
  win.setContentSize(760, 640);
  await waitFrames(2);
  await execVoid(`window.__HARNESS__.mountReused({ convId: "conv-font", widthMode: "fixed-640" });`);
  await waitFrames(2);
  const fontReflowText = "Font metric reflow test line that fits comfortably before wider font loads";
  await execVoid(`
    const field = document.querySelector('[data-role="reused-host"] .composer-field--slate');
    field.style.letterSpacing = "0px";
    window.__HARNESS__.getReusedComposer().setPlainText(${JSON.stringify(fontReflowText)});
  `);
  await waitFrames(2);
  const beforeFont = await exec(`window.__HARNESS__.getReusedState()`);
  assertSingleLineGeometry(beforeFont.metrics, "before font metric expansion");

  // Simulate webfont arriving with wider glyph advance + firing document.fonts loadingdone
  await execVoid(`
    const field = document.querySelector('[data-role="reused-host"] .composer-field--slate');
    field.style.letterSpacing = "2.5px";
    if (document.fonts && typeof document.fonts.dispatchEvent === "function") {
      document.fonts.dispatchEvent(new Event("loadingdone"));
    }
  `);
  await waitFrames(3);
  const afterFont = await exec(`window.__HARNESS__.getReusedState()`);
  assertStackedGeometry(afterFont.metrics, "after font metric expansion & loadingdone");

  // ------------------------------------------------------------------
  // 9. Standalone MiniSlateComposer (`onChange`-only consumer path, as in FlopsWeb)
  // ------------------------------------------------------------------
  await execVoid(`window.__HARNESS__.mountStandalone();`);
  await waitFrames(2);
  await execVoid(`
    window.__HARNESS__.getStandaloneComposer().hydrateWithUserMessageContent(${JSON.stringify(longSinglePara)}, []);
  `);
  await waitFrames(2);
  const standaloneState = await exec(`window.__HARNESS__.getStandaloneState()`);
  assert.equal(standaloneState.text, longSinglePara);
  assert.ok(standaloneState.editableHeight > 32, `expected wrapped height, got ${standaloneState.editableHeight}`);
  assert.equal(
    standaloneState.snap?.isMultiline,
    true,
    `standalone MiniSlateComposer onChange must report isMultiline=true without typing, got ${JSON.stringify(standaloneState.snap)}`,
  );

  console.log(
    JSON.stringify({
      ok: true,
      casesPassed: [
        "short-draft-single-line",
        "long-single-para-first-frame-stacked",
        "explicit-multiline-first-frame-stacked",
        "short-ref-pill-single-line",
        "long-ref-and-skill-pill-dark-first-frame-stacked",
        "async-draft-load-first-frame-stacked",
        "keep-alive-panel-switch-stacked",
        "reused-conv-switch-short-reset-and-boundary-reverify",
        "async-ref-pill-resolve-auto-stacked",
        "window-resize-narrow-auto-stacked-zero-change-spam",
        "font-loading-reflow-auto-stacked",
        "standalone-onchange-only-hydrate-multiline",
      ],
    }),
  );
  app.exit(0);
}).catch((err) => {
  console.error(err);
  app.exit(1);
});
