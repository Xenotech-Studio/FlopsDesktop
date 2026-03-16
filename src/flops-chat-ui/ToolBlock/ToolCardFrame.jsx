import React from "react";
import ExpandableResult from "../ExpandableResult.jsx";

/**
 * 通用工具卡片壳：折叠态、标题栏、状态 badge、安全确认、展开行。
 * 具体卡片的 body 通过 children 传入；默认卡片的 result 通过 showResult 控制。
 */
export default function ToolCardFrame({
  block,
  cardKey,
  conversationId,
  setToolCardMode,
  stickyExpandVisibleByKey,
  fileCardScrollRefs,
  onSafetyDecision,
  submittingSafetyReviewId,
  collapsedLabel,
  isStreaming,
  headerMain,
  children,
  showResult = false,
  viewMode,
}) {
  const isFull = viewMode === "full";
  const showStickyExpand = Boolean(stickyExpandVisibleByKey?.[cardKey]);
  const isAwaitingConfirmation =
    block.status === "awaiting_confirmation" && Boolean(block.review_id);
  const isSubmittingThisReview =
    submittingSafetyReviewId && submittingSafetyReviewId === block.review_id;

  const statusLabel =
    block.status === "completed"
      ? "成功"
      : block.status === "pending"
        ? "参数生成中"
        : block.status === "waiting"
          ? "等待执行"
          : block.status === "running"
            ? "执行中"
            : block.status;

  if (viewMode === "collapsed") {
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
          {statusLabel}
        </span>
      </div>
    );
  }

  return (
    <div
      key={cardKey}
      className={`tool-card${isFull ? " tool-card-full" : ""}${
        !isFull && isStreaming ? " tool-card-streaming" : ""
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
        <div className="tool-card-header-main">{headerMain}</div>
        <span className="tool-card-badge">{statusLabel}</span>
      </div>
      {children}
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
      {showResult && block.result ? (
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
