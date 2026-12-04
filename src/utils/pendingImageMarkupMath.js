/**
 * 待发送图片附件手绘红线标注的纯数学、路径平滑与 Canvas 合成逻辑（对齐 FlopsMobile imageMarkupMath.ts）。
 *
 * 所有笔画点以图片归一化坐标 [0, 1] × [0, 1] 存储：
 *  - 窗口缩放或尺寸变化时，笔画严格锁定在图片原像素位置不漂移；
 *  - SVG 预览与离屏 Canvas 导出使用完全一致的二次贝塞尔中点平滑公式，所见即所得。
 */

export const MARKUP_RED_COLOR = "#ef4444";
export const MARKUP_STROKE_WIDTH_RATIO = 0.009;
export const MARKUP_MAX_EXPORT_EDGE = 2048;

function clamp01(v) {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * 计算图片在视口中 object-fit: contain 的精确渲染矩形。
 * @param {number} viewportW
 * @param {number} viewportH
 * @param {number} imageW
 * @param {number} imageH
 * @returns {{ x: number, y: number, width: number, height: number }}
 */
export function computeContainRect(viewportW, viewportH, imageW, imageH) {
  if (!(viewportW > 0) || !(viewportH > 0)) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  if (!(imageW > 0) || !(imageH > 0)) {
    return { x: 0, y: 0, width: viewportW, height: viewportH };
  }
  const ratio = Math.min(viewportW / imageW, viewportH / imageH);
  const width = imageW * ratio;
  const height = imageH * ratio;
  return {
    x: (viewportW - width) / 2,
    y: (viewportH - height) / 2,
    width,
    height,
  };
}

/**
 * 视口坐标 → 图片归一化坐标 [0, 1] × [0, 1]。
 * - clampToImage=false 时，落点在图片外（超过 edgeTolerancePx）返回 null（用于判断起笔是否有效）。
 * - clampToImage=true 时，拖动滑出边界自动钳在 [0, 1]（圈选边缘内容不断笔）。
 */
export function screenPointToImageNorm(screenX, screenY, containRect, opts = {}) {
  if (!containRect || !(containRect.width > 0) || !(containRect.height > 0)) return null;
  const scale = opts.scale && opts.scale > 0 ? opts.scale : 1;
  const tx = opts.tx ?? 0;
  const ty = opts.ty ?? 0;
  const vw =
    opts.viewportW && opts.viewportW > 0 ? opts.viewportW : containRect.x * 2 + containRect.width;
  const vh =
    opts.viewportH && opts.viewportH > 0 ? opts.viewportH : containRect.y * 2 + containRect.height;

  const cx = vw / 2;
  const cy = vh / 2;
  const unzoomedX = (screenX - cx - tx) / scale + cx;
  const unzoomedY = (screenY - cy - ty) / scale + cy;

  const tol = opts.edgeTolerancePx ?? 16;
  const inside =
    unzoomedX >= containRect.x - tol &&
    unzoomedX <= containRect.x + containRect.width + tol &&
    unzoomedY >= containRect.y - tol &&
    unzoomedY <= containRect.y + containRect.height + tol;

  if (!inside && !opts.clampToImage) return null;

  return {
    x: clamp01((unzoomedX - containRect.x) / containRect.width),
    y: clamp01((unzoomedY - containRect.y) / containRect.height),
  };
}

/** 图片归一化坐标 → 渲染矩形局部像素坐标。 */
export function imageNormToRectPoint(pt, rect) {
  return {
    x: clamp01(pt.x) * rect.width,
    y: clamp01(pt.y) * rect.height,
  };
}

/** 计算给定渲染/导出尺寸下的实际线宽（px）。 */
export function computeStrokeWidthPx(
  width,
  height,
  widthRatio = MARKUP_STROKE_WIDTH_RATIO,
  minPx = 2.5,
  maxPx = Number.POSITIVE_INFINITY,
) {
  const base = Math.min(width, height);
  if (!(base > 0)) return minPx;
  const raw = base * widthRatio;
  return Math.max(minPx, Math.min(maxPx, raw));
}

/** 计算导出位图尺寸：保持自然宽高比，长边上限 maxEdge（默认 2048px）。 */
export function computeExportDimensions(naturalW, naturalH, maxEdge = MARKUP_MAX_EXPORT_EDGE) {
  if (!(naturalW > 0) || !(naturalH > 0)) {
    return { width: 1024, height: 1024 };
  }
  const longest = Math.max(naturalW, naturalH);
  if (longest <= maxEdge) {
    return { width: Math.round(naturalW), height: Math.round(naturalH) };
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(naturalW * scale)),
    height: Math.max(1, Math.round(naturalH * scale)),
  };
}

