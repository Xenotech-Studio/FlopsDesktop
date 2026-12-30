import React, { useEffect, useState } from "react";
import { lsGet, lsSet, LS_KEYS } from "../lib/localSettings.js";

/**
 * 加密体系升级提示：本机有 session 但没 K_user → 所有加密对话的 title / 消息
 * 都会回退到 server 的 "[encrypted ...]" sentinel，没法本地解。
 *
 * 触发条件：
 *  - session 已恢复（!= null）且 localStorage["flowuser_kUser"] 缺失
 *  - 这种情况只发生在「K_user 体系上线之前登录、之后升级」的老用户
 *
 * 处理：弹一个非强制 Modal，主按钮 = 退出登录（按完去登录页，SRP 登录会自动
 * 落一份 K_user）。次按钮 = 24 小时后再提醒（防止打扰）。
 *
 * 跟 FlopsMobile 的 EncryptionReloginOverlay 平行设计。
 */

const DEFER_WINDOW_MS = 24 * 60 * 60 * 1000;
const K_USER_STORAGE_KEY = "flowuser_kUser";

function readDeferUntil() {
  try {
    const raw = lsGet(LS_KEYS.encryptionReloginDeferUntil, 0);
    const n = raw ? Number(raw) : 0;
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function hasKUser() {
  try {
    return Boolean(window.localStorage?.getItem(K_USER_STORAGE_KEY));
  } catch {
    return false;
  }
}

export default function EncryptionReloginOverlay({ session, onLogout, onVisibleChange }) {
  const [needsRelogin, setNeedsRelogin] = useState(false);
  const [deferUntil, setDeferUntil] = useState(() => readDeferUntil());

  // session 变了就重新探测一次。logout 后 session 变 null 会直接卸 overlay。
  useEffect(() => {
    if (!session) {
      setNeedsRelogin(false);
      return;
    }
    setNeedsRelogin(!hasKUser());
  }, [session]);

  const isVisible = Boolean(session && needsRelogin && !(deferUntil && Date.now() < deferUntil));

  useEffect(() => {
    if (typeof onVisibleChange !== "function") return undefined;
    onVisibleChange(isVisible);
    return () => onVisibleChange(false);
  }, [isVisible, onVisibleChange]);

  if (!isVisible) return null;

  const handleDefer24h = () => {
    const until = Date.now() + DEFER_WINDOW_MS;
    try {
      lsSet(LS_KEYS.encryptionReloginDeferUntil, until);
    } catch {
      /* noop */
    }
    setDeferUntil(until);
    setNeedsRelogin(false);
  };

  const handleLogout = async () => {
    setNeedsRelogin(false);
    try {
      if (typeof onLogout === "function") await onLogout();
    } catch {
      /* logout 失败不阻断 UI */
    }
  };

  return (
    <div
      className="encryption-relogin-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="encryption-relogin-title"
    >
      <div className="encryption-relogin-card">
        <h2 id="encryption-relogin-title" className="encryption-relogin-title">
          需要重新登录以启用加密
        </h2>
        <p className="encryption-relogin-message">
          你这台设备的会话是加密体系上线之前留下的，本地缺一份加密主密钥（K_user），
          导致对话标题 / 消息内容显示为「[encrypted …]」占位。
        </p>
        <p className="encryption-relogin-message">
          退出登录再用账号 / 密码登录一次即可，之后内容会自动本地解密。
        </p>
        <div className="encryption-relogin-actions">
          <button
            type="button"
            className="encryption-relogin-btn encryption-relogin-btn-ghost"
            onClick={handleDefer24h}
          >
            24 小时后再提醒
          </button>
          <button
            type="button"
            className="encryption-relogin-btn encryption-relogin-btn-primary"
            onClick={handleLogout}
          >
            退出登录
          </button>
        </div>
      </div>
    </div>
  );
}
