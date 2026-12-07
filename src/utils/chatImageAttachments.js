import { isPlyAttachment } from "../flowdoc-editor-core/plyAttachment.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { uploadFileForChatApi } from "../apis/file_to_url.js";
import { cloneMarkupStrokes } from "./pendingImageMarkupMath.js";

/** @typedef {"image" | "file"} ChatAttachmentKind */

/**
 * 加号选择的文件：图片走多模态 image_url；其余（PDF 等）上传 COS 后以 flops_attachment 仅传 URL。
 * @param {File} file
 * @returns {ChatAttachmentKind}
 */
export function classifyChatAttachmentKind(file) {
  const t = String(file?.type || "");
  if (!isPlyAttachment(file?.name) && t.startsWith("image/")) {
    return "image";
  }
  return "file";
}

/** @param {Array<{ status?: string, cosUrl?: string | null }>} pendingAttachments */
export function getReadyCosUrlsFromPendingAttachments(pendingAttachments) {
  return getReadyAttachmentsForSend(pendingAttachments)
    .filter((a) => a.kind === "image")
    .map((a) => a.url);
}

/**
 * @param {Array<{ status?: string, cosUrl?: string | null, kind?: ChatAttachmentKind }>} pendingAttachments
 * @returns {Array<{ url: string, filename: string, mimeType: string, kind: ChatAttachmentKind }>}
 */
export function getReadyAttachmentsForSend(pendingAttachments) {
  return (pendingAttachments || [])
    .filter((a) => a.status === "ready" && a.cosUrl)
    .map((a) => ({
      url: a.cosUrl,
      filename: String(a.name || "attachment"),
      mimeType: String(a.mimeType || ""),
      kind: a.kind === "image" ? "image" : "file",
    }));
}

/**
 * 待发队列（agent 在跑时入队）只吃得下图片：服务端 enqueue 的 message 归一化只保留 text /
 * image_url 两种段，flops_attachment 段会被丢弃，且不像正常发送那样被抽进 metadata。
 * 所以非图片附件不入队（入了就静默消失），留在 composer 待发行里随下一条真实发送走。
 *
 * @param {Array<{ id?: string, status?: string, cosUrl?: string | null, kind?: ChatAttachmentKind }>} pendingAttachments
 * @returns {Array<Record<string, unknown>>} 原始 pending 条目（含 id，供入队后定点移除）
 */
export function getQueueableImageAttachments(pendingAttachments) {
  return (pendingAttachments || []).filter(
    (a) => a && a.kind === "image" && a.status === "ready" && a.cosUrl,
  );
}

/**
 * @param {string} textTrim
 * @param {Array<{ url: string, filename: string, mimeType: string, kind: ChatAttachmentKind }>} readyItems
 * @returns {string | Array<Record<string, unknown>>}
 */
export function buildChatOutboundMessage(textTrim, readyItems) {
  const items = readyItems || [];
  if (items.length === 0) {
    return textTrim;
  }

  const hasImages = items.some((x) => x.kind === "image");
  const hasFiles = items.some((x) => x.kind === "file");
  let text = textTrim;
  if (!text) {
    if (hasImages && !hasFiles) {
      text = "请结合图片回复。";
    } else if (hasFiles && !hasImages) {
      text = "请根据聊天附件处理（附件仅提供 URL，需时请用工具读取内容）。";
    } else {
      text = "请结合图片与附件处理（非图片附件仅提供 URL，需时请用工具读取内容）。";
    }
  }

  /** @type {Array<Record<string, unknown>>} */
  const parts = [{ type: "text", text }];
  for (const it of items) {
    if (it.kind === "image") {
      parts.push({ type: "image_url", image_url: { url: it.url } });
    } else {
      const row = {
        type: "flops_attachment",
        url: it.url,
        filename: it.filename,
        presentation: "url_only",
      };
      if (it.mimeType) {
        row.mime_type = it.mimeType;
      }
      parts.push(row);
    }
  }
  return parts;
}

/**
 * @param {string} textTrim
 * @param {string[]} readyUrls
 * @returns {string | Array<{ type: string, text?: string, image_url?: { url: string } }>}
 */
export function buildMultimodalUserMessage(textTrim, readyUrls) {
  const items = (readyUrls || []).map((url) => ({
    url,
    filename: "",
    mimeType: "",
    kind: /** @type {ChatAttachmentKind} */ ("image"),
  }));
  return buildChatOutboundMessage(textTrim, items);
}

