import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Pencil, Trash2, Undo2, X } from "lucide-react";
import { detectPreviewTopOffset } from "../flowdoc-editor-core/previewTopOffset.js";
import {
  MARKUP_RED_COLOR,
  MARKUP_STROKE_WIDTH_RATIO,
  areMarkupStrokesEqual,
  bakeAnnotatedImageFile,
  buildSmoothSvgPath,
  cloneMarkupStrokes,
  computeContainRect,
  computeStrokeWidthPx,
  resolvePendingImageBaseUrl,
  resolvePendingImagePreviewUrl,
  screenPointToImageNorm,
} from "../utils/pendingImageMarkupMath.js";
import "./PendingImageMarkupModal.css";

const MIN_SCALE = 1;
const MAX_SCALE = 8;
const MOVE_SUPPRESS_CLICK = 8;

function clampScale(s) {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
}

/**
 * 待发送图片附件的全屏预览 + 手绘红线标注弹窗（参考 FlopsMobile PendingImageMarkupModal 与 Desktop PaperImagePreview）。
 *
 * - preview 模式：深色遮罩全屏看图（滚轮缩放 / 双击 2.5x / 拖拽平移 / 多图左右切换 / Esc 或点遮罩关闭），
 *   顶栏右侧提供清晰「标注」入口。
 * - draw 模式：固定原图画布 + 归一化坐标 SVG 红线覆盖层（支持鼠标/触控板手绘、撤销、清除、⌘Z），
 *   取消零改动；确认经离屏 Canvas 合成新 File 回调宿主原地替换并重新上传（清空标注可还原原图）。
 */
export default function PendingImageMarkupModal({
  images,
  activeAttachmentId,
  initialMode = "preview",
  onSelectAttachmentId,
  onClose,
  onConfirmAnnotated,
  topOffset,
}) {
  const list = useMemo(() => (Array.isArray(images) ? images : []), [images]);
  const activeIndex = useMemo(
    () => list.findIndex((item) => item && item.id === activeAttachmentId),
    [list, activeAttachmentId],
  );
  const attachment = activeIndex >= 0 ? list[activeIndex] : null;
  const resolvedTopOffset = typeof topOffset === "number" ? topOffset : detectPreviewTopOffset();

  if (!attachment) return null;

  return createPortal(
    <PendingImageMarkupBody
      key={`${attachment.id}:${initialMode}`}
      images={list}
      activeIndex={activeIndex}
      attachment={attachment}
      initialMode={initialMode}
      topOffset={resolvedTopOffset}
      onSelectAttachmentId={onSelectAttachmentId}
      onClose={onClose}
      onConfirmAnnotated={onConfirmAnnotated}
    />,
    document.body,
  );
}

