import React from "react";

/** 与 FlopsWeb Chat.jsx 预发送区一致：缩略图 + 上传态 */
export default function PendingImageAttachmentsRow({ items, onRemove, className = "" }) {
  if (!items || items.length === 0) return null;
  return (
    <div className={`attachment-row${className ? ` ${className}` : ""}`}>
      {items.map((att, index) => (
        <span
          key={att.id || `${att.name}-${index}`}
          className={`attachment-chip attachment-chip-image${
            att.kind === "file" ? " attachment-chip-file" : ""
          }${att.status === "error" ? " attachment-chip--error" : ""}`}
        >
          <span className="attachment-thumb-wrap">
            {att.previewUrl ? (
              <img src={att.previewUrl} alt="" className="attachment-thumb" />
            ) : (
              <span className="attachment-thumb attachment-thumb--file" aria-hidden="true">
                📎
              </span>
            )}
            {att.status === "uploading" ? (
              <span className="attachment-thumb-badge">上传中</span>
            ) : null}
            {att.status === "error" ? (
              <span className="attachment-thumb-badge attachment-thumb-badge--err" title={att.error || ""}>
                失败
              </span>
            ) : null}
          </span>
          <span className="attachment-chip-filename" title={att.name}>
            {att.name}
          </span>
          <button
            type="button"
            onClick={() => onRemove(index)}
            className="attachment-chip-remove"
            aria-label={`移除 ${att.name}`}
          >
            ×
          </button>
        </span>
      ))}
    </div>
  );
}