function revokeBlobUrl(url) {
  if (typeof url === "string" && url.startsWith("blob:")) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }
}

function revokeAttachmentBlobUrls(item) {
  if (!item) return;
  revokeBlobUrl(item.previewUrl);
  if (item.originalPreviewUrl && item.originalPreviewUrl !== item.previewUrl) {
    revokeBlobUrl(item.originalPreviewUrl);
  }
}

/**
 * 原地替换待发送图片附件的标注结果（纯状态转换，便于单测）：
 * - 保留原 id、name、kind 与在列表中的顺序，不丢失其他附件；
 * - 立即清空旧 cosUrl（防止发送未标注的旧图），切为 uploading 触发重传；
 * - 保留 originalFile / originalPreviewUrl / originalCosUrl，支持再次打开修改或清除标注还原原图。
 */
export function applyAnnotatedAttachmentUpdate({
  attachments,
  attachmentId,
  annotatedFile = null,
  previewUrl = null,
  strokes = [],
  uploadToken = 1,
  revertToOriginal = false,
}) {
  const list = Array.isArray(attachments) ? attachments : [];
  const target = list.find((a) => a && a.id === attachmentId);
  if (!target || target.kind !== "image") {
    return {
      applied: false,
      nextAttachments: [...list],
      updatedItem: null,
      needsUpload: false,
      uploadFile: null,
      revokePreviewUrl: null,
    };
  }

  const originalFile = target.originalFile || target.file || null;
  const originalPreviewUrl = target.originalPreviewUrl || target.previewUrl || target.cosUrl || null;
  const originalCosUrl =
    target.originalCosUrl ||
    (!(target.markupStrokes && target.markupStrokes.length > 0) &&
    target.status === "ready" &&
    target.cosUrl
      ? target.cosUrl
      : null);
  const oldPreviewToRevoke =
    target.previewUrl &&
    target.previewUrl !== originalPreviewUrl &&
    target.previewUrl.startsWith("blob:")
      ? target.previewUrl
      : null;

  if (revertToOriginal) {
    if (!originalPreviewUrl && !originalFile) {
      return {
        applied: false,
        nextAttachments: [...list],
        updatedItem: null,
        needsUpload: false,
        uploadFile: null,
        revokePreviewUrl: null,
      };
    }
    const canRestoreReady = Boolean(originalCosUrl && originalPreviewUrl);
    const updatedItem = {
      ...target,
      file: originalFile || target.file || null,
      mimeType: originalFile?.type || target.mimeType,
      size: Number.isFinite(originalFile?.size) ? originalFile.size : target.size,
      previewUrl: originalPreviewUrl,
      originalFile,
      originalPreviewUrl,
      originalCosUrl,
      cosUrl: canRestoreReady ? originalCosUrl : null,
      status: canRestoreReady ? "ready" : "uploading",
      uploadProgress: canRestoreReady ? undefined : 0,
      error: null,
      markupStrokes: [],
      uploadToken,
    };
    return {
      applied: true,
      nextAttachments: list.map((a) => (a.id === attachmentId ? updatedItem : a)),
      updatedItem,
      needsUpload: !canRestoreReady && Boolean(originalFile),
      uploadFile: !canRestoreReady ? originalFile : null,
      revokePreviewUrl: oldPreviewToRevoke,
    };
  }

  if (!annotatedFile || !previewUrl) {
    return {
      applied: false,
      nextAttachments: [...list],
      updatedItem: null,
      needsUpload: false,
      uploadFile: null,
      revokePreviewUrl: null,
    };
  }

  const updatedItem = {
    ...target,
    file: annotatedFile,
    mimeType: annotatedFile.type || target.mimeType,
    size: Number.isFinite(annotatedFile.size) ? annotatedFile.size : target.size,
    previewUrl,
    originalFile,
    originalPreviewUrl,
    originalCosUrl,
    cosUrl: null,
    status: "uploading",
    uploadProgress: 0,
    error: null,
    markupStrokes: cloneMarkupStrokes(strokes),
    uploadToken,
  };
  return {
    applied: true,
    nextAttachments: list.map((a) => (a.id === attachmentId ? updatedItem : a)),
    updatedItem,
    needsUpload: true,
    uploadFile: annotatedFile,
    revokePreviewUrl: oldPreviewToRevoke,
  };
}

