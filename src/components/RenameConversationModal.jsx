import React, { useEffect, useRef, useState } from "react";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";
import "./RenameConversationModal.css";

/**
 * 重命名对话 modal。Electron 不支持 window.prompt()，用应用内 modal 取代。
 *
 * 受控组件：宿主决定 open / 传入当前标题 / 接回调，自身只管本地输入态。
 *
 * Props:
 *   open          boolean — 是否显示
 *   initialValue  string  — 打开时预填的当前标题
 *   onCancel      () => void — 取消 / 点空白 / Esc
 *   onConfirm     (title: string) => void — 确认（已 trim、非空、且与原值不同才会触发）
 */
export default function RenameConversationModal({ open, initialValue, onCancel, onConfirm }) {
  const [value, setValue] = useState(initialValue || "");
  const inputRef = useRef(null);
  // IME 合成守卫：合成进行中为 true；合成结束时间戳用于吞掉「确认合成的那次 Enter」
  const composingRef = useRef(false);
  const compositionEndedAtRef = useRef(0);

  useEscClaim(open);

  // 每次打开同步预填值，并聚焦全选，方便直接覆盖输入
  useEffect(() => {
    if (!open) return;
    setValue(initialValue || "");
    const t = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 0);
    return () => window.clearTimeout(t);
  }, [open, initialValue]);

  if (!open) return null;

  const trimmed = value.trim();
  const cur = String(initialValue || "").trim();
  const canSubmit = !!trimmed && trimmed !== cur;
  const submit = () => {
    if (canSubmit) onConfirm?.(trimmed);
  };

  return (
    <div
      className="rename-modal-backdrop"
      role="presentation"
      {...backdropDismiss(() => onCancel?.())}
    >
      <div
        className="rename-modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rename-modal-title"
      >
        <h3 id="rename-modal-title" className="rename-modal-title">
          重命名对话
        </h3>
        <input
          ref={inputRef}
          type="text"
          className="rename-modal-input"
          value={value}
          maxLength={200}
          placeholder="输入新的对话名称"
          onChange={(e) => setValue(e.target.value)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            // 记录合成结束时刻。紧随其后（同一次按键）到达的 Enter keydown 视为
            // 「确认合成」而非「提交表单」，需吞掉。用时间戳而非布尔位，可自动过期，
            // 避免合成被点击/空格等非 Enter 方式结束后误吞掉之后一次正常 Enter。
            const now =
              (typeof performance !== "undefined" && performance.now()) ||
              Date.now();
            compositionEndedAtRef.current = now;
          }}
          onKeyDown={(e) => {
            const native = e.nativeEvent || e;
            // 合成进行中：isComposing 为 true，或 keyCode 229（IME 占位键）
            if (
              composingRef.current ||
              e.isComposing ||
              native.isComposing ||
              native.keyCode === 229
            ) {
              return;
            }
            if (e.key === "Enter") {
              const now =
                (typeof performance !== "undefined" && performance.now()) ||
                Date.now();
              // 合成刚结束（同一次 Enter 既确认了 IME 又冒到这里），吞掉这次提交
              if (now - compositionEndedAtRef.current < 50) {
                compositionEndedAtRef.current = 0;
                e.preventDefault();
                return;
              }
              e.preventDefault();
              submit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              onCancel?.();
            }
          }}
        />
        <div className="rename-modal-actions">
          <button
            type="button"
            className="rename-modal-btn rename-modal-btn--cancel"
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="rename-modal-btn rename-modal-btn--proceed"
            onClick={submit}
            disabled={!canSubmit}
          >
            确定
          </button>
        </div>
      </div>
    </div>
  );
}
