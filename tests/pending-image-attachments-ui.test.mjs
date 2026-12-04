import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const electronPath = require("electron");
const webpack = require("webpack");
const baseWebpackConfig = require(join(root, "config/webpack.config.js"));

function bundleHarness(entryFile, outDir) {
  return new Promise((resolvePromise, rejectPromise) => {
    const compiler = webpack({
      ...baseWebpackConfig,
      mode: "development",
      devtool: false,
      entry: { harness: entryFile },
      output: { path: outDir, filename: "[name].js" },
      plugins: [],
    });
    compiler.run((err, stats) => {
      compiler.close(() => {
        if (err) return rejectPromise(err);
        if (stats?.hasErrors()) {
          return rejectPromise(new Error(stats.toString({ all: false, errors: true })));
        }
        resolvePromise();
      });
    });
  });
}

test("pending attachment chips keep the composer left edge and reply recommendation colors and support preview, red-line markup, re-edit, revert, and file preview", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "flops-pending-attach-ui-"));
  const entryPath = join(workDir, "entry.jsx");
  const bundleDir = join(workDir, "dist");
  const htmlPath = join(workDir, "index.html");
  const runnerPath = join(workDir, "probe.cjs");

  try {
    writeFileSync(
      entryPath,
      `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import ${JSON.stringify(join(root, "src/app.css"))};
import ${JSON.stringify(join(root, "src/theme-desktop.css"))};
import ${JSON.stringify(join(root, "src/components/ReplyRecommendations.css"))};
import PendingImageAttachmentsRow from ${JSON.stringify(join(root, "src/components/PendingImageAttachmentsRow.jsx"))};
import { applyAnnotatedAttachmentUpdate } from ${JSON.stringify(join(root, "src/utils/chatImageAttachments.js"))};

function makePngDataUrl(bgColor) {
  const c = document.createElement("canvas");
  c.width = 240;
  c.height = 160;
  const ctx = c.getContext("2d");
  ctx.fillStyle = bgColor;
  ctx.fillRect(0, 0, c.width, c.height);
  return c.toDataURL("image/png");
}

function Harness() {
  const [img1Url] = useState(() => makePngDataUrl("#2563eb"));
  const [img2Url] = useState(() => makePngDataUrl("#16a34a"));
  const [items, setItems] = useState(() => [
    {
      id: "img-1",
      name: "screenshot-1.png",
      kind: "image",
      mimeType: "image/png",
      size: 4096,
      previewUrl: img1Url,
      originalPreviewUrl: img1Url,
      originalCosUrl: "https://example.test/orig-1.png",
      cosUrl: "https://example.test/orig-1.png",
      status: "ready",
      markupStrokes: [],
      uploadToken: 1,
    },
    {
      id: "img-2",
      name: "screenshot-err.png",
      kind: "image",
      mimeType: "image/png",
      size: 2048,
      previewUrl: img2Url,
      originalPreviewUrl: img2Url,
      cosUrl: null,
      status: "error",
      error: "上传失败",
      markupStrokes: [],
      uploadToken: 2,
    },
    {
      id: "file-ready",
      name: "report.pdf",
      kind: "file",
      mimeType: "application/pdf",
      size: 10240,
      previewUrl: null,
      cosUrl: "https://example.test/report.pdf",
      status: "ready",
      uploadToken: 3,
    },
    {
      id: "file-uploading",
      name: "archive.zip",
      kind: "file",
      mimeType: "application/zip",
      size: 51200,
      previewUrl: null,
      cosUrl: null,
      status: "uploading",
      uploadProgress: 42,
      uploadToken: 4,
    },
  ]);

  const [lastBakedFile, setLastBakedFile] = useState(null);
  const [updateCalls, setUpdateCalls] = useState([]);

  window.__harnessState = { items, lastBakedFile, updateCalls };

  const handleAnnotate = (attachmentId, payload) => {
    const nextPreviewUrl =
      !payload.revertToOriginal && payload.file ? URL.createObjectURL(payload.file) : null;
    if (payload.file) setLastBakedFile(payload.file);
    setUpdateCalls((prev) => [
      ...prev,
      {
        attachmentId,
        strokeCount: payload.strokes?.length || 0,
        revertToOriginal: Boolean(payload.revertToOriginal),
        hasFile: Boolean(payload.file),
      },
    ]);
    setItems((prev) => {
      const outcome = applyAnnotatedAttachmentUpdate({
        attachments: prev,
        attachmentId,
        annotatedFile: payload.file,
        previewUrl: nextPreviewUrl,
        strokes: payload.strokes || [],
        uploadToken: Date.now(),
        revertToOriginal: Boolean(payload.revertToOriginal),
      });
      return outcome.applied ? outcome.nextAttachments : prev;
    });
  };

  const handleRemove = (index) => {
    setItems((prev) => prev.filter((_, i) => i !== index));
  };

  return (
    <div className="chat-composer-wrap" style={{ width: 720 }}>
      <div className="chat-composer-chrome-parent">
        <div className="chat-composer-chrome">
          <div className="chat-input-container">
            <PendingImageAttachmentsRow
              items={items}
              onRemove={handleRemove}
              onAnnotateImage={handleAnnotate}
              active
            />
            <div className="reply-recommendations" data-scroll-hidden="false">
              <button type="button" id="ref-reply-pill" className="reply-recommendations__option">
                好的，我来看一下
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Harness />);
`,
    );

    await bundleHarness(entryPath, bundleDir);

    writeFileSync(
      htmlPath,
      `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="./dist/harness.js"></script></body></html>`,
    );

    writeFileSync(
      runnerPath,
      `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const workDir = ${JSON.stringify(workDir)};

app.setPath("userData", path.join(workDir, "user-data"));
app.disableHardwareAcceleration();
setTimeout(() => { console.error("TIMEOUT"); app.exit(2); }, 30000).unref();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 960,
    height: 700,
    show: false,
    webPreferences: { contextIsolation: false, nodeIntegration: false },
  });
  try {
    await win.loadFile(path.join(workDir, "index.html"));
    const result = await win.webContents.executeJavaScript(\`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (fn, label, timeout = 4000) => {
        const start = Date.now();
        while (Date.now() - start < timeout) {
          const val = fn();
          if (val) return val;
          await wait(25);
        }
        throw new Error("Timed out waiting for: " + label);
      };

      await waitFor(() => document.querySelector('[data-testid="pending-attach-preview-img-1"]'), "initial chips");

      const readThemeStyles = (theme) => {
        if (theme === "dark") document.documentElement.setAttribute("data-theme", "dark");
        else document.documentElement.removeAttribute("data-theme");
        const reply = document.getElementById("ref-reply-pill");
        const imgChip = document.querySelector('[data-testid="pending-attach-preview-img-1"]').closest(".attachment-chip");
        const errChip = document.querySelector('[data-testid="pending-attach-preview-img-2"]').closest(".attachment-chip");
        const replyCs = getComputedStyle(reply);
        const chipCs = getComputedStyle(imgChip);
        const errCs = getComputedStyle(errChip);
        return {
          replyBg: replyCs.backgroundColor,
          replyColor: replyCs.color,
          chipBg: chipCs.backgroundColor,
          chipColor: chipCs.color,
          chipBorders: [chipCs.borderTopWidth, chipCs.borderRightWidth, chipCs.borderBottomWidth, chipCs.borderLeftWidth],
          chipShadow: chipCs.boxShadow,
          chipLeftInset: imgChip.getBoundingClientRect().left -
            imgChip.closest(".chat-input-container").getBoundingClientRect().left,
          chipHeight: imgChip.getBoundingClientRect().height,
          thumbWidth: imgChip.querySelector(".attachment-thumb-wrap").getBoundingClientRect().width,
          errBorders: [errCs.borderTopWidth, errCs.borderRightWidth, errCs.borderBottomWidth, errCs.borderLeftWidth],
        };
      };

      const row = document.querySelector(".attachment-row");
      row.style.paddingInline = "8px";
      const previousLeftInset = readThemeStyles("light").chipLeftInset;
      row.style.removeProperty("padding-inline");
      const lightStyles = readThemeStyles("light");
      const darkStyles = readThemeStyles("dark");
      readThemeStyles("light");

      // Check non-image chips: ready PDF is clickable with no pencil; uploading zip is non-clickable with no pencil
      const fileReadyBtn = document.querySelector('[data-testid="pending-attach-file-file-ready"]');
      const fileReadyPencil = document.querySelector('[data-testid="pending-attach-pencil-file-ready"]');
      const fileUploadingBtn = document.querySelector('[data-testid="pending-attach-file-file-uploading"]');
      const fileUploadingPencil = document.querySelector('[data-testid="pending-attach-pencil-file-uploading"]');

      // 1. Click image chip -> opens preview mode & acquires __flopsEscClaim
      let escClaimCount = 0;
      let escReleaseCount = 0;
      window.__flopsEscClaim = {
        acquire: () => {
          escClaimCount += 1;
          return () => { escReleaseCount += 1; };
        },
      };
      document.querySelector('[data-testid="pending-attach-preview-img-1"]').click();
      const modalPreview = await waitFor(() => document.querySelector('[data-testid="pending-image-markup-modal"][data-mode="preview"]'), "preview modal");
      const counterFirst = modalPreview.querySelector(".pending-img-markup-counter")?.textContent?.trim();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await wait(40);
      const counterSecond = document.querySelector(".pending-img-markup-counter")?.textContent?.trim();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      await wait(40);
      const counterBack = document.querySelector(".pending-img-markup-counter")?.textContent?.trim();

      // 2. Click pencil in preview toolbar -> enters draw mode
      document.querySelector('[data-testid="pending-image-preview-pencil"]').click();
      const canvasStage = await waitFor(() => document.querySelector('[data-testid="image-markup-canvas"]'), "draw stage");
      await wait(80);

      const drawStroke = (x1Ratio, y1Ratio, x2Ratio, y2Ratio, pointerId) => {
        const rect = canvasStage.getBoundingClientRect();
        const x1 = rect.left + rect.width * x1Ratio;
        const y1 = rect.top + rect.height * y1Ratio;
        const xm = rect.left + rect.width * ((x1Ratio + x2Ratio) / 2);
        const ym = rect.top + rect.height * ((y1Ratio + y2Ratio) / 2 + 0.05);
        const x2 = rect.left + rect.width * x2Ratio;
        const y2 = rect.top + rect.height * y2Ratio;
        canvasStage.dispatchEvent(new PointerEvent("pointerdown", { clientX: x1, clientY: y1, button: 0, pointerId, pointerType: "mouse", bubbles: true }));
        canvasStage.dispatchEvent(new PointerEvent("pointermove", { clientX: xm, clientY: ym, button: 0, pointerId, pointerType: "mouse", bubbles: true }));
        canvasStage.dispatchEvent(new PointerEvent("pointermove", { clientX: x2, clientY: y2, button: 0, pointerId, pointerType: "mouse", bubbles: true }));
        canvasStage.dispatchEvent(new PointerEvent("pointerup", { clientX: x2, clientY: y2, button: 0, pointerId, pointerType: "mouse", bubbles: true }));
      };

      // Draw 2 strokes -> verify 2 paths -> undo -> verify 1 path
      drawStroke(0.35, 0.35, 0.65, 0.65, 11);
      drawStroke(0.35, 0.65, 0.65, 0.35, 12);
      await wait(40);
      const pathCountAfterTwo = document.querySelectorAll(".pending-img-markup-svg path").length;

      document.querySelector('[data-testid="image-markup-undo"]').click();
      await wait(40);
      const pathCountAfterUndo = document.querySelectorAll(".pending-img-markup-svg path").length;

      // Confirm -> bakes PNG with red pixels and replaces in-place
      document.querySelector('[data-testid="image-markup-confirm"]').click();
      await waitFor(() => !document.querySelector('[data-testid="pending-image-markup-modal"]'), "modal closed after confirm");
      await wait(40);

      const stateAfterAnnotate = window.__harnessState;
      const bakedFile = stateAfterAnnotate.lastBakedFile;
      let hasRedPixel = false;
      if (bakedFile) {
        const url = URL.createObjectURL(bakedFile);
        const img = new Image();
        await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
        const c = document.createElement("canvas");
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0);
        const data = ctx.getImageData(0, 0, c.width, c.height).data;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] > 180 && data[i + 1] < 100 && data[i + 2] < 100) {
            hasRedPixel = true;
            break;
          }
        }
        URL.revokeObjectURL(url);
      }

      const img1AfterAnnotate = stateAfterAnnotate.items.find((a) => a.id === "img-1");
      const hasChipPencil = Boolean(document.querySelector('[data-testid^="pending-attach-pencil-"]'));

      const reopenDraw = async () => {
        document.querySelector('[data-testid="pending-attach-preview-img-1"]').click();
        const pencil = await waitFor(() => document.querySelector('[data-testid="pending-image-preview-pencil"]'), "preview toolbar pencil");
        pencil.click();
        await waitFor(() => document.querySelector('[data-testid="image-markup-canvas"]'), "reopen draw stage");
      };

      // 3. Reopen the preview and edit the existing stroke
      await reopenDraw();
      await wait(60);
      const restoredPathCount = document.querySelectorAll(".pending-img-markup-svg path").length;

      // Cancel should NOT lose existing annotation
      document.querySelector('[data-testid="image-markup-clear"]').click();
      await wait(30);
      document.querySelector('[data-testid="image-markup-cancel"]').click();
      await waitFor(() => !document.querySelector('[data-testid="pending-image-markup-modal"]'), "modal closed after cancel");
      const strokesAfterCancel = window.__harnessState.items.find((a) => a.id === "img-1").markupStrokes.length;

      // 4. Re-open draw mode -> clear all -> confirm -> reverts back to original!
      await reopenDraw();
      await wait(40);
      document.querySelector('[data-testid="image-markup-clear"]').click();
      await wait(40);
      document.querySelector('[data-testid="image-markup-confirm"]').click();
      await waitFor(() => !document.querySelector('[data-testid="pending-image-markup-modal"]'), "modal closed after revert");
      await wait(40);
      const img1AfterRevert = window.__harnessState.items.find((a) => a.id === "img-1");

      // 5. Ready non-image file opens AttachmentPreviewModal
      fileReadyBtn.click();
      const filePreviewOpen = Boolean(await waitFor(() => document.querySelector(".attachment-preview-modal"), "file preview modal"));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await wait(40);

      return {
        lightStyles,
        darkStyles,
        fileReadyClickable: Boolean(fileReadyBtn),
        fileReadyHasPencil: Boolean(fileReadyPencil),
        fileUploadingClickable: Boolean(fileUploadingBtn),
        fileUploadingHasPencil: Boolean(fileUploadingPencil),
        pathCountAfterTwo,
        pathCountAfterUndo,
        hasRedPixel,
        hasChipPencil,
        previousLeftInset,
        img1AfterAnnotate: {
          status: img1AfterAnnotate.status,
          cosUrl: img1AfterAnnotate.cosUrl,
          strokeCount: img1AfterAnnotate.markupStrokes.length,
        },
        totalItemsPreserved: window.__harnessState.items.map((a) => a.id),
        restoredPathCount,
        strokesAfterCancel,
        img1AfterRevert: {
          status: img1AfterRevert.status,
          cosUrl: img1AfterRevert.cosUrl,
          strokeCount: img1AfterRevert.markupStrokes.length,
        },
        filePreviewOpen,
        escClaimCount,
        escReleaseCount,
        counterFirst,
        counterSecond,
        counterBack,
      };
    })()\`);
    process.stdout.write("RESULT:" + JSON.stringify(result) + "\\n");
    app.exit(0);
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
`,
    );

    const proc = spawnSync(electronPath, [runnerPath, `--user-data-dir=${join(workDir, "user-data")}`], {
      cwd: root,
      encoding: "utf8",
      timeout: 45000,
    });
    assert.equal(proc.status, 0, `Electron probe failed:\n${proc.stdout}\n${proc.stderr}`);
    const line = proc.stdout.split("\n").find((l) => l.startsWith("RESULT:"));
    assert.ok(line, `Missing RESULT line:\n${proc.stdout}\n${proc.stderr}`);
    const data = JSON.parse(line.slice("RESULT:".length));

    // 1. Composer alignment, dimensions, and reply pill colors in both themes
    assert.equal(data.previousLeftInset, 8);
    for (const [label, s] of [
      ["light", data.lightStyles],
      ["dark", data.darkStyles],
    ]) {
      assert.equal(s.chipLeftInset, 0, `${label} chip starts at the composer content edge`);
      assert.equal(s.chipHeight, 52);
      assert.equal(s.thumbWidth, 44);
      assert.deepEqual(s.chipBorders, ["0px", "0px", "0px", "0px"], `${label} chip must have no border`);
      assert.equal(s.chipShadow, "none", `${label} chip must have no box-shadow`);
      assert.deepEqual(s.errBorders, ["0px", "0px", "0px", "0px"], `${label} error chip must have no border`);
      assert.equal(s.chipBg, s.replyBg, `${label} chip bg must match reply recommendation pill`);
      assert.equal(s.chipColor, s.replyColor, `${label} chip color must match reply recommendation pill`);
    }

    // 2. Non-image attachment behavior
    assert.equal(data.fileReadyClickable, true);
    assert.equal(data.fileReadyHasPencil, false);
    assert.equal(data.fileUploadingClickable, false);
    assert.equal(data.fileUploadingHasPencil, false);
    assert.equal(data.filePreviewOpen, true);

    // 3. Preview -> Draw -> Undo -> Confirm -> Canvas bake with real red pixels
    assert.equal(data.pathCountAfterTwo, 2);
    assert.equal(data.pathCountAfterUndo, 1);
    assert.equal(data.hasRedPixel, true, "Baked image must actually contain red annotation pixels");
    assert.equal(data.hasChipPencil, false);
    assert.equal(data.img1AfterAnnotate.status, "uploading");
    assert.equal(data.img1AfterAnnotate.cosUrl, null);
    assert.equal(data.img1AfterAnnotate.strokeCount, 1);
    assert.deepEqual(data.totalItemsPreserved, ["img-1", "img-2", "file-ready", "file-uploading"]);

    // 4. Re-edit preserves strokes, Cancel preserves previous edits, Clear + Confirm reverts to original
    assert.equal(data.restoredPathCount, 1);
    assert.equal(data.strokesAfterCancel, 1);
    assert.equal(data.img1AfterRevert.status, "ready");
    assert.equal(data.img1AfterRevert.cosUrl, "https://example.test/orig-1.png");
    assert.equal(data.img1AfterRevert.strokeCount, 0);

    // 5. Multi-image preview navigation & Esc claim lifecycle
    assert.equal(data.counterFirst, "1 / 2");
    assert.equal(data.counterSecond, "2 / 2");
    assert.equal(data.counterBack, "1 / 2");
    assert.ok(data.escClaimCount >= 4, "Esc claim must be acquired for preview/draw/file modals");
    assert.equal(data.escReleaseCount, data.escClaimCount, "Every Esc claim must be released on close");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
