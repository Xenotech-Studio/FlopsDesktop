import { useEffect, useRef } from 'react';
import { useEscClaim } from '../lib/escClaimRegistry.js';
import { backdropDismiss } from '../utils/backdropDismiss.js';
import './DeleteConversationModal.css';

/** 删除对话的二次确认弹窗（与 RenameConversationModal 同风格）。 */
export default function DeleteConversationModal({ open, title, onCancel, onConfirm }) {
  const cancelRef = useRef(null);

  useEscClaim(open);

  useEffect(() => {
    if (open && cancelRef.current) cancelRef.current.focus();
  }, [open]);

  if (!open) return null;

  const handleKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  };

  return (
    <div className="delete-conv-backdrop" {...backdropDismiss(onCancel)} onKeyDown={handleKeyDown}>
      <div
        className="delete-conv-card"
        role="dialog"
        aria-modal="true"
        aria-label="删除对话"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="delete-conv-title">删除对话</h2>
        <p className="delete-conv-body">
          确定删除 <span className="delete-conv-name">{title || '此对话'}</span>？此操作不可撤销。
        </p>
        <div className="delete-conv-actions">
          <button ref={cancelRef} className="delete-conv-btn delete-conv-btn--cancel" onClick={onCancel}>
            取消
          </button>
          <button className="delete-conv-btn delete-conv-btn--danger" onClick={onConfirm}>
            删除
          </button>
        </div>
      </div>
    </div>
  );
}
