import React, { useCallback, useEffect, useMemo, useState } from "react";
import { X } from "lucide-react";
import { AttachmentIcon } from "../flowdoc-editor-core/attachmentIcon.jsx";
import AttachmentPreviewModal from "../flowdoc-editor-core/AttachmentPreviewModal.jsx";
import { resolvePendingImagePreviewUrl } from "../utils/pendingImageMarkupMath.js";
import PendingImageMarkupModal from "./PendingImageMarkupModal.jsx";

/**
 * 桌面端待发送附件行（无边框胶囊，视觉与推荐回复气泡对齐）：
 * - 图片附件：点击缩略图/名称打开全屏预览（支持缩放与多图切换），通过预览顶栏进入红线标注或编辑已有标注；
 * - 非图片附件：上传完成后可点击复用 AttachmentPreviewModal 预览，上传中/失败态保持非交互展示；
 * - 删除附件或切走面板时自动关闭对应预览/标注弹窗，避免脏状态或丢附件。
 */
export default function PendingImageAttachmentsRow({
  items,
  onRemove,
  onAnnotateImage,
  active = true,
  className = "",
}) {
  const list = useMemo(() => (Array.isArray(items) ? items : []), [items]);
  const [imageModal, setImageModal] = useState(null);
  const [fileModalAttachmentId, setFileModalAttachmentId] = useState(null);

  const previewableImages = useMemo(
    () => list.filter((att) => att && att.kind === "image" && Boolean(resolvePendingImagePreviewUrl(att))),
    [list],
  );

  const previewableFiles = useMemo(
    () => list.filter((att) => att && att.kind === "file" && att.status === "ready" && Boolean(att.cosUrl)),
    [list],
  );

  const fileModalAttachments = useMemo(
    () =>
      previewableFiles.map((att) => ({
        url: att.cosUrl,
        filename: att.name || "附件",
        mime_type: att.mimeType || "",
        size_bytes: typeof att.size === "number" ? att.size : undefined,
        source: "user",
      })),
    [previewableFiles],
  );

  const fileModalInitialIndex = useMemo(() => {
    if (!fileModalAttachmentId) return -1;
    return previewableFiles.findIndex((att) => att.id === fileModalAttachmentId);
  }, [previewableFiles, fileModalAttachmentId]);

  // 切离当前面板时关闭浮层，防止后台面板残留全屏遮罩
  useEffect(() => {
    if (!active) {
      setImageModal(null);
      setFileModalAttachmentId(null);
    }
  }, [active]);

  // 附件被移除或清空时自动收起对应弹窗
  useEffect(() => {
    if (imageModal && !previewableImages.some((att) => att.id === imageModal.attachmentId)) {
      setImageModal(null);
    }
  }, [imageModal, previewableImages]);

  useEffect(() => {
    if (fileModalAttachmentId && fileModalInitialIndex < 0) {
      setFileModalAttachmentId(null);
    }
  }, [fileModalAttachmentId, fileModalInitialIndex]);

  const openImageModal = useCallback((attachmentId) => {
    if (!attachmentId) return;
    setFileModalAttachmentId(null);
    setImageModal({ attachmentId });
  }, []);

  const openFileModal = useCallback((attachmentId) => {
    if (!attachmentId) return;
    setImageModal(null);
    setFileModalAttachmentId(attachmentId);
  }, []);

  const handleRemoveItem = useCallback(
    (index, id) => {
      if (id) {
        setImageModal((prev) => (prev?.attachmentId === id ? null : prev));
        setFileModalAttachmentId((prev) => (prev === id ? null : prev));
      }
      onRemove?.(index);
    },
    [onRemove],
  );

  if (list.length === 0) return null;

  return (
    <>
      <div className={`attachment-row${className ? ` ${className}` : ""}`}>
        {list.map((att, index) => {
          const previewUrl = resolvePendingImagePreviewUrl(att);
          const isPreviewableImage = att.kind === "image" && Boolean(previewUrl);
          const isPreviewableFile = att.kind === "file" && att.status === "ready" && Boolean(att.cosUrl);
          const isInteractive = isPreviewableImage || isPreviewableFile;

          const bodyContent = (
            <>
              <span className="attachment-thumb-wrap">
                {previewUrl ? (
                  <img src={previewUrl} alt="" className="attachment-thumb" />
                ) : (
                  <span className="attachment-thumb attachment-thumb--file" aria-hidden="true">
                    <AttachmentIcon filename={att.name} mimeType={att.mimeType} size={18} />
                  </span>
                )}
                {att.status === "uploading" ? (
                  <>
                    {typeof att.uploadProgress === "number" &&
                    att.uploadProgress >= 0 &&
                    att.uploadProgress < 100 ? (
                      <span className="attachment-thumb-progress-track" aria-hidden="true">
                        <span
                          className="attachment-thumb-progress-fill"
                          style={{
                            width: `${Math.min(100, Math.max(0, att.uploadProgress))}%`,
                          }}
                        />
                      </span>
                    ) : null}
                    <span
                      className={`attachment-thumb-badge${
                        typeof att.uploadProgress === "number" &&
                        att.uploadProgress > 0 &&
                        att.uploadProgress < 100
                          ? " attachment-thumb-badge--compact-pct"
                          : ""
                      }`}
                    >
                      {typeof att.uploadProgress === "number" &&
                      att.uploadProgress > 0 &&
                      att.uploadProgress < 100
                        ? `${att.uploadProgress}%`
                        : "上传中…"}
                    </span>
                  </>
                ) : null}
                {att.status === "error" ? (
                  <span
                    className="attachment-thumb-badge attachment-thumb-badge--err"
                    title={att.error || ""}
                  >
                    失败
                  </span>
                ) : null}
              </span>
              <span className="attachment-chip-filename" title={att.error || att.name}>
                {att.name}
              </span>
            </>
          );

          return (
            <span
              key={att.id || `${att.name}-${index}`}
              className={`attachment-chip attachment-chip-image${
                att.kind === "file" ? " attachment-chip-file" : ""
              }${att.status === "error" ? " attachment-chip--error" : ""}${
                isInteractive ? " attachment-chip--interactive" : ""
              }`}
            >
              {isPreviewableImage ? (
                <button
                  type="button"
                  className="attachment-chip-body attachment-chip-body--clickable"
                  onClick={() => openImageModal(att.id)}
                  title={`预览图片 ${att.name}`}
                  aria-label={`预览图片 ${att.name}`}
                  data-testid={`pending-attach-preview-${att.id}`}
                >
                  {bodyContent}
                </button>
              ) : isPreviewableFile ? (
                <button
                  type="button"
                  className="attachment-chip-body attachment-chip-body--clickable"
                  onClick={() => openFileModal(att.id)}
                  title={`预览文件 ${att.name}`}
                  aria-label={`预览文件 ${att.name}`}
                  data-testid={`pending-attach-file-${att.id}`}
                >
                  {bodyContent}
                </button>
              ) : (
                <span className="attachment-chip-body" title={att.error || att.name}>
                  {bodyContent}
                </span>
              )}

              <button
                type="button"
                onClick={() => handleRemoveItem(index, att.id)}
                className="attachment-chip-remove"
                title="移除"
                aria-label={`移除 ${att.name}`}
                data-testid={`pending-attach-remove-${att.id}`}
              >
                <X size={13} strokeWidth={2.2} aria-hidden="true" />
              </button>
            </span>
          );
        })}
      </div>

      {imageModal ? (
        <PendingImageMarkupModal
          images={previewableImages}
          activeAttachmentId={imageModal.attachmentId}
          onSelectAttachmentId={(nextId) =>
            setImageModal((prev) => (prev ? { ...prev, attachmentId: nextId } : prev))
          }
          onClose={() => setImageModal(null)}
          onConfirmAnnotated={onAnnotateImage}
        />
      ) : null}

      <AttachmentPreviewModal
        open={fileModalInitialIndex >= 0}
        onClose={() => setFileModalAttachmentId(null)}
        attachments={fileModalAttachments}
        initialIndex={fileModalInitialIndex >= 0 ? fileModalInitialIndex : 0}
      />
    </>
  );
}
