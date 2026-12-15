import React, { useState, useEffect, useCallback } from "react";
import { useEscClaim } from "../../lib/escClaimRegistry.js";
import { backdropDismiss } from "../../utils/backdropDismiss.js";
import './EditProfileModal.css';

/**
 * Desktop 专用改密弹窗 —— 走 window.flopsCore.changePassword (IPC → python_core)，
 * 不依赖 JS SDK；SRP+envelope 由 python_core/client/srp_client.py 实现。
 */

/**
 * 修改密码弹窗（与 EditProfileModal 共用样式类名）
 *
 * @param {Object} props
 * @param {boolean} props.open
 * @param {() => void} props.onClose
 * @param {string} props.userId 要改密的目标用户 ID（通常为当前登录用户）
 * @param {() => void | Promise<void>} [props.onSuccess]
 */
export default function ChangePasswordModal({ open, onClose, userId, onSuccess }) {
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [formError, setFormError] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  const reset = useCallback(() => {
    setOldPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setFormError('');
  }, []);

  useEffect(() => {
    if (open) {
      reset();
    }
  }, [open, reset]);

  const handleCancel = useCallback(() => {
    if (!isSaving) {
      reset();
      onClose();
    }
  }, [isSaving, reset, onClose]);

  useEscClaim(open);
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      handleCancel();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, handleCancel]);

  const handleSave = () => {
    setFormError('');
    if (!userId) {
      setFormError('无法确定用户');
      return;
    }
    if (!oldPassword) {
      setFormError('请输入当前密码');
      return;
    }
    if (!newPassword) {
      setFormError('请输入新密码');
      return;
    }
    if (newPassword !== confirmPassword) {
      setFormError('两次输入的新密码不一致');
      return;
    }
    if (newPassword === oldPassword) {
      setFormError('新密码不能与当前密码相同');
      return;
    }

    setIsSaving(true);
    (async () => {
      try {
        const core = window.flopsCore;
        if (!core || typeof core.changePassword !== 'function') {
          throw new Error('Core bridge is not available');
        }
        // K_user 重封：本机现有的 K_user 上传，让 python_core 用 KDK_new 重封；
        // 成功后 python_core 返回 k_user_base64（同一把明文，新包装），更新 localStorage
        let currentKUser = null;
        try { currentKUser = window.localStorage?.getItem('flowuser_kUser') || null; } catch {}
        const result = await core.changePassword({
          old_password: oldPassword,
          new_password: newPassword,
          current_k_user_base64: currentKUser,
        });
        if (result?.k_user_base64) {
          try { window.localStorage?.setItem('flowuser_kUser', result.k_user_base64); } catch {}
        }
        setIsSaving(false);
        reset();
        onClose();
        if (onSuccess) await onSuccess();
      } catch (err) {
        setIsSaving(false);
        setFormError(err?.message || String(err) || '修改密码失败');
      }
    })();
  };

  if (!open) return null;
  if (!userId) return null;

  return (
    <div className="user-system-edit-profile-overlay" role="presentation" {...backdropDismiss(handleCancel)}>
      <div
        className="user-system-edit-profile-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="user-system-change-password-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="user-system-edit-profile-header">
          <h2 id="user-system-change-password-title" className="user-system-edit-profile-title">
            更改密码
          </h2>
          <button
            type="button"
            className="user-system-edit-profile-close"
            onClick={handleCancel}
            aria-label="关闭"
          >
            ×
          </button>
        </div>

        <div className="user-system-edit-profile-body">
          <div className="user-system-edit-profile-userid">
            用户 ID：<code>{userId}</code>
          </div>

          {formError ? (
            <p className="user-system-edit-profile-error" role="alert">
              {formError}
            </p>
          ) : null}

          <div>
            <label className="user-system-edit-profile-label" htmlFor="user-system-cp-old">
              当前密码
            </label>
            <input
              id="user-system-cp-old"
              type="password"
              className="user-system-edit-profile-input"
              autoComplete="current-password"
              value={oldPassword}
              onChange={(e) => setOldPassword(e.target.value)}
              disabled={isSaving}
            />
          </div>
          <div>
            <label className="user-system-edit-profile-label" htmlFor="user-system-cp-new">
              新密码
            </label>
            <input
              id="user-system-cp-new"
              type="password"
              className="user-system-edit-profile-input"
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              disabled={isSaving}
            />
          </div>
          <div>
            <label className="user-system-edit-profile-label" htmlFor="user-system-cp-confirm">
              确认新密码
            </label>
            <input
              id="user-system-cp-confirm"
              type="password"
              className="user-system-edit-profile-input"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              disabled={isSaving}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isSaving) {
                  handleSave();
                }
              }}
            />
          </div>
        </div>

        <div className="user-system-edit-profile-footer">
          <button
            type="button"
            className="user-system-edit-profile-btn user-system-edit-profile-btn-cancel"
            onClick={handleCancel}
            disabled={isSaving}
          >
            取消
          </button>
          <button
            type="button"
            className="user-system-edit-profile-btn user-system-edit-profile-btn-save"
            onClick={handleSave}
            disabled={isSaving}
          >
            {isSaving ? '提交中…' : '确认修改'}
          </button>
        </div>
      </div>
    </div>
  );
}
