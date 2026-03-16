import React from "react";
import {
  parseCursorAgentArgs,
  getToolPackageNavLabel,
  parseFileToolArgs,
  getDefaultToolCardViewMode,
} from "../lib/toolBlockUtils.js";
import ExpandableResult from "./ExpandableResult.jsx";
import MarkdownContent from "./MarkdownContent.jsx";

function CursorAgentBlock({ block, conversationId, onSafetyDecision, submittingSafetyReviewId }) {
  const { prompt, cwd, isResumed } = parseCursorAgentArgs(block);
  const isAwaitingConfirmation =
    block.status === "awaiting_confirmation" && Boolean(block.review_id);
  const isSubmittingThisReview =
    submittingSafetyReviewId && submittingSafetyReviewId === block.review_id;

  if (isAwaitingConfirmation) {
    return (
      <div className="tool-card">
        <div className="tool-card-header">
          <span>Cursor Agent</span>
          <span className="tool-card-badge">
            {block.status === "completed"
              ? "成功"
              : block.status === "pending"
                ? "参数生成中"
                : block.status === "waiting"
                  ? "等待执行"
                  : block.status === "running"
                    ? "执行中"
                    : block.status}
          </span>
        </div>
        <div className="tool-card-body tool-card-safety">
          {block.cwd ? (
            <div className="tool-card-safety-meta">cwd: {block.cwd}</div>
          ) : null}
          {block.review?.reason ? (
            <div className="tool-card-safety-reason">{block.review.reason}</div>
          ) : null}
          {block.review?.advice ? (
            <div
              className={`tool-card-safety-advice${
                block.review?.decision === "need_confirm_after_warning" ? " is-danger" : ""
              }`}
            >
              {block.review.advice}
            </div>
          ) : null}
          <div className="tool-card-safety-actions">
            <button
              type="button"
              className="btn btn-secondary tool-card-safety-btn"
              onClick={() =>
                onSafetyDecision({
                  review_id: block.review_id,
                  conversation_id: block.conversation_id || conversationId,
                  decision: "reject",
                })
              }
              disabled={Boolean(isSubmittingThisReview)}
            >
              拒绝
            </button>
            <button
              type="button"
              className="btn btn-primary tool-card-safety-btn"
              onClick={() =>
                onSafetyDecision({
                  review_id: block.review_id,
                  conversation_id: block.conversation_id || conversationId,
                  decision: "approve",
                })
              }
              disabled={Boolean(isSubmittingThisReview)}
            >
              {isSubmittingThisReview ? "提交中..." : "确认执行"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const replyText =
    block.streaming_content ||
    (block.result && typeof block.result.stdout === "string"
      ? block.result.stdout
      : null) ||
    "";
  const errorMsg =
    block.result && typeof block.result.error === "string" ? block.result.error : null;
  const hasError = Boolean(errorMsg || (block.result && block.result.success === false));
  const isRunning = block.status === "running";

  return (
    <div className="cursor-agent-wrap">
      <div className="cursor-agent-prompt-card">
        <div className="cursor-agent-prompt-head">
          <span className="cursor-agent-prompt-label">提问</span>
          <span
            className="cursor-agent-session-badge"
            title={
              isResumed ? "本次在已有 Cursor 会话中继续" : "本次新开一轮 Cursor 会话"
            }
          >
            {isResumed ? "恢复会话" : "新建会话"}
          </span>
        </div>
        <div className="cursor-agent-prompt-text">{prompt || "(无 prompt)"}</div>
        {cwd ? <div className="cursor-agent-prompt-meta">cwd: {cwd}</div> : null}
      </div>
      <div className="cursor-agent-reply">
        <span className="cursor-agent-reply-label">回答</span>
        {hasError && errorMsg ? (
          <div className="cursor-agent-reply-error">{errorMsg}</div>
        ) : replyText ? (
          <div className="cursor-agent-reply-body">
            <MarkdownContent text={replyText} showCopyButton />
          </div>
        ) : isRunning ? (
          <div className="cursor-agent-reply-loading">Cursor 正在分析并输出…</div>
        ) : (
          <div className="cursor-agent-reply-empty">暂无输出</div>
        )}
      </div>
    </div>
  );
}

export default function ToolBlockRenderer({
  block,
  cardKey,
  conversationId,
  toolCardViewMode,
  setToolCardMode,
  stickyExpandVisibleByKey,
  fileCardScrollRefs,
  onSafetyDecision,
  submittingSafetyReviewId,
}) {
  if (block.tool_name === "local_cursor_agent") {
    return (
      <CursorAgentBlock
        block={block}
        conversationId={conversationId}
        onSafetyDecision={onSafetyDecision}
        submittingSafetyReviewId={submittingSafetyReviewId}
      />
    );
  }
  if (
    block.tool_name === "open_tool_packages" ||
    block.tool_name === "close_tool_packages"
  ) {
    return (
      <div key={cardKey} className="tool-package-nav-line">
        {getToolPackageNavLabel(block.tool_name, block.arguments)}
      </div>
    );
  }

  const defaultViewMode = getDefaultToolCardViewMode(block.tool_name);
  const viewMode = toolCardViewMode[cardKey] ?? defaultViewMode;
  const fileArgs = parseFileToolArgs(block);
  const isFileEditCard = block.tool_name === "local_edit_file";
  const isFileWriteCard = block.tool_name === "local_write_file";
  const isFileCardStreaming =
    (isFileEditCard || isFileWriteCard) &&
    (block.status === "pending" || block.status === "running");
  const isAwaitingConfirmation =
    block.status === "awaiting_confirmation" && Boolean(block.review_id);
  const isSubmittingThisReview =
    submittingSafetyReviewId && submittingSafetyReviewId === block.review_id;

  if (viewMode === "collapsed") {
    const collapsedLabel =
      (isFileEditCard || isFileWriteCard) && fileArgs.pathDisplay
        ? `${block.tool_name} · ${fileArgs.pathDisplay}`
        : block.tool_name;
    return (
      <div
        key={cardKey}
        className="tool-card tool-card-collapsed"
        role="button"
        tabIndex={0}
        onClick={() => setToolCardMode(cardKey, "preview")}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setToolCardMode(cardKey, "preview");
          }
        }}
        aria-label="点击展开"
      >
        <span className="tool-card-collapsed-name">{collapsedLabel}</span>
        <span
          className={`tool-card-badge tool-card-badge-${
            block.status === "completed" ? "ok" : "status"
          }`}
        >
          {block.status === "completed"
            ? "成功"
            : block.status === "pending"
              ? "参数生成中"
              : block.status === "waiting"
                ? "等待执行"
                : block.status === "running"
                  ? "执行中"
                  : block.status}
        </span>
      </div>
    );
  }

  const isFull = viewMode === "full";
  const showStickyExpand = Boolean(stickyExpandVisibleByKey[cardKey]);

  const setScrollRef = (el) => {
    if (!fileCardScrollRefs?.current) return;
    if (!el) {
      if (cardKey.startsWith("stream-tool-")) delete fileCardScrollRefs.current[cardKey];
      return;
    }
    if (cardKey.startsWith("stream-tool-") && isFileCardStreaming)
      fileCardScrollRefs.current[cardKey] = el;
    else if (cardKey.startsWith("stream-tool-")) delete fileCardScrollRefs.current[cardKey];
  };

  return (
    <div
      key={cardKey}
      className={`tool-card${isFull ? " tool-card-full" : ""}${
        !isFull && isFileCardStreaming ? " tool-card-streaming" : ""
      }`}
      onClick={() => {
        if (!isFull) setToolCardMode(cardKey, "collapsed");
      }}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (!isFull && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          setToolCardMode(cardKey, "collapsed");
        }
      }}
      aria-label={isFull ? undefined : "点击收起"}
    >
      <div className="tool-card-header">
        <div className="tool-card-header-main">
          {(isFileEditCard || isFileWriteCard) && fileArgs.pathDisplay ? (
            <>
              <span
                className="tool-card-header-filename"
                title={fileArgs.pathDisplay}
              >
                {fileArgs.pathDisplay}
              </span>
              {isFileEditCard && (fileArgs.oldString || fileArgs.newString) ? (
                <span className="tool-card-header-edit-summary">
                  被替换:{" "}
                  {fileArgs.oldString
                    ? fileArgs.oldString.includes("\n")
                      ? `${fileArgs.oldString.split("\n")[0].slice(0, 40)}…`
                      : fileArgs.oldString.slice(0, 40)
                    : "(空)"}
                  {fileArgs.oldString.length > 40 || fileArgs.oldString.includes("\n")
                    ? "…"
                    : ""}
                </span>
              ) : null}
            </>
          ) : (
            <span>{block.tool_name}</span>
          )}
        </div>
        <span className="tool-card-badge">
          {block.status === "completed"
            ? "成功"
            : block.status === "pending"
              ? "参数生成中"
              : block.status === "waiting"
                ? "等待执行"
                : block.status === "running"
                  ? "执行中"
                  : block.status}
        </span>
      </div>
      {isFileEditCard && (fileArgs.oldString || fileArgs.newString) ? (
        <div
          className="tool-card-body tool-card-diff"
          onClick={(e) => e.stopPropagation()}
          ref={setScrollRef}
        >
          <div className="tool-card-diff-side tool-card-diff-old">
            <div className="tool-card-diff-label">替换前</div>
            <pre className="tool-card-diff-pre">{fileArgs.oldString || "(无)"}</pre>
          </div>
          <div className="tool-card-diff-side tool-card-diff-new">
            <div className="tool-card-diff-label">替换后</div>
            <pre className="tool-card-diff-pre">{fileArgs.newString || "(空)"}</pre>
          </div>
        </div>
      ) : isFileWriteCard && fileArgs.pathDisplay ? (
        <div
          className="tool-card-body tool-card-write-preview"
          onClick={(e) => e.stopPropagation()}
          ref={setScrollRef}
        >
          {fileArgs.content ? (
            <pre className="tool-card-diff-pre">
              {fileArgs.content.length > 2000
                ? `${fileArgs.content.slice(0, 2000)}\n… (共 ${fileArgs.content.length} 字符)`
                : fileArgs.content}
            </pre>
          ) : block.status === "pending" || block.status === "running" ? (
            <span className="tool-card-body-muted">内容生成中…</span>
          ) : (
            <span className="tool-card-body-muted">无内容预览</span>
          )}
        </div>
      ) : (isFileEditCard || isFileWriteCard) &&
        (block.arguments || block.status === "pending" || block.status === "waiting") ? (
        <div className="tool-card-body">
          <span className="tool-card-body-muted">
            {fileArgs.pathDisplay ? "参数解析中…" : "等待参数…"}
          </span>
        </div>
      ) : block.arguments ? (
        <div className="tool-card-body">args: {String(block.arguments)}</div>
      ) : null}
      {isAwaitingConfirmation ? (
        <div
          className="tool-card-body tool-card-safety"
          onClick={(e) => e.stopPropagation()}
        >
          {block.cwd ? (
            <div className="tool-card-safety-meta">cwd: {block.cwd}</div>
          ) : null}
          {block.review?.reason ? (
            <div className="tool-card-safety-reason">{block.review.reason}</div>
          ) : null}
          {block.review?.advice ? (
            <div
              className={`tool-card-safety-advice${
                block.review?.decision === "need_confirm_after_warning" ? " is-danger" : ""
              }`}
            >
              {block.review.advice}
            </div>
          ) : null}
          <div className="tool-card-safety-actions">
            <button
              type="button"
              className="btn btn-secondary tool-card-safety-btn"
              onClick={() =>
                onSafetyDecision({
                  review_id: block.review_id,
                  conversation_id: block.conversation_id || conversationId,
                  decision: "reject",
                })
              }
              disabled={Boolean(isSubmittingThisReview)}
            >
              拒绝
            </button>
            <button
              type="button"
              className="btn btn-primary tool-card-safety-btn"
              onClick={() =>
                onSafetyDecision({
                  review_id: block.review_id,
                  conversation_id: block.conversation_id || conversationId,
                  decision: "approve",
                })
              }
              disabled={Boolean(isSubmittingThisReview)}
            >
              {isSubmittingThisReview ? "提交中..." : "确认执行"}
            </button>
          </div>
        </div>
      ) : null}
      {block.streaming_content ? (
        <div className="tool-card-body tool-card-streaming">
          <pre className="tool-streaming-pre">{block.streaming_content}</pre>
        </div>
      ) : null}
      {block.result && !isFileEditCard && !isFileWriteCard ? (
        <div className="tool-card-body">
          <ExpandableResult
            text={`result: ${JSON.stringify(block.result, null, 2)}`}
            forceExpanded={isFull}
            suppressToggle={!isFull}
          />
        </div>
      ) : null}
      <button
        type="button"
        className="tool-card-expand-row"
        data-card-key={cardKey}
        onClick={(e) => {
          e.stopPropagation();
          setToolCardMode(cardKey, isFull ? "preview" : "full");
        }}
        aria-label={isFull ? "收起" : "完全展开"}
      >
        <svg
          className={`tool-card-expand-chevron${isFull ? " is-up" : ""}`}
          viewBox="0 0 12 12"
          width="14"
          height="14"
          aria-hidden="true"
        >
          <path
            d={
              isFull
                ? "M2.25 7.75L6 4L9.75 7.75"
                : "M2.25 4.25L6 8L9.75 4.25"
            }
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
        </svg>
      </button>
      {showStickyExpand ? (
        <button
          type="button"
          className="tool-card-expand-row tool-card-expand-row-sticky"
          onClick={(e) => {
            e.stopPropagation();
            setToolCardMode(cardKey, isFull ? "preview" : "full");
          }}
          aria-label={isFull ? "收起" : "完全展开"}
        >
          <svg
            className={`tool-card-expand-chevron${isFull ? " is-up" : ""}`}
            viewBox="0 0 12 12"
            width="14"
            height="14"
            aria-hidden="true"
          >
            <path
              d={
                isFull
                  ? "M2.25 7.75L6 4L9.75 7.75"
                  : "M2.25 4.25L6 8L9.75 4.25"
              }
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="none"
            />
          </svg>
        </button>
      ) : null}
    </div>
  );
}
