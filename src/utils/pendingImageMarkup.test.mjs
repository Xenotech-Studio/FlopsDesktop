import assert from "node:assert/strict";
import test from "node:test";
import { uploadFileForChatApi } from "../apis/file_to_url.js";
import {
  MARKUP_RED_COLOR,
  MARKUP_STROKE_WIDTH_RATIO,
  areMarkupStrokesEqual,
  buildSmoothSvgPath,
  cloneMarkupStrokes,
  computeContainRect,
  computeExportDimensions,
  computeStrokeWidthPx,
  drawStrokesOnCanvas,
  imageNormToRectPoint,
  resolvePendingImageBaseUrl,
  resolvePendingImagePreviewUrl,
  screenPointToImageNorm,
} from "./pendingImageMarkupMath.js";
import {
  applyAnnotatedAttachmentUpdate,
  buildChatOutboundMessage,
  getQueueableImageAttachments,
  getReadyAttachmentsForSend,
} from "./chatImageAttachments.js";

test("contain rect and normalized coordinate mapping remain exact across resizes", () => {
  const rect = computeContainRect(800, 600, 1600, 800);
  assert.deepEqual(rect, { x: 0, y: 100, width: 800, height: 400 });

  const center = screenPointToImageNorm(400, 300, rect, { viewportW: 800, viewportH: 600 });
  assert.deepEqual(center, { x: 0.5, y: 0.5 });

  // After window resize to tall viewport, normalized point maps back to exact image center
  const tallRect = computeContainRect(400, 800, 1600, 800);
  assert.deepEqual(tallRect, { x: 0, y: 300, width: 400, height: 200 });
  assert.deepEqual(imageNormToRectPoint(center, tallRect), { x: 200, y: 100 });

  // Outside image without clamp -> null; with clamp -> clamped to edge
  assert.equal(
    screenPointToImageNorm(400, 20, rect, { viewportW: 800, viewportH: 600, clampToImage: false }),
    null,
  );
  assert.deepEqual(
    screenPointToImageNorm(400, 20, rect, { viewportW: 800, viewportH: 600, clampToImage: true }),
    { x: 0.5, y: 0 },
  );
});

test("smooth SVG path, stroke width, export dimensions, and canvas stroke drawing stay consistent", () => {
  const rect = { width: 400, height: 200 };
  const pathStr = buildSmoothSvgPath(
    [
      { x: 0.1, y: 0.2 },
      { x: 0.5, y: 0.5 },
      { x: 0.9, y: 0.8 },
    ],
    rect,
  );
  assert.match(pathStr, /M 40\.00 40\.00/);
  assert.match(pathStr, /Q 200\.00 100\.00/);
  assert.match(pathStr, /L 360\.00 160\.00/);

  assert.equal(computeStrokeWidthPx(400, 200, 0.01, 2.5, 8), 2.5);
  assert.ok(Math.abs(computeStrokeWidthPx(1200, 1200, 0.009, 3) - 10.8) < 1e-6);
  assert.deepEqual(computeExportDimensions(4000, 3000, 2048), { width: 2048, height: 1536 });
  assert.deepEqual(computeExportDimensions(800, 600, 2048), { width: 800, height: 600 });

  const ops = [];
  const mockCtx = {
    beginPath: () => ops.push("beginPath"),
    arc: (...a) => ops.push(["arc", ...a]),
    fill: () => ops.push("fill"),
    moveTo: (...a) => ops.push(["moveTo", ...a]),
    lineTo: (...a) => ops.push(["lineTo", ...a]),
    quadraticCurveTo: (...a) => ops.push(["quadraticCurveTo", ...a]),
    stroke: () => ops.push("stroke"),
  };
  drawStrokesOnCanvas(
    mockCtx,
    [
      { id: "dot", color: MARKUP_RED_COLOR, widthRatio: MARKUP_STROKE_WIDTH_RATIO, points: [{ x: 0.5, y: 0.5 }] },
      {
        id: "curve",
        color: MARKUP_RED_COLOR,
        widthRatio: MARKUP_STROKE_WIDTH_RATIO,
        points: [
          { x: 0.1, y: 0.2 },
          { x: 0.5, y: 0.5 },
          { x: 0.9, y: 0.8 },
        ],
      },
    ],
    1000,
    500,
  );
  assert.equal(mockCtx.strokeStyle, MARKUP_RED_COLOR);
  assert.ok(ops.includes("fill"));
  assert.ok(ops.includes("stroke"));
  assert.ok(ops.some((op) => Array.isArray(op) && op[0] === "quadraticCurveTo"));
});

