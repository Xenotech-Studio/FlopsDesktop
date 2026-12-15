import React, { useState, useEffect, useRef, useCallback } from "react";
import { useEscClaim } from "../../lib/escClaimRegistry.js";
import { backdropDismiss } from "../../utils/backdropDismiss.js";
import './EditProfileModal.css';

/**
 * Desktop 专用编辑资料弹窗 —— 走 window.flopsCore.{uploadAvatar, updateUserProfile}
 * (IPC → python_core)；不依赖 JS SDK。
 *
 * 头像：把 File 读成 base64 走 IPC 给 python_core，core 端做 multipart 上传到远端。
 * 走 IPC 而不是 GUI 直接 multipart：避免 prod electron 下 file:// 起源的 fetch 跨域问题。
 */
async function _fileToBase64(file) {
  const buf = await file.arrayBuffer();
  // 用 Uint8Array → btoa 转 base64（不依赖 FileReader 的 dataURL 切片）
  let bin = '';
  const bytes = new Uint8Array(buf);
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

const AVATAR_MAX_BYTES = 5 * 1024 * 1024;

/**
 * 可复用的「编辑个人信息」弹窗：昵称 + 头像（选图上传 COS + 写回 avatarUrl）
 *
 * @param {Object} props
 * @param {boolean} props.open
 * @param {() => void} props.onClose
 * @param {{ id?: string, nickname?: string, avatarUrl?: string } | null} props.user 被编辑的用户（可与当前登录用户不同，如管理员代编）
 * @param {() => void | Promise<void>} [props.onSaved] 保存成功后调用（例如父组件 checkAuth 刷新 user）
 * @param {string} [props.title] 弹窗标题
 */
export default function EditProfileModal({ open, onClose, user, onSaved, title = '编辑个人信息' }) {
  const [editAvatarUrl, setEditAvatarUrl] = useState('');
  const [editNickname, setEditNickname] = useState('');
  const [originalAvatarUrl, setOriginalAvatarUrl] = useState('');
  const [originalNickname, setOriginalNickname] = useState('');
  const [selectedAvatarFile, setSelectedAvatarFile] = useState(null);
  const [avatarVersion, setAvatarVersion] = useState(0);
  const [isSaving, setIsSaving] = useState(false);
  const [isUploadingAvatar, setIsUploadingAvatar] = useState(false);
  const [formError, setFormError] = useState('');
  const fileInputRef = useRef(null);

  const resetFromUser = useCallback(() => {
    const avatarUrl = user?.avatarUrl || '';
    const nickname = user?.nickname || '';
    setEditAvatarUrl(avatarUrl);
    setEditNickname(nickname);
    setOriginalAvatarUrl(avatarUrl);
    setOriginalNickname(nickname);
    setSelectedAvatarFile(null);
    setFormError('');
  }, [user]);

  useEffect(() => {
    if (open && user) {
      resetFromUser();
    }
  }, [open, user, resetFromUser]);

  const hasChanges = () =>
    selectedAvatarFile !== null ||
    editAvatarUrl !== originalAvatarUrl ||
    editNickname !== originalNickname;

  const handleCancel = useCallback(() => {
    setEditAvatarUrl((prev) => {
      if (prev && prev.startsWith('blob:')) {
        URL.revokeObjectURL(prev);
      }
      return prev;
    });
    setSelectedAvatarFile(null);
    setFormError('');
    onClose?.();
  }, [onClose]);

  useEscClaim(open);
  useEffect(() => {
    if (!open) return;
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      handleCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, handleCancel]);

  const handleAvatarFileChange = (e) => {
    const file = e.target.files?.[0];
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setFormError('请选择图片文件');
      return;
    }
    if (file.size > AVATAR_MAX_BYTES) {
      setFormError('图片大小不能超过 5MB');
      return;
    }
    setFormError('');
    const previewUrl = URL.createObjectURL(file);
    if (editAvatarUrl && editAvatarUrl.startsWith('blob:')) {
      URL.revokeObjectURL(editAvatarUrl);
    }
    setEditAvatarUrl(previewUrl);
    setSelectedAvatarFile(file);
  };

  const handleDownloadAvatar = async (e) => {
    e.stopPropagation();
    if (!originalAvatarUrl) return;
    try {
      const response = await fetch(originalAvatarUrl);
      if (!response.ok) throw new Error('下载头像失败');
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      const parts = originalAvatarUrl.split('/');
      link.download = parts[parts.length - 1] || 'avatar.png';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.URL.revokeObjectURL(url);
    } catch (err) {
      console.error(err);
      setFormError(err?.message || '下载头像失败');
    }
  };

  const handleSave = async () => {
    if (!hasChanges()) return;
    setFormError('');
    setIsSaving(true);
    setIsUploadingAvatar(!!selectedAvatarFile);
    try {
      const updateData = {};

      const core = window.flopsCore;
      if (!core) throw new Error('Core bridge is not available');

      if (selectedAvatarFile) {
        const file_base64 = await _fileToBase64(selectedAvatarFile);
        const uploadResult = await core.uploadAvatar({
          file_base64,
          filename: selectedAvatarFile.name || `${user.id}.png`,
          content_type: selectedAvatarFile.type || 'image/png',
        });
        const fileUrl = uploadResult?.file_url || uploadResult?.url;
        if (!fileUrl) throw new Error(uploadResult?.message || '上传头像失败');
        updateData.avatarUrl = fileUrl;
        if (editAvatarUrl.startsWith('blob:')) {
          URL.revokeObjectURL(editAvatarUrl);
        }
      } else if (editAvatarUrl !== originalAvatarUrl) {
        updateData.avatarUrl = editAvatarUrl || '';
      }

      if (editNickname !== originalNickname) {
        updateData.nickname = editNickname;
      }

      if (Object.keys(updateData).length === 0) {
        handleCancel();
        return;
      }

      const updateResult = await core.updateUserProfile(updateData);
      if (!updateResult?.ok) {
        throw new Error(updateResult?.message || '更新资料失败');
      }

      setAvatarVersion((v) => v + 1);
      setSelectedAvatarFile(null);
      if (onSaved) {
        await onSaved();
      }
      onClose?.();
    } catch (err) {
      console.error('EditProfileModal save:', err);
      setFormError(err?.message || '保存失败');
    } finally {
      setIsSaving(false);
      setIsUploadingAvatar(false);
    }
  };

  if (!open) return null;
  if (!user?.id) return null;

  const displayInitial = (editNickname || user?.nickname || user?.id || 'U').trim().charAt(0).toUpperCase();

  return (
    <div className="user-system-edit-profile-overlay" role="presentation" {...backdropDismiss(handleCancel)}>
      <div
        className="user-system-edit-profile-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="user-system-edit-profile-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="user-system-edit-profile-header">
          <h2 id="user-system-edit-profile-title" className="user-system-edit-profile-title">
            {title}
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
          {user?.id ? (
            <div className="user-system-edit-profile-userid">
              用户 ID：<code>{user.id}</code>
            </div>
          ) : null}

          {formError ? (
            <p className="user-system-edit-profile-error" role="alert">
              {formError}
            </p>
          ) : null}

          <div className="user-system-edit-profile-avatar-wrap">
            {editAvatarUrl ? (
              <img
                key={`edit-avatar-${avatarVersion}`}
                src={
                  editAvatarUrl.startsWith('blob:')
                    ? editAvatarUrl
                    : `${editAvatarUrl}${editAvatarUrl.includes('?') ? '&' : '?'}v=${avatarVersion}`
                }
                alt=""
                className="user-system-edit-profile-avatar-img"
                onError={(e) => {
                  if (!editAvatarUrl.startsWith('blob:')) {
                    e.target.src = editAvatarUrl.split('?')[0];
                  }
                }}
              />
            ) : (
              <div className="user-system-edit-profile-avatar-placeholder">{displayInitial}</div>
            )}
            {isUploadingAvatar ? (
              <div className="user-system-edit-profile-avatar-uploading">
                <div className="user-system-edit-profile-avatar-spinner" />
              </div>
            ) : null}
            <div className="user-system-edit-profile-avatar-overlay">
              {originalAvatarUrl ? (
                <>
                  <div
                    className="user-system-edit-profile-avatar-action"
                    role="button"
                    tabIndex={0}
                    onClick={handleDownloadAvatar}
                    onKeyDown={(e) => e.key === 'Enter' && handleDownloadAvatar(e)}
                  >
                    <svg
                      className="user-system-edit-profile-avatar-action-icon"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                    >
                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                      <polyline points="7 10 12 15 17 10" />
                      <line x1="12" y1="15" x2="12" y2="3" />
                    </svg>
                    <span>下载</span>
                  </div>
                  <div className="user-system-edit-profile-avatar-divider" />
                  <div
                    className="user-system-edit-profile-avatar-action"
                    role="button"
                    tabIndex={0}
                    onClick={() => fileInputRef.current?.click()}
                    onKeyDown={(e) => e.key === 'Enter' && fileInputRef.current?.click()}
                  >
                    <svg
                      className="user-system-edit-profile-avatar-action-icon"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                    >
                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                      <polyline points="17 8 12 3 7 8" />
                      <line x1="12" y1="3" x2="12" y2="15" />
                    </svg>
                    <span>替换</span>
                  </div>
                </>
              ) : (
                <div
                  className="user-system-edit-profile-avatar-action"
                  style={{ flex: 'none', width: '100%' }}
                  role="button"
                  tabIndex={0}
                  onClick={() => fileInputRef.current?.click()}
                  onKeyDown={(e) => e.key === 'Enter' && fileInputRef.current?.click()}
                >
                  <svg
                    className="user-system-edit-profile-avatar-action-icon"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                    <circle cx="8.5" cy="8.5" r="1.5" />
                    <polyline points="21 15 16 10 5 21" />
                  </svg>
                  <span>选择头像</span>
                </div>
              )}
            </div>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            style={{ display: 'none' }}
            onChange={handleAvatarFileChange}
          />

          <div>
            <label className="user-system-edit-profile-label" htmlFor="user-system-edit-profile-nickname">
              昵称
            </label>
            <input
              id="user-system-edit-profile-nickname"
              type="text"
              className="user-system-edit-profile-input"
              placeholder="请输入昵称"
              value={editNickname}
              onChange={(e) => setEditNickname(e.target.value)}
              disabled={isSaving}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && hasChanges() && !isSaving) {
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
            disabled={!hasChanges() || isSaving}
          >
            {isSaving ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  );
}