/**
 * @param {{ getServerBaseUrl: () => string, getUploadHeaders?: () => Record<string, string> }} opts
 */
export function useChatImageAttachments({ getServerBaseUrl, getUploadHeaders }) {
  const [pendingAttachments, setPendingAttachments] = useState([]);
  const pendingAttachmentsRef = useRef(pendingAttachments);
  pendingAttachmentsRef.current = pendingAttachments;
  const attachmentInputRef = useRef(null);
  const uploadTokenSeqRef = useRef(1);
  const uploadControllersRef = useRef(new Map());

  const abortUploadById = useCallback((id) => {
    const ctrl = uploadControllersRef.current.get(id);
    if (ctrl) {
      uploadControllersRef.current.delete(id);
      try {
        ctrl.abort();
      } catch {
        /* ignore */
      }
    }
  }, []);

  const abortAllUploads = useCallback(() => {
    for (const ctrl of uploadControllersRef.current.values()) {
      try {
        ctrl.abort();
      } catch {
        /* ignore */
      }
    }
    uploadControllersRef.current.clear();
  }, []);

  useEffect(() => {
    return () => {
      abortAllUploads();
      for (const x of pendingAttachmentsRef.current) {
        revokeAttachmentBlobUrls(x);
      }
    };
  }, [abortAllUploads]);

  const uploadOne = useCallback(
    async (file, onProgress, signal) => {
      const baseUrl = getServerBaseUrl();
      const headers = typeof getUploadHeaders === "function" ? getUploadHeaders() : {};
      return uploadFileForChatApi(file, { baseUrl, headers, signal }, onProgress);
    },
    [getServerBaseUrl, getUploadHeaders],
  );

  const startUploadForAttachment = useCallback(
    (id, file, uploadToken, { recordOriginalCosUrl = false } = {}) => {
      abortUploadById(id);
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      if (controller) uploadControllersRef.current.set(id, controller);
      void (async () => {
        try {
          const uploaded = await uploadOne(
            file,
            (pct) => {
              setPendingAttachments((prev) =>
                prev.map((x) =>
                  x.id === id && x.uploadToken === uploadToken ? { ...x, uploadProgress: pct } : x,
                ),
              );
            },
            controller?.signal,
          );
          if (controller?.signal?.aborted) return;
          setPendingAttachments((prev) =>
            prev.map((x) => {
              if (x.id !== id || x.uploadToken !== uploadToken) return x;
              const next = {
                ...x,
                status: "ready",
                cosUrl: uploaded.url,
                uploadProgress: undefined,
                error: null,
              };
              if (recordOriginalCosUrl && !(x.markupStrokes && x.markupStrokes.length > 0)) {
                next.originalCosUrl = uploaded.url;
              }
              return next;
            }),
          );
        } catch (err) {
          if (controller?.signal?.aborted) return;
          setPendingAttachments((prev) =>
            prev.map((x) =>
              x.id === id && x.uploadToken === uploadToken
                ? {
                    ...x,
                    status: "error",
                    error: err?.message || "上传失败",
                    uploadProgress: undefined,
                  }
                : x,
            ),
          );
        } finally {
          if (controller && uploadControllersRef.current.get(id) === controller) {
            uploadControllersRef.current.delete(id);
          }
        }
      })();
    },
    [abortUploadById, uploadOne],
  );

  const handlePickAttachments = useCallback(() => {
    attachmentInputRef.current?.click();
  }, []);

  const handleAttachmentFiles = useCallback(
    (files) => {
      const raw = Array.from(files || []);
      if (!raw.length) return;

      const added = [];
      for (const file of raw) {
        const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const kind = classifyChatAttachmentKind(file);
        const previewUrl = kind === "image" ? URL.createObjectURL(file) : null;
        const mimeType = String(file.type || "");
        const uploadToken = ++uploadTokenSeqRef.current;
        const entry = {
          id,
          file,
          name: file.name,
          kind,
          mimeType,
          size: Number.isFinite(file.size) ? file.size : undefined,
          previewUrl,
          originalFile: kind === "image" ? file : null,
          originalPreviewUrl: kind === "image" ? previewUrl : null,
          originalCosUrl: null,
          markupStrokes: [],
          cosUrl: null,
          status: "uploading",
          uploadProgress: 0,
          error: null,
          uploadToken,
        };
        added.push(entry);
      }

      const nextList = [...pendingAttachmentsRef.current, ...added];
      pendingAttachmentsRef.current = nextList;
      setPendingAttachments(nextList);

      for (const entry of added) {
        startUploadForAttachment(entry.id, entry.file, entry.uploadToken, {
          recordOriginalCosUrl: entry.kind === "image",
        });
      }
    },
    [startUploadForAttachment],
  );

  const handleAttachmentSelected = useCallback(
    (event) => {
      // FileList 是活列表；清空 input 前复制，否则选中的文件也会被清空。
      const files = Array.from(event.target.files || []);
      event.target.value = "";
      handleAttachmentFiles(files);
    },
    [handleAttachmentFiles],
  );

  const handleUpdateAnnotatedAttachment = useCallback(
    (attachmentId, { file = null, strokes = [], revertToOriginal = false } = {}) => {
      const uploadToken = ++uploadTokenSeqRef.current;
      const nextPreviewUrl = !revertToOriginal && file ? URL.createObjectURL(file) : null;
      const outcome = applyAnnotatedAttachmentUpdate({
        attachments: pendingAttachmentsRef.current,
        attachmentId,
        annotatedFile: file,
        previewUrl: nextPreviewUrl,
        strokes,
        uploadToken,
        revertToOriginal,
      });
      if (!outcome.applied) {
        if (nextPreviewUrl) revokeBlobUrl(nextPreviewUrl);
        return false;
      }
      abortUploadById(attachmentId);
      if (outcome.revokePreviewUrl) revokeBlobUrl(outcome.revokePreviewUrl);
      pendingAttachmentsRef.current = outcome.nextAttachments;
      setPendingAttachments(outcome.nextAttachments);
      if (outcome.needsUpload && outcome.uploadFile) {
        startUploadForAttachment(attachmentId, outcome.uploadFile, uploadToken, {
          recordOriginalCosUrl: Boolean(revertToOriginal),
        });
      }
      return true;
    },
    [abortUploadById, startUploadForAttachment],
  );

  const handleRemoveAttachment = useCallback(
    (indexToRemove) => {
      const prev = pendingAttachmentsRef.current;
      const item = prev[indexToRemove];
      if (!item) return;
      abortUploadById(item.id);
      revokeAttachmentBlobUrls(item);
      const next = prev.filter((_, i) => i !== indexToRemove);
      pendingAttachmentsRef.current = next;
      setPendingAttachments(next);
    },
    [abortUploadById],
  );

  const clearPendingAttachments = useCallback(() => {
    abortAllUploads();
    for (const x of pendingAttachmentsRef.current) {
      revokeAttachmentBlobUrls(x);
    }
    pendingAttachmentsRef.current = [];
    setPendingAttachments([]);
  }, [abortAllUploads]);

  /** 草稿恢复专用：先释放当前 blob URL，再以已校验的持久化条目整体替换。 */
  const replacePendingAttachments = useCallback(
    (items) => {
      abortAllUploads();
      for (const x of pendingAttachmentsRef.current) {
        revokeAttachmentBlobUrls(x);
      }
      const next = Array.isArray(items) ? items : [];
      pendingAttachmentsRef.current = next;
      setPendingAttachments(next);
    },
    [abortAllUploads],
  );

  /** 按 id 定点移除（入队只带走图片段 → 只清掉被带走的那几张，非图片附件仍留在行里）。 */
  const removePendingAttachmentsByIds = useCallback(
    (ids) => {
      const kill = new Set((ids || []).filter(Boolean));
      if (kill.size === 0) return;
      const prev = pendingAttachmentsRef.current;
      for (const x of prev) {
        if (kill.has(x?.id)) {
          abortUploadById(x.id);
          revokeAttachmentBlobUrls(x);
        }
      }
      const next = prev.filter((x) => !kill.has(x?.id));
      pendingAttachmentsRef.current = next;
      setPendingAttachments(next);
    },
    [abortUploadById],
  );

  return {
    pendingAttachments,
    attachmentInputRef,
    handlePickAttachments,
    handleAttachmentSelected,
    handleAttachmentFiles,
    handleUpdateAnnotatedAttachment,
    handleRemoveAttachment,
    clearPendingAttachments,
    replacePendingAttachments,
    removePendingAttachmentsByIds,
  };
}