test("stroke cloning and equality comparison isolate edits cleanly", () => {
  const s1 = [
    { id: "a", color: MARKUP_RED_COLOR, widthRatio: MARKUP_STROKE_WIDTH_RATIO, points: [{ x: 0.2, y: 0.3 }] },
  ];
  const cloned = cloneMarkupStrokes(s1);
  assert.equal(areMarkupStrokesEqual(s1, cloned), true);
  cloned[0].points.push({ x: 0.4, y: 0.5 });
  assert.equal(areMarkupStrokesEqual(s1, cloned), false);
  assert.equal(s1[0].points.length, 1);
});

test("applyAnnotatedAttachmentUpdate replaces in-place, clears stale cosUrl, preserves other files, and supports re-edit & revert", () => {
  const origFile = { name: "screen.png", type: "image/png", size: 1200 };
  const annotatedFile1 = { name: "screen.png", type: "image/png", size: 1500 };
  const annotatedFile2 = { name: "screen.png", type: "image/png", size: 1650 };

  const initial = [
    {
      id: "img-1",
      file: origFile,
      name: "screen.png",
      kind: "image",
      mimeType: "image/png",
      size: 1200,
      previewUrl: "blob:orig-1",
      originalFile: origFile,
      originalPreviewUrl: "blob:orig-1",
      originalCosUrl: "https://cos.example/orig.png",
      markupStrokes: [],
      cosUrl: "https://cos.example/orig.png",
      status: "ready",
      uploadToken: 1,
    },
    {
      id: "file-1",
      name: "spec.pdf",
      kind: "file",
      mimeType: "application/pdf",
      previewUrl: null,
      cosUrl: "https://cos.example/spec.pdf",
      status: "ready",
      uploadToken: 2,
    },
  ];

  // Non-image target is rejected safely
  const nonImg = applyAnnotatedAttachmentUpdate({
    attachments: initial,
    attachmentId: "file-1",
    annotatedFile: annotatedFile1,
    previewUrl: "blob:nope",
    strokes: [],
    uploadToken: 3,
  });
  assert.equal(nonImg.applied, false);

  // First annotation: replaces in-place, keeps originalPreviewUrl alive (not revoked!), clears stale cosUrl
  const stroke1 = [
    { id: "s1", color: MARKUP_RED_COLOR, widthRatio: MARKUP_STROKE_WIDTH_RATIO, points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }] },
  ];
  const step1 = applyAnnotatedAttachmentUpdate({
    attachments: initial,
    attachmentId: "img-1",
    annotatedFile: annotatedFile1,
    previewUrl: "blob:annotated-1",
    strokes: stroke1,
    uploadToken: 3,
  });
  assert.equal(step1.applied, true);
  assert.deepEqual(
    step1.nextAttachments.map((a) => a.id),
    ["img-1", "file-1"],
  );
  assert.equal(step1.revokePreviewUrl, null); // original blob URL stays alive for re-editing
  assert.equal(step1.needsUpload, true);
  assert.equal(step1.updatedItem.status, "uploading");
  assert.equal(step1.updatedItem.cosUrl, null);
  assert.equal(step1.updatedItem.previewUrl, "blob:annotated-1");
  assert.equal(step1.updatedItem.originalPreviewUrl, "blob:orig-1");
  assert.equal(step1.updatedItem.originalCosUrl, "https://cos.example/orig.png");
  assert.equal(resolvePendingImagePreviewUrl(step1.updatedItem), "blob:annotated-1");
  assert.equal(resolvePendingImageBaseUrl(step1.updatedItem), "blob:orig-1");

  // While re-uploading, stale unannotated image URL must NOT appear in outbound payload or queue
  assert.deepEqual(
    getReadyAttachmentsForSend(step1.nextAttachments).map((a) => a.url),
    ["https://cos.example/spec.pdf"],
  );
  assert.deepEqual(getQueueableImageAttachments(step1.nextAttachments), []);

  // Re-edit annotation: old annotated blob URL IS marked for revocation, original stays alive
  const stroke2 = [
    ...stroke1,
    { id: "s2", color: MARKUP_RED_COLOR, widthRatio: MARKUP_STROKE_WIDTH_RATIO, points: [{ x: 0.7, y: 0.2 }, { x: 0.8, y: 0.8 }] },
  ];
  const step2 = applyAnnotatedAttachmentUpdate({
    attachments: step1.nextAttachments,
    attachmentId: "img-1",
    annotatedFile: annotatedFile2,
    previewUrl: "blob:annotated-2",
    strokes: stroke2,
    uploadToken: 4,
  });
  assert.equal(step2.applied, true);
  assert.equal(step2.revokePreviewUrl, "blob:annotated-1");
  assert.equal(step2.updatedItem.previewUrl, "blob:annotated-2");
  assert.equal(step2.updatedItem.originalPreviewUrl, "blob:orig-1");
  assert.equal(step2.updatedItem.markupStrokes.length, 2);

  // Simulate upload success with new annotated URL -> outbound sends ONLY annotated URL
  const readyAfterUpload = step2.nextAttachments.map((a) =>
    a.id === "img-1" ? { ...a, status: "ready", cosUrl: "https://cos.example/annotated-2.png" } : a,
  );
  const outbound = buildChatOutboundMessage("看红框", getReadyAttachmentsForSend(readyAfterUpload));
  assert.equal(JSON.stringify(outbound).includes("https://cos.example/annotated-2.png"), true);
  assert.equal(JSON.stringify(outbound).includes("https://cos.example/orig.png"), false);

  // Revert to original (user cleared all strokes and clicked done): restores original immediately using originalCosUrl
  const step3 = applyAnnotatedAttachmentUpdate({
    attachments: readyAfterUpload,
    attachmentId: "img-1",
    strokes: [],
    uploadToken: 5,
    revertToOriginal: true,
  });
  assert.equal(step3.applied, true);
  assert.equal(step3.revokePreviewUrl, "blob:annotated-2");
  assert.equal(step3.needsUpload, false);
  assert.equal(step3.updatedItem.status, "ready");
  assert.equal(step3.updatedItem.cosUrl, "https://cos.example/orig.png");
  assert.equal(step3.updatedItem.previewUrl, "blob:orig-1");
  assert.equal(step3.updatedItem.markupStrokes.length, 0);
});