function PendingImageMarkupBody({
  images,
  activeIndex,
  attachment,
  initialMode,
  topOffset,
  onSelectAttachmentId,
  onClose,
  onConfirmAnnotated,
}) {
  const [mode, setMode] = useState(initialMode === "draw" ? "draw" : "preview");
  const initialStrokes = useMemo(
    () => cloneMarkupStrokes(attachment.markupStrokes),
    [attachment.id, attachment.markupStrokes],
  );
  const [strokes, setStrokes] = useState(() => cloneMarkupStrokes(attachment.markupStrokes));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [previewDims, setPreviewDims] = useState(null);
  const [drawViewport, setDrawViewport] = useState({ width: 0, height: 0 });
  const [drawNaturalSize, setDrawNaturalSize] = useState({ width: 0, height: 0 });

  const mountedRef = useRef(true);
  const drawStageRef = useRef(null);
  const drawImgRef = useRef(null);
  const activeStrokeIdRef = useRef(null);
  const activePointerIdRef = useRef(null);

  // preview 模式缩放/平移 refs（与 PaperImagePreview 一致，直接改 transform 不触发 React 重渲染）
  const previewStageRef = useRef(null);
  const previewImgWrapRef = useRef(null);
  const transformRef = useRef({ scale: 1, tx: 0, ty: 0 });
  const panRef = useRef(null);
  const pointerMovedRef = useRef(false);

  const previewSrc = resolvePendingImagePreviewUrl(attachment);
  const drawBaseSrc = resolvePendingImageBaseUrl(attachment);
  const total = images.length;
  const hadInitialStrokes = initialStrokes.length > 0;
  const hasExistingAnnotations = hadInitialStrokes;
  const hasStrokeChanges = hadInitialStrokes
    ? !areMarkupStrokesEqual(strokes, initialStrokes)
    : strokes.length > 0;
  const canConfirm = !saving && hasStrokeChanges;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 打开期间锁 body 滚动并认领全局 Esc（防止桌面端 Esc 切侧边栏）
  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const releaseEscClaim = window.__flopsEscClaim?.acquire?.();
    return () => {
      document.body.style.overflow = prevOverflow;
      releaseEscClaim?.();
    };
  }, []);

  // 切图或进出 draw 模式时重置状态
  const applyPreviewTransform = useCallback(() => {
    const el = previewImgWrapRef.current;
    if (!el) return;
    const { scale, tx, ty } = transformRef.current;
    el.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
  }, []);

  const resetPreviewTransform = useCallback(() => {
    transformRef.current = { scale: 1, tx: 0, ty: 0 };
    applyPreviewTransform();
  }, [applyPreviewTransform]);

  useLayoutEffect(() => {
    setPreviewDims(null);
    resetPreviewTransform();
  }, [attachment.id, previewSrc, mode, resetPreviewTransform]);

  const applyScaleAbout = useCallback(
    (nextScaleRaw, clientX, clientY) => {
      const stage = previewStageRef.current;
      if (!stage) return;
      const nextScale = clampScale(nextScaleRaw);
      const rect = stage.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const t = transformRef.current;
      const ratio = nextScale / t.scale;
      const ox = clientX - cx;
      const oy = clientY - cy;
      t.tx = ox - (ox - t.tx) * ratio;
      t.ty = oy - (oy - t.ty) * ratio;
      t.scale = nextScale;
      if (nextScale <= MIN_SCALE) {
        t.scale = MIN_SCALE;
        t.tx = 0;
        t.ty = 0;
      }
      applyPreviewTransform();
    },
    [applyPreviewTransform],
  );

  // preview 滚轮缩放
  useEffect(() => {
    if (mode !== "preview") return undefined;
    const stage = previewStageRef.current;
    if (!stage) return undefined;
    const onWheel = (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      applyScaleAbout(transformRef.current.scale * factor, e.clientX, e.clientY);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [mode, applyScaleAbout]);

  // draw 模式测量画布视口（支持窗口缩放实时跟随）
  useLayoutEffect(() => {
    if (mode !== "draw") return undefined;
    const stage = drawStageRef.current;
    if (!stage) return undefined;
    const updateSize = () => {
      const rect = stage.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setDrawViewport((prev) =>
          prev.width === rect.width && prev.height === rect.height
            ? prev
            : { width: rect.width, height: rect.height },
        );
      }
    };
    updateSize();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(updateSize);
      ro.observe(stage);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", updateSize);
    return () => window.removeEventListener("resize", updateSize);
  }, [mode]);

  // draw 模式如果底图已缓存加载，补读自然尺寸
  useLayoutEffect(() => {
    if (mode !== "draw") return;
    const img = drawImgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setDrawNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
    }
  }, [mode, drawBaseSrc]);

  const containRect = useMemo(
    () =>
      computeContainRect(
        drawViewport.width,
        drawViewport.height,
        drawNaturalSize.width,
        drawNaturalSize.height,
      ),
    [drawViewport.width, drawViewport.height, drawNaturalSize.width, drawNaturalSize.height],
  );
  const containRectRef = useRef(containRect);
  containRectRef.current = containRect;
  const drawViewportRef = useRef(drawViewport);
  drawViewportRef.current = drawViewport;

  const svgStrokeWidth = useMemo(
    () =>
      computeStrokeWidthPx(
        containRect.width,
        containRect.height,
        MARKUP_STROKE_WIDTH_RATIO,
        2.5,
        10,
      ),
    [containRect.width, containRect.height],
  );

  const goPrev = useCallback(() => {
    if (activeIndex > 0) {
      onSelectAttachmentId?.(images[activeIndex - 1].id);
    }
  }, [activeIndex, images, onSelectAttachmentId]);

  const goNext = useCallback(() => {
    if (activeIndex >= 0 && activeIndex < total - 1) {
      onSelectAttachmentId?.(images[activeIndex + 1].id);
    }
  }, [activeIndex, images, total, onSelectAttachmentId]);

  const enterDrawMode = useCallback(() => {
    setSaveError("");
    setStrokes(cloneMarkupStrokes(attachment.markupStrokes));
    setMode("draw");
  }, [attachment.markupStrokes]);

  const handleCancelDraw = useCallback(() => {
    if (saving) return;
    setSaveError("");
    setStrokes([]);
    onClose?.();
  }, [saving, onClose]);

  const handleUndo = useCallback(() => {
    if (saving) return;
    setSaveError("");
    setStrokes((prev) => (prev.length > 0 ? prev.slice(0, -1) : prev));
  }, [saving]);

  const handleClear = useCallback(() => {
    if (saving) return;
    setSaveError("");
    setStrokes([]);
  }, [saving]);

  const handleConfirm = useCallback(async () => {
    if (!canConfirm) return;
    setSaveError("");

    // 已标注图片被全部清除 → 还原原图（若有原图源）
    if (strokes.length === 0 && hadInitialStrokes) {
      onConfirmAnnotated?.(attachment.id, {
        file: null,
        strokes: [],
        revertToOriginal: true,
      });
      onClose?.();
      return;
    }

    if (!drawBaseSrc || strokes.length === 0) return;
    setSaving(true);
    try {
      const baked = await bakeAnnotatedImageFile({
        sourceUrl: drawBaseSrc,
        strokes,
        filename: attachment.name || "annotated.png",
        mimeType: attachment.mimeType || "image/png",
      });
      if (!mountedRef.current) return;
      onConfirmAnnotated?.(attachment.id, {
        file: baked.file,
        strokes: cloneMarkupStrokes(strokes),
        revertToOriginal: false,
      });
      onClose?.();
    } catch (err) {
      if (!mountedRef.current) return;
      setSaveError(err?.message || "保存标注失败，请重试");
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }, [
    canConfirm,
    strokes,
    hadInitialStrokes,
    drawBaseSrc,
    attachment.id,
    attachment.name,
    attachment.mimeType,
    onConfirmAnnotated,
    onClose,
  ]);

  // 键盘快捷键：Esc 关闭/取消，preview 支持左右切图，draw 支持 ⌘Z 撤销 & ⌘Enter 确认
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (mode === "draw") handleCancelDraw();
        else onClose?.();
        return;
      }
      if (mode === "preview") {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          goPrev();
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          goNext();
        }
        return;
      }
      if (mode === "draw") {
        if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
          e.preventDefault();
          handleUndo();
        } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canConfirm) {
          e.preventDefault();
          void handleConfirm();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mode, handleCancelDraw, onClose, goPrev, goNext, handleUndo, handleConfirm, canConfirm]);

  // -------------------- Preview 指针交互 --------------------
  const onPreviewPointerDown = useCallback((e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    try {
      previewStageRef.current?.setPointerCapture?.(e.pointerId);
    } catch {
      /* ignore synthetic or already-released pointer */
    }
    pointerMovedRef.current = false;
    if (transformRef.current.scale > 1) {
      panRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        startTx: transformRef.current.tx,
        startTy: transformRef.current.ty,
      };
    } else {
      panRef.current = null;
    }
  }, []);

  const onPreviewPointerMove = useCallback(
    (e) => {
      if (!panRef.current) return;
      const dx = e.clientX - panRef.current.startX;
      const dy = e.clientY - panRef.current.startY;
      if (Math.abs(dx) > MOVE_SUPPRESS_CLICK || Math.abs(dy) > MOVE_SUPPRESS_CLICK) {
        pointerMovedRef.current = true;
      }
      transformRef.current.tx = panRef.current.startTx + dx;
      transformRef.current.ty = panRef.current.startTy + dy;
      applyPreviewTransform();
    },
    [applyPreviewTransform],
  );

  const onPreviewPointerUp = useCallback(() => {
    panRef.current = null;
    if (transformRef.current.scale <= MIN_SCALE) {
      transformRef.current.tx = 0;
      transformRef.current.ty = 0;
      applyPreviewTransform();
    }
  }, [applyPreviewTransform]);

  const onPreviewStageClick = useCallback(
    (e) => {
      if (pointerMovedRef.current) {
        pointerMovedRef.current = false;
        return;
      }
      if (e.target === previewStageRef.current) onClose?.();
    },
    [onClose],
  );

  const onPreviewDoubleClick = useCallback(
    (e) => {
      e.preventDefault();
      const nextScale = transformRef.current.scale > 1 ? MIN_SCALE : 2.5;
      applyScaleAbout(nextScale, e.clientX, e.clientY);
    },
    [applyScaleAbout],
  );

  // -------------------- Draw 指针手绘交互 --------------------
  const getStageLocalPoint = useCallback((e) => {
    const stage = drawStageRef.current;
    if (!stage) return null;
    const rect = stage.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }, []);

  const onDrawPointerDown = useCallback(
    (e) => {
      if (saving) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const local = getStageLocalPoint(e);
      if (!local) return;
      const rect = containRectRef.current;
      const vp = drawViewportRef.current;
      const pt = screenPointToImageNorm(local.x, local.y, rect, {
        viewportW: vp.width,
        viewportH: vp.height,
        clampToImage: false,
        edgeTolerancePx: 18,
      });
      if (!pt) return;
      e.preventDefault();
      try {
        drawStageRef.current?.setPointerCapture?.(e.pointerId);
      } catch {
        /* ignore synthetic or already-released pointer */
      }
      activePointerIdRef.current = e.pointerId;
      const id = `stroke-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      activeStrokeIdRef.current = id;
      setSaveError("");
      setStrokes((prev) => [
        ...prev,
        {
          id,
          color: MARKUP_RED_COLOR,
          widthRatio: MARKUP_STROKE_WIDTH_RATIO,
          points: [pt],
        },
      ]);
    },
    [saving, getStageLocalPoint],
  );

  const onDrawPointerMove = useCallback(
    (e) => {
      if (saving || !activeStrokeIdRef.current) return;
      if (activePointerIdRef.current != null && e.pointerId !== activePointerIdRef.current) return;
      const local = getStageLocalPoint(e);
      if (!local) return;
      const rect = containRectRef.current;
      const vp = drawViewportRef.current;
      const pt = screenPointToImageNorm(local.x, local.y, rect, {
        viewportW: vp.width,
        viewportH: vp.height,
        clampToImage: true,
      });
      if (!pt) return;
      const strokeId = activeStrokeIdRef.current;
      setStrokes((prev) => {
        if (prev.length === 0) return prev;
        const last = prev[prev.length - 1];
        if (last.id !== strokeId) return prev;
        const prevPt = last.points[last.points.length - 1];
        if (prevPt) {
          const dx = (pt.x - prevPt.x) * rect.width;
          const dy = (pt.y - prevPt.y) * rect.height;
          if (dx * dx + dy * dy < 2.25) return prev;
        }
        return [...prev.slice(0, -1), { ...last, points: [...last.points, pt] }];
      });
    },
    [saving, getStageLocalPoint],
  );

  const finishDrawPointer = useCallback((e) => {
    if (activePointerIdRef.current != null && e?.pointerId === activePointerIdRef.current) {
      try {
        drawStageRef.current?.releasePointerCapture?.(e.pointerId);
      } catch {
        /* ignore */
      }
      activePointerIdRef.current = null;
    }
    activeStrokeIdRef.current = null;
  }, []);

  const statusText =
    attachment.status === "uploading"
      ? typeof attachment.uploadProgress === "number" &&
        attachment.uploadProgress > 0 &&
        attachment.uploadProgress < 100
        ? `上传中 ${attachment.uploadProgress}%`
        : "上传中…"
      : attachment.status === "error"
        ? attachment.error || "上传失败"
        : hasExistingAnnotations
          ? "已标注"
          : "";

  const resolutionLabel =
    previewDims && previewDims.width > 0 && previewDims.height > 0
      ? `${previewDims.width} × ${previewDims.height}`
      : "";

  const drawHeading =
    strokes.length > 0
      ? `已标注 ${strokes.length} 笔`
      : hadInitialStrokes
        ? "已清除标注 · 点完成将还原原图"
        : "手绘红线标注";

  return (
    <div
      className={`pending-img-markup-overlay pending-img-markup-overlay--${mode}`}
      role="dialog"
      aria-modal="true"
      aria-label={mode === "draw" ? "图片红线标注" : "待发送图片预览"}
      data-testid="pending-image-markup-modal"
      data-mode={mode}
    >
      <div className="pending-img-markup-scrim" aria-hidden="true" />

      {mode === "preview" ? (
        <>
          <div
            className="pending-img-markup-toolbar"
            style={topOffset ? { top: `${topOffset}px` } : undefined}
          >
            <div className="pending-img-markup-counter" aria-live="polite">
              {total > 1 ? `${activeIndex + 1} / ${total}` : ""}
            </div>
            <div className="pending-img-markup-caption">
              <span className="pending-img-markup-name" title={attachment.name || "图片预览"}>
                {attachment.name || "图片预览"}
              </span>
              {resolutionLabel ? (
                <span className="pending-img-markup-meta">{resolutionLabel}</span>
              ) : null}
              {statusText ? (
                <span
                  className={`pending-img-markup-status${
                    attachment.status === "error" ? " is-error" : ""
                  }`}
                >
                  {statusText}
                </span>
              ) : null}
            </div>
            <div className="pending-img-markup-actions">
              <button
                type="button"
                className="pending-img-markup-pencil-btn"
                onClick={enterDrawMode}
                aria-label={hasExistingAnnotations ? "编辑标注" : "标注图片"}
                data-testid="pending-image-preview-pencil"
              >
                <Pencil size={14} strokeWidth={2} aria-hidden="true" />
                <span>{hasExistingAnnotations ? "编辑标注" : "标注"}</span>
              </button>
              <button
                type="button"
                className="pending-img-markup-close-btn"
                onClick={() => onClose?.()}
                aria-label="关闭预览"
                title="关闭 (Esc)"
                data-testid="pending-image-preview-close"
              >
                <X size={19} strokeWidth={1.9} aria-hidden="true" />
              </button>
            </div>
          </div>

          {total > 1 ? (
            <button
              type="button"
              className="pending-img-markup-nav pending-img-markup-nav--prev"
              aria-label="上一张"
              disabled={activeIndex <= 0}
              onClick={goPrev}
              style={topOffset ? { top: `calc(50% + ${topOffset / 2}px)` } : undefined}
            >
              <ChevronLeft size={28} strokeWidth={1.8} aria-hidden="true" />
            </button>
          ) : null}

          <div
            ref={previewStageRef}
            className="pending-img-markup-preview-stage"
            style={
              topOffset
                ? { paddingTop: `${topOffset}px`, "--pim-top-offset": `${topOffset}px` }
                : undefined
            }
            onPointerDown={onPreviewPointerDown}
            onPointerMove={onPreviewPointerMove}
            onPointerUp={onPreviewPointerUp}
            onPointerCancel={onPreviewPointerUp}
            onClick={onPreviewStageClick}
            onDoubleClick={onPreviewDoubleClick}
          >
            <div ref={previewImgWrapRef} className="pending-img-markup-imgwrap">
              <img
                key={`${attachment.id}:${previewSrc}`}
                src={previewSrc}
                alt={attachment.name || ""}
                className="pending-img-markup-preview-img"
                draggable={false}
                onLoad={(e) => {
                  const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
                  setPreviewDims(w > 0 && h > 0 ? { width: w, height: h } : null);
                }}
              />
            </div>
          </div>

          {total > 1 ? (
            <button
              type="button"
              className="pending-img-markup-nav pending-img-markup-nav--next"
              aria-label="下一张"
              disabled={activeIndex >= total - 1}
              onClick={goNext}
              style={topOffset ? { top: `calc(50% + ${topOffset / 2}px)` } : undefined}
            >
              <ChevronRight size={28} strokeWidth={1.8} aria-hidden="true" />
            </button>
          ) : null}
        </>
      ) : (
        <div
          className="pending-img-markup-draw-layout"
          style={topOffset ? { paddingTop: `${topOffset}px` } : undefined}
        >
          <div className="pending-img-markup-draw-topbar">
            <button
              type="button"
              className="pending-img-markup-pill-btn"
              onClick={handleCancelDraw}
              disabled={saving}
              aria-label="取消标注"
              data-testid="image-markup-cancel"
            >
              取消
            </button>
            <div className="pending-img-markup-draw-title">
              <span>{drawHeading}</span>
              {attachment.name ? (
                <span className="pending-img-markup-draw-subname" title={attachment.name}>
                  {attachment.name}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              className={`pending-img-markup-confirm-btn${canConfirm ? " is-enabled" : ""}`}
              onClick={() => void handleConfirm()}
              disabled={!canConfirm}
              aria-label="完成标注"
              data-testid="image-markup-confirm"
            >
              {saving ? "保存中…" : "完成"}
            </button>
          </div>

          {saveError ? (
            <div className="pending-img-markup-error-banner" role="alert">
              {saveError}
            </div>
          ) : null}

          <div
            ref={drawStageRef}
            className="pending-img-markup-draw-stage"
            onPointerDown={onDrawPointerDown}
            onPointerMove={onDrawPointerMove}
            onPointerUp={finishDrawPointer}
            onPointerCancel={finishDrawPointer}
            data-testid="image-markup-canvas"
          >
            {drawBaseSrc ? (
              <img
                ref={drawImgRef}
                src={drawBaseSrc}
                alt={attachment.name || ""}
                className="pending-img-markup-draw-img"
                draggable={false}
                onLoad={(e) => {
                  const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
                  if (w > 0 && h > 0) {
                    setDrawNaturalSize((prev) =>
                      prev.width === w && prev.height === h ? prev : { width: w, height: h },
                    );
                  }
                }}
              />
            ) : null}

            {containRect.width > 0 && containRect.height > 0 ? (
              <svg
                className="pending-img-markup-svg"
                width={containRect.width}
                height={containRect.height}
                viewBox={`0 0 ${containRect.width} ${containRect.height}`}
                style={{
                  left: `${containRect.x}px`,
                  top: `${containRect.y}px`,
                }}
                aria-hidden="true"
              >
                {strokes.map((stroke) => {
                  const d = buildSmoothSvgPath(stroke.points, containRect);
                  if (!d) return null;
                  return (
                    <path
                      key={stroke.id}
                      d={d}
                      stroke={stroke.color || MARKUP_RED_COLOR}
                      strokeWidth={svgStrokeWidth}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      fill="none"
                    />
                  );
                })}
              </svg>
            ) : null}
          </div>

          <div className="pending-img-markup-bottombar">
            <div className="pending-img-markup-tool-capsule">
              <span className="pending-img-markup-redpen">
                <span className="pending-img-markup-redpen-dot" aria-hidden="true" />
                <span>红线</span>
              </span>
              <span className="pending-img-markup-tool-divider" aria-hidden="true" />
              <button
                type="button"
                className="pending-img-markup-tool-btn"
                onClick={handleUndo}
                disabled={saving || strokes.length === 0}
                aria-label="撤销上一笔"
                title="撤销上一笔 (⌘Z)"
                data-testid="image-markup-undo"
              >
                <Undo2 size={15} strokeWidth={2} aria-hidden="true" />
                <span>撤销</span>
              </button>
              <button
                type="button"
                className="pending-img-markup-tool-btn"
                onClick={handleClear}
                disabled={saving || strokes.length === 0}
                aria-label="清除全部红线"
                title="清除全部红线"
                data-testid="image-markup-clear"
              >
                <Trash2 size={15} strokeWidth={2} aria-hidden="true" />
                <span>清除</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