/** 二次贝塞尔中点平滑 SVG path（与 Canvas 导出算法逐项一致）。 */
export function buildSmoothSvgPath(points, rect) {
  if (!Array.isArray(points) || points.length === 0 || !(rect?.width > 0) || !(rect?.height > 0)) {
    return "";
  }
  const p0 = imageNormToRectPoint(points[0], rect);
  if (points.length === 1) {
    return `M ${p0.x.toFixed(2)} ${p0.y.toFixed(2)} L ${(p0.x + 0.1).toFixed(2)} ${p0.y.toFixed(2)}`;
  }
  let d = `M ${p0.x.toFixed(2)} ${p0.y.toFixed(2)}`;
  if (points.length === 2) {
    const p1 = imageNormToRectPoint(points[1], rect);
    return `${d} L ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
  }
  for (let i = 1; i < points.length - 1; i += 1) {
    const curr = imageNormToRectPoint(points[i], rect);
    const next = imageNormToRectPoint(points[i + 1], rect);
    const midX = (curr.x + next.x) / 2;
    const midY = (curr.y + next.y) / 2;
    d += ` Q ${curr.x.toFixed(2)} ${curr.y.toFixed(2)} ${midX.toFixed(2)} ${midY.toFixed(2)}`;
  }
  const last = imageNormToRectPoint(points[points.length - 1], rect);
  d += ` L ${last.x.toFixed(2)} ${last.y.toFixed(2)}`;
  return d;
}

/** 将归一化红线笔画绘制到 Canvas 2D 上下文。 */
export function drawStrokesOnCanvas(ctx, strokes, outW, outH) {
  if (!ctx || !Array.isArray(strokes) || strokes.length === 0) return;
  const base = Math.min(outW, outH);
  for (const st of strokes) {
    const pts = Array.isArray(st?.points) ? st.points : [];
    if (!pts.length) continue;
    const lw = Math.max(3, base * (st.widthRatio || MARKUP_STROKE_WIDTH_RATIO));
    ctx.strokeStyle = st.color || MARKUP_RED_COLOR;
    ctx.fillStyle = st.color || MARKUP_RED_COLOR;
    ctx.lineWidth = lw;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(clamp01(pts[0].x) * outW, clamp01(pts[0].y) * outH, lw / 2, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.beginPath();
    ctx.moveTo(clamp01(pts[0].x) * outW, clamp01(pts[0].y) * outH);
    if (pts.length === 2) {
      ctx.lineTo(clamp01(pts[1].x) * outW, clamp01(pts[1].y) * outH);
    } else {
      for (let i = 1; i < pts.length - 1; i += 1) {
        const cx = clamp01(pts[i].x) * outW;
        const cy = clamp01(pts[i].y) * outH;
        const nx = clamp01(pts[i + 1].x) * outW;
        const ny = clamp01(pts[i + 1].y) * outH;
        ctx.quadraticCurveTo(cx, cy, (cx + nx) / 2, (cy + ny) / 2);
      }
      const last = pts[pts.length - 1];
      ctx.lineTo(clamp01(last.x) * outW, clamp01(last.y) * outH);
    }
    ctx.stroke();
  }
}

/** 判断两份笔画列表是否等价（用于判断编辑态是否有改动）。 */
export function areMarkupStrokesEqual(a, b) {
  const listA = Array.isArray(a) ? a : [];
  const listB = Array.isArray(b) ? b : [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i += 1) {
    const sa = listA[i];
    const sb = listB[i];
    if (
      sa?.id !== sb?.id ||
      sa?.color !== sb?.color ||
      sa?.widthRatio !== sb?.widthRatio
    ) {
      return false;
    }
    const pa = Array.isArray(sa?.points) ? sa.points : [];
    const pb = Array.isArray(sb?.points) ? sb.points : [];
    if (pa.length !== pb.length) return false;
    for (let j = 0; j < pa.length; j += 1) {
      if (pa[j]?.x !== pb[j]?.x || pa[j]?.y !== pb[j]?.y) return false;
    }
  }
  return true;
}

/** 克隆笔画数组，避免编辑态引用污染附件状态。 */
export function cloneMarkupStrokes(strokes) {
  if (!Array.isArray(strokes)) return [];
  return strokes.map((s) => ({
    id: s.id,
    color: s.color || MARKUP_RED_COLOR,
    widthRatio: s.widthRatio || MARKUP_STROKE_WIDTH_RATIO,
    points: Array.isArray(s.points) ? s.points.map((p) => ({ x: p.x, y: p.y })) : [],
  }));
}

/** 解析待发送图片附件的当前预览 URL 与底图 URL。 */
export function resolvePendingImagePreviewUrl(att) {
  if (!att || att.kind !== "image") return "";
  return String(att.previewUrl || att.cosUrl || "").trim();
}

export function resolvePendingImageBaseUrl(att) {
  if (!att || att.kind !== "image") return "";
  return String(att.originalPreviewUrl || att.previewUrl || att.cosUrl || "").trim();
}

function loadHtmlImage(src, { crossOrigin } = {}) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (crossOrigin) img.crossOrigin = crossOrigin;
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("加载原图失败"));
    img.src = src;
  });
}

async function loadImageSourceForCanvas(src) {
  if (!src) throw new Error("图片地址为空");
  if (src.startsWith("blob:") || src.startsWith("data:")) {
    const img = await loadHtmlImage(src);
    return { img, cleanup: () => {} };
  }
  // 远端图片（如草稿恢复后的 cosUrl）：优先 fetch 转本地 blob URL 避免 canvas 污染
  try {
    const res = await fetch(src, { credentials: "omit" });
    if (res.ok) {
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      try {
        const img = await loadHtmlImage(objUrl);
        return { img, cleanup: () => URL.revokeObjectURL(objUrl) };
      } catch (err) {
        URL.revokeObjectURL(objUrl);
        throw err;
      }
    }
  } catch {
    /* fallback below */
  }
  const img = await loadHtmlImage(src, { crossOrigin: "anonymous" });
  return { img, cleanup: () => {} };
}

/**
 * 离屏 HTML5 Canvas 将原图与红线笔画合成新 File（绝不修改原文件）。
 * @param {{
 *   sourceUrl: string,
 *   strokes: Array<{ id?: string, color?: string, widthRatio?: number, points: Array<{ x: number, y: number }> }>,
 *   filename?: string,
 *   mimeType?: string,
 *   maxEdge?: number,
 * }} params
 * @returns {Promise<{ file: File, width: number, height: number, mimeType: string }>}
 */
export async function bakeAnnotatedImageFile({
  sourceUrl,
  strokes,
  filename = "annotated.png",
  mimeType = "image/png",
  maxEdge = MARKUP_MAX_EXPORT_EDGE,
}) {
  const { img, cleanup } = await loadImageSourceForCanvas(sourceUrl);
  try {
    const natW = img.naturalWidth || img.width || 1024;
    const natH = img.naturalHeight || img.height || 1024;
    const { width: outW, height: outH } = computeExportDimensions(natW, natH, maxEdge);
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建图片画布");
    ctx.clearRect(0, 0, outW, outH);
    ctx.drawImage(img, 0, 0, outW, outH);
    drawStrokesOnCanvas(ctx, strokes, outW, outH);

    const outMime = mimeType === "image/png" ? "image/png" : "image/jpeg";
    const quality = outMime === "image/png" ? undefined : 0.92;
    const blob = await new Promise((resolve, reject) => {
      try {
        canvas.toBlob(
          (b) => {
            if (b && b.size > 0) resolve(b);
            else reject(new Error("导出标注图片为空"));
          },
          outMime,
          quality,
        );
      } catch (err) {
        reject(
          new Error(
            err && err.name === "SecurityError"
              ? "远端图片受跨域限制，请重新选择本地图片后再标注"
              : err?.message || "导出标注图片失败",
          ),
        );
      }
    });
    const safeName = String(filename || (outMime === "image/png" ? "annotated.png" : "annotated.jpg"));
    const file = new File([blob], safeName, { type: outMime, lastModified: Date.now() });
    return { file, width: outW, height: outH, mimeType: outMime };
  } finally {
    cleanup();
  }
}
