import React, { useState, useEffect, useCallback, useRef } from "react";
import { useEscClaim } from "../../lib/escClaimRegistry.js";
import { backdropDismiss } from "../../utils/backdropDismiss.js";
import './EditProfileModal.css';
import './AccountSecurityModal.css';

/**
 * Desktop 专用账号安全弹窗 —— 走 window.flopsCore.{listSessions, revokeSession}
 * (IPC → python_core)；不依赖 JS SDK。
 */

function formatTtl(sec) {
  if (sec == null || sec <= 0) return '剩余时间未知';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `约 ${d} 天 ${h} 小时`;
  if (h > 0) return `约 ${h} 小时 ${m} 分钟`;
  if (m > 0) return `约 ${m} 分钟`;
  return '不足 1 分钟';
}

function tokenFingerprint(token) {
  const t = String(token || '');
  if (!t) return '—';
  if (t.length <= 8) return '········';
  return `···${t.slice(-8)}`;
}

// 与 FlowUserSystemSDK 的 storage key 保持一致；Phase 1 起由登录 / 注册流程写入。
function hasLocalKUser() {
  try {
    const v = window.localStorage?.getItem('flowuser_kUser');
    return typeof v === 'string' && v.length > 0;
  } catch {
    return false;
  }
}

/**
 * 账号安全：查看全部登录会话；点击行查看详情；「⋯」菜单退出该会话。
 *
 * @param {boolean} props.open
 * @param {() => void} props.onClose
 * @param {string} [props.userId] 展示用
 * @param {() => void | Promise<void>} [props.onRevokedCurrentSession] 本机会话被登出时（需跳转登录等）
 */
