import React from "react";
import { parseCursorAgentArgs } from "../utils.js";
import MarkdownContent from "../../MarkdownContent.jsx";

export default function CursorAgentCard({
  block,
  conversationId,
  onSafetyDecision,
  submittingSafetyReviewId,
}) {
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