test("reverting before original finished uploading triggers fresh upload of originalFile", () => {
  const origFile = { name: "shot.jpg", type: "image/jpeg", size: 900 };
  const annotatedFile = { name: "shot.jpg", type: "image/jpeg", size: 950 };
  const uploadingState = [
    {
      id: "img-2",
      file: annotatedFile,
      name: "shot.jpg",
      kind: "image",
      mimeType: "image/jpeg",
      size: 950,
      previewUrl: "blob:ann-shot",
      originalFile: origFile,
      originalPreviewUrl: "blob:orig-shot",
      originalCosUrl: null,
      markupStrokes: [{ id: "s1", color: MARKUP_RED_COLOR, widthRatio: MARKUP_STROKE_WIDTH_RATIO, points: [{ x: 0.5, y: 0.5 }] }],
      cosUrl: null,
      status: "uploading",
      uploadToken: 2,
    },
  ];
  const reverted = applyAnnotatedAttachmentUpdate({
    attachments: uploadingState,
    attachmentId: "img-2",
    strokes: [],
    uploadToken: 3,
    revertToOriginal: true,
  });
  assert.equal(reverted.applied, true);
  assert.equal(reverted.needsUpload, true);
  assert.equal(reverted.uploadFile, origFile);
  assert.equal(reverted.updatedItem.status, "uploading");
  assert.equal(reverted.updatedItem.cosUrl, null);
  assert.equal(reverted.updatedItem.previewUrl, "blob:orig-shot");
  assert.equal(reverted.revokePreviewUrl, "blob:ann-shot");
});

test("uploadFileForChatApi honors AbortSignal to cancel superseded in-flight uploads", async () => {
  const OriginalXHR = globalThis.XMLHttpRequest;
  const OriginalFormData = globalThis.FormData;
  let abortedFlag = false;

  class MockFormData {
    append() {}
  }
  class MockXHR {
    constructor() {
      this.listeners = new Map();
      this.upload = { addEventListener() {} };
    }
    addEventListener(type, fn) {
      this.listeners.set(type, fn);
    }
    open() {}
    setRequestHeader() {}
    send() {}
    abort() {
      abortedFlag = true;
      this.listeners.get("abort")?.();
    }
  }

  globalThis.XMLHttpRequest = MockXHR;
  globalThis.FormData = MockFormData;
  try {
    const controller = new AbortController();
    const promise = uploadFileForChatApi(
      { name: "orig.png" },
      { baseUrl: "https://example.test", signal: controller.signal },
    );
    controller.abort();
    await assert.rejects(promise, /上传已取消/);
    assert.equal(abortedFlag, true);

    // Pre-aborted signal rejects immediately
    await assert.rejects(
      uploadFileForChatApi(
        { name: "orig.png" },
        { baseUrl: "https://example.test", signal: controller.signal },
      ),
      /上传已取消/,
    );
  } finally {
    globalThis.XMLHttpRequest = OriginalXHR;
    globalThis.FormData = OriginalFormData;
  }
});
