import React, { useState } from "react";
import { Copy } from "lucide-react";
import DocumentBlockEditor from "../flowdoc-editor-core/DocumentBlockEditor.jsx";

export default function DocumentBlockWrap({ block }) {
  const [editable, setEditable] = useState(false);
  const [copied, setCopied] = useState(false);
  const [hasEditSinceSave, setHasEditSinceSave] = useState(false);
  const markdownSource = String(block.content || "");

  async function handleCopyMarkdown(e) {
    e.preventDefault();
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(markdownSource);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = markdownSource;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "absolute";
        textarea.style.left = "-9999px";
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand("copy");
        document.body.removeChild(textarea);
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch (_e) {}
  }

  return (
    <div className="document-block-wrap">
      <div className="document-block-label">
        {block.in_progress ? "FlowDoc 文档块（生成中…）" : "FlowDoc 文档块"}
        {block.doc_id ? ` · ${block.doc_id}` : ""}
        <label className="document-block-editable-toggle">
          <input
            type="checkbox"
            checked={editable}
            onChange={(e) => setEditable(e.target.checked)}
            disabled={!!block.in_progress}
          />
          可编辑
        </label>
      </div>
      <div className="document-block-content">
        <DocumentBlockEditor
          content={block.content || ""}
          docId={block.doc_id}
          editable={editable && !block.in_progress}
          onEdit={() => setHasEditSinceSave(true)}
        />
      </div>
      <div className="document-block-status">
        <span>
          {block.in_progress
            ? "文档生成中。。。"
            : block.saved_snapshot_id && hasEditSinceSave
              ? "文档已编辑"
              : "文档已保存"}
        </span>
        <button
          type="button"
          className={`document-block-copy-btn ${copied ? "copied" : ""}`}
          onClick={handleCopyMarkdown}
          title="复制 Markdown 源码"
          aria-label="复制 Markdown 源码"
        >
          <Copy size={14} />
          {copied ? (
            <span className="document-block-copy-feedback">已复制</span>
          ) : null}
        </button>
      </div>
    </div>
  );
}