export default function AccountSecurityModal({ open, onClose, userId, onRevokedCurrentSession }) {
  const [sessions, setSessions] = useState([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [busyToken, setBusyToken] = useState(null);
  const [menuOpenToken, setMenuOpenToken] = useState(null);
  const [detailSession, setDetailSession] = useState(null);
  const menuContainerRef = useRef(null);

  const loadSessions = useCallback(() => {
    if (!open) return;
    setLoading(true);
    setErr('');
    (async () => {
      try {
        const core = window.flopsCore;
        if (!core || typeof core.listSessions !== 'function') throw new Error('Core bridge is not available');
        const data = await core.listSessions();
        setLoading(false);
        setSessions(Array.isArray(data?.sessions) ? data.sessions : []);
      } catch (e) {
        setLoading(false);
        setErr(e?.message || String(e));
      }
    })();
  }, [open]);

  useEffect(() => {
    if (open) loadSessions();
    else {
      setMenuOpenToken(null);
      setDetailSession(null);
    }
  }, [open, loadSessions]);

  useEscClaim(open);
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      if (detailSession) {
        setDetailSession(null);
      } else if (menuOpenToken) {
        setMenuOpenToken(null);
      } else if (!busyToken) {
        onClose?.();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, detailSession, menuOpenToken, busyToken, onClose]);

  useEffect(() => {
    if (!menuOpenToken) return;
    const onDocMouseDown = (e) => {
      if (menuContainerRef.current && !menuContainerRef.current.contains(e.target)) {
        setMenuOpenToken(null);
      }
    };
    document.addEventListener('mousedown', onDocMouseDown);
    return () => document.removeEventListener('mousedown', onDocMouseDown);
  }, [menuOpenToken]);

  const handleCancel = () => {
    if (!busyToken) onClose();
  };

  const revokeOne = (targetAccessToken, isCurrent) => {
    setBusyToken(targetAccessToken);
    setErr('');
    setMenuOpenToken(null);
    (async () => {
      try {
        const core = window.flopsCore;
        if (!core || typeof core.revokeSession !== 'function') throw new Error('Core bridge is not available');
        await core.revokeSession({ target_access_token: targetAccessToken });
        setBusyToken(null);
        setDetailSession((d) => (d?.access_token === targetAccessToken ? null : d));
        if (isCurrent) {
          if (onRevokedCurrentSession) await onRevokedCurrentSession();
          onClose();
        } else {
          loadSessions();
        }
      } catch (e) {
        setBusyToken(null);
        setErr(e?.message || String(e));
      }
    })();
  };

  const onMenuLogout = (s) => {
    const msg = s.is_current ? '确定在本设备退出登录？' : '确定退出该设备的登录？';
    if (!window.confirm(msg)) {
      setMenuOpenToken(null);
      return;
    }
    revokeOne(s.access_token, s.is_current);
  };

  if (!open) return null;

  return (
    <div className="user-system-edit-profile-overlay" role="presentation" {...backdropDismiss(handleCancel)}>
      <div
        className="user-system-edit-profile-dialog user-system-security-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="user-system-security-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="user-system-edit-profile-header">
          <h2 id="user-system-security-title" className="user-system-edit-profile-title">
            账号安全
          </h2>
          <button
            type="button"
            className="user-system-edit-profile-close"
            onClick={handleCancel}
            disabled={Boolean(busyToken)}
            aria-label="关闭"
          >
            ×
          </button>
        </div>

        <div className="user-system-edit-profile-body user-system-security-body">
          {userId ? (
            <div className="user-system-edit-profile-userid">
              用户 ID：<code>{userId}</code>
              {hasLocalKUser() ? (
                <span
                  className="user-system-security-srp-lock"
                  title="安全设备：本机持有加密主密钥（K_user），具备加密通讯能力，可创建端到端加密对话。"
                  aria-label="安全设备 — 具备加密通讯能力"
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                  </svg>
                </span>
              ) : null}
            </div>
          ) : null}

          <div className="user-system-security-top">
            <p className="user-system-security-hint">
              以下为当前账号在服务器上的登录会话。点击一行可查看详情；点「⋯」可退出该设备。
            </p>
            <button
              type="button"
              className="user-system-security-refresh"
              onClick={loadSessions}
              disabled={loading || Boolean(busyToken)}
            >
              {loading ? '加载中…' : '刷新'}
            </button>
          </div>

          {err ? (
            <p className="user-system-edit-profile-error" role="alert">
              {err}
            </p>
          ) : null}

          {loading && sessions.length === 0 ? (
            <div className="user-system-security-empty">加载中…</div>
          ) : sessions.length === 0 ? (
            <div className="user-system-security-empty">暂无会话记录</div>
          ) : (
            <ul className="user-system-security-list" aria-label="登录会话列表" ref={menuContainerRef}>
              {sessions.map((s) => (
                <li key={s.access_token} className="user-system-security-row">
                  <button
                    type="button"
                    className="user-system-security-row-main user-system-security-row-hit"
                    disabled={Boolean(busyToken)}
                    onClick={() => {
                      setMenuOpenToken(null);
                      setDetailSession(s);
                    }}
                  >
                    <div className="user-system-security-device" title={s.device_name}>
                      {s.device_name || '未知设备'}
                    </div>
                    <div className="user-system-security-meta">
                      {s.is_current ? (
                        <span className="user-system-security-badge">本设备</span>
                      ) : null}
                      <span className="user-system-security-ttl">{formatTtl(s.expires_in_seconds)}</span>
                    </div>
                  </button>
                  <div className="user-system-security-menu-anchor">
                    <button
                      type="button"
                      className="user-system-security-more"
                      aria-label="会话操作"
                      aria-haspopup="menu"
                      aria-expanded={menuOpenToken === s.access_token}
                      disabled={Boolean(busyToken)}
                      onClick={(e) => {
                        e.stopPropagation();
                        setMenuOpenToken((prev) => (prev === s.access_token ? null : s.access_token));
                      }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                        <circle cx="12" cy="5" r="1.75" />
                        <circle cx="12" cy="12" r="1.75" />
                        <circle cx="12" cy="19" r="1.75" />
                      </svg>
                    </button>
                    {menuOpenToken === s.access_token ? (
                      <div className="user-system-security-menu" role="menu">
                        <button
                          type="button"
                          role="menuitem"
                          className="user-system-security-menu-item"
                          disabled={busyToken === s.access_token}
                          onClick={() => onMenuLogout(s)}
                        >
                          {busyToken === s.access_token ? '处理中…' : '退出登录'}
                        </button>
                      </div>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="user-system-edit-profile-footer">
          <button
            type="button"
            className="user-system-edit-profile-btn user-system-edit-profile-btn-cancel"
            onClick={handleCancel}
            disabled={Boolean(busyToken)}
          >
            关闭
          </button>
        </div>
      </div>

      {detailSession ? (
        <div
          className="user-system-security-detail-overlay"
          role="presentation"
          {...backdropDismiss((e) => {
            e.stopPropagation();
            setDetailSession(null);
          })}
        >
          <div
            className="user-system-security-detail-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="user-system-security-detail-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="user-system-security-detail-header">
              <h3 id="user-system-security-detail-title" className="user-system-security-detail-title">
                会话详情
              </h3>
              <button
                type="button"
                className="user-system-security-detail-close"
                onClick={() => setDetailSession(null)}
                aria-label="关闭详情"
              >
                ×
              </button>
            </div>
            <div className="user-system-security-detail-body">
              <div className="user-system-security-detail-row">
                <div className="user-system-security-detail-label">设备标识</div>
                <div className="user-system-security-detail-value user-system-security-detail-value--wrap">
                  {detailSession.device_name || '未知设备'}
                </div>
              </div>
              <div className="user-system-security-detail-row">
                <div className="user-system-security-detail-label">会话状态</div>
                <div className="user-system-security-detail-value">
                  {detailSession.is_current ? '本设备（当前浏览器/客户端）' : '其他设备'}
                </div>
              </div>
              <div className="user-system-security-detail-row">
                <div className="user-system-security-detail-label">剩余有效期</div>
                <div className="user-system-security-detail-value">{formatTtl(detailSession.expires_in_seconds)}</div>
              </div>
              <div className="user-system-security-detail-row">
                <div className="user-system-security-detail-label">访问令牌指纹</div>
                <div className="user-system-security-detail-value">
                  <code className="user-system-security-detail-code">{tokenFingerprint(detailSession.access_token)}</code>
                </div>
              </div>
              <p className="user-system-security-detail-footnote">
                完整令牌仅用于服务端鉴权；此处仅显示尾部若干字符以便区分会话。如需下线该会话，请返回列表使用「⋯」→「退出登录」。
              </p>
            </div>
            <div className="user-system-security-detail-footer">
              <button
                type="button"
                className="user-system-edit-profile-btn user-system-edit-profile-btn-cancel"
                onClick={() => setDetailSession(null)}
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
