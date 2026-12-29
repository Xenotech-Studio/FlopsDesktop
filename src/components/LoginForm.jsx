import React, { useEffect, useRef, useState } from "react";
import {
  copyDiagnosticText,
  formatLoginDiagnosticId,
  formatLoginDiagnosticText,
  isWindowsTlsSelfSignedInChainError,
  WINDOWS_TLS_CODE19_REMEDIATION_COMMAND,
} from "../utils/loginDiagnostic.js";

export default function LoginForm({
  userId,
  onUserIdChange,
  password,
  onPasswordChange,
  loading,
  onSubmit,
  loginError,
  loginDiagnostic = null,
  onOpenLocalBrowser = null,
}) {
  const [quickBrowseInput, setQuickBrowseInput] = useState("");
  const err = typeof loginError === "string" ? loginError.trim() : "";
  const diagnosticId = formatLoginDiagnosticId(loginDiagnostic);
  const showWinTls19Remediation = isWindowsTlsSelfSignedInChainError(loginDiagnostic);

  const [copyState, setCopyState] = useState("idle");
  const [fallbackText, setFallbackText] = useState("");
  const resetTimerRef = useRef(null);

  const [remediationOpen, setRemediationOpen] = useState(false);
  const [cmdCopyState, setCmdCopyState] = useState("idle");
  const cmdResetTimerRef = useRef(null);

  useEffect(() => {
    setCopyState("idle");
    setFallbackText("");
    setRemediationOpen(false);
    setCmdCopyState("idle");
    if (resetTimerRef.current) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    if (cmdResetTimerRef.current) {
      clearTimeout(cmdResetTimerRef.current);
      cmdResetTimerRef.current = null;
    }
  }, [err, loginDiagnostic]);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current) {
        clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
      if (cmdResetTimerRef.current) {
        clearTimeout(cmdResetTimerRef.current);
        cmdResetTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!remediationOpen) return undefined;
    function handleKeyDown(event) {
      if (event.key === "Escape") {
        setRemediationOpen(false);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [remediationOpen]);

  async function handleCopyDiagnostic() {
    const text = formatLoginDiagnosticText(loginDiagnostic);
    const result = await copyDiagnosticText(text);
    if (resetTimerRef.current) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    if (result.ok) {
      setFallbackText("");
      setCopyState("copied");
      resetTimerRef.current = setTimeout(() => {
        setCopyState("idle");
        resetTimerRef.current = null;
      }, 3000);
    } else {
      setFallbackText(text);
      setCopyState("failed");
    }
  }

  async function handleCopyRemediationCommand() {
    const result = await copyDiagnosticText(WINDOWS_TLS_CODE19_REMEDIATION_COMMAND);
    if (cmdResetTimerRef.current) {
      clearTimeout(cmdResetTimerRef.current);
      cmdResetTimerRef.current = null;
    }
    if (result.ok) {
      setCmdCopyState("copied");
      cmdResetTimerRef.current = setTimeout(() => {
        setCmdCopyState("idle");
        cmdResetTimerRef.current = null;
      }, 3000);
    } else {
      setCmdCopyState("failed");
    }
  }

  return (
    <div className="login-screen">
      <div className="login-panel">
        <header className="section-head login-panel-head">
          <h3 className="section-title">登录 Flops</h3>
        </header>

        {err ? (
          <div className="login-alert login-alert--error" role="alert">
            <div id="login-alert-text" className="login-alert-message">
              {err}
            </div>
            <div className="login-diag-id">
              <span className="login-diag-id-label">诊断 ID：</span>
              <code className="login-diag-id-value">{diagnosticId || "不可用"}</code>
            </div>
            <div className="login-alert-actions">
              <button
                type="button"
                className="login-diag-link"
                onClick={() => void handleCopyDiagnostic()}
              >
                {copyState === "copied"
                  ? "已复制诊断信息"
                  : copyState === "failed"
                    ? "重新复制诊断信息"
                    : "复制诊断信息给开发者"}
              </button>
              {showWinTls19Remediation ? (
                <button
                  type="button"
                  className="login-diag-link login-remediation-link"
                  onClick={() => {
                    setCmdCopyState("idle");
                    setRemediationOpen(true);
                  }}
                >
                  尝试解决方法
                </button>
              ) : null}
              {copyState === "copied" ? (
                <span className="login-diag-feedback" role="status">
                  不含账号、密码或凭据
                </span>
              ) : null}
            </div>
            {copyState === "failed" ? (
              <div className="login-diag-fallback">
                <p className="login-diag-fallback-hint" role="status">
                  剪贴板不可用，请手动全选复制以下诊断信息：
                </p>
                <textarea
                  className="login-diag-fallback-text"
                  readOnly
                  rows={6}
                  value={fallbackText}
                  onFocus={(e) => e.target.select()}
                  aria-label="登录诊断信息"
                />
              </div>
            ) : null}
          </div>
        ) : null}

        <form onSubmit={onSubmit} className="form-grid login-form-grid">
          <input
            className="field"
            placeholder="用户 ID"
            value={userId}
            onChange={(e) => onUserIdChange(e.target.value)}
            disabled={loading}
            autoComplete="username"
            aria-invalid={Boolean(err)}
            aria-describedby={err ? "login-alert-text" : undefined}
          />
          <input
            className="field"
            placeholder="密码"
            type="password"
            value={password}
            onChange={(e) => onPasswordChange(e.target.value)}
            disabled={loading}
            autoComplete="current-password"
            aria-invalid={Boolean(err)}
            aria-describedby={err ? "login-alert-text" : undefined}
          />
          <div className="actions-row login-actions-row">
            <button
              type="submit"
              disabled={loading || !userId.trim() || !password}
              className="btn btn-primary login-submit-primary"
            >
              {loading ? "登录中…" : "登录"}
            </button>
          </div>
        </form>

        {typeof onOpenLocalBrowser === "function" ? (
          <div className="login-browser-entry">
            <p className="login-browser-entry__label">或直接使用内建浏览器（本机独立浏览，无需登录账号）</p>
            <form
              className="login-browser-entry__form"
              onSubmit={(e) => {
                e.preventDefault();
                const q = quickBrowseInput.trim();
                onOpenLocalBrowser(q || "flops://newtab");
                setQuickBrowseInput("");
              }}
            >
              <input
                className="field login-browser-entry__input"
                placeholder="输入网址或搜索内容"
                aria-label="输入网址或搜索内容"
                value={quickBrowseInput}
                onChange={(e) => setQuickBrowseInput(e.target.value)}
                spellCheck={false}
              />
              <button type="submit" className="btn btn-secondary">
                打开
              </button>
            </form>
          </div>
        ) : null}
      </div>

      {err && remediationOpen && showWinTls19Remediation ? (
        <div
          className="allowlist-modal-backdrop login-remediation-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setRemediationOpen(false);
          }}
        >
          <div
            className="allowlist-modal login-remediation-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="login-remediation-title"
          >
            <div className="login-remediation-head">
              <h4 id="login-remediation-title" className="allowlist-modal-title login-remediation-title">
                尝试解决 Windows 证书链校验失败
              </h4>
              <button
                type="button"
                className="login-remediation-close-icon"
                aria-label="关闭"
                onClick={() => setRemediationOpen(false)}
              >
                ×
              </button>
            </div>

            <div className="login-remediation-body">
              <p className="login-remediation-note">
                以下方法仅为<strong>尝试性排查操作，不能保证成功</strong>。在部分 Windows
                环境中，检查目标站点证书可能触发 Windows 自动更新系统根证书库。
              </p>
              <p className="login-remediation-note">
                <strong>不会自动运行</strong>：客户端不会替你执行任何系统命令。该命令仅检查{" "}
                <code>flops.xenotech.studio</code> 的 TLS 证书信息，
                <strong>不要求输入密码，也不会关闭客户端的 TLS 安全校验</strong>。
              </p>

              <pre className="login-remediation-cmd">
                <code>{WINDOWS_TLS_CODE19_REMEDIATION_COMMAND}</code>
              </pre>

              <div className="login-remediation-copy-row">
                <button
                  type="button"
                  className="btn btn-primary login-remediation-copy-btn"
                  onClick={() => void handleCopyRemediationCommand()}
                >
                  {cmdCopyState === "copied"
                    ? "已复制 PowerShell 命令"
                    : cmdCopyState === "failed"
                      ? "重新复制 PowerShell 命令"
                      : "复制 PowerShell 命令"}
                </button>
                {cmdCopyState === "copied" ? (
                  <span className="login-remediation-copy-feedback" role="status">
                    已复制，请手动粘贴到 PowerShell 运行
                  </span>
                ) : null}
              </div>

              {cmdCopyState === "failed" ? (
                <div className="login-remediation-fallback">
                  <p className="login-diag-fallback-hint" role="status">
                    剪贴板不可用，请手动全选复制以下 PowerShell 命令：
                  </p>
                  <textarea
                    className="login-remediation-fallback-text"
                    readOnly
                    rows={4}
                    value={WINDOWS_TLS_CODE19_REMEDIATION_COMMAND}
                    onFocus={(e) => e.target.select()}
                    aria-label="PowerShell 命令"
                  />
                </div>
              ) : null}

              <ol className="login-remediation-steps">
                <li>点击上方「复制 PowerShell 命令」。</li>
                <li>打开 Windows PowerShell，粘贴命令并按回车执行。</li>
                <li>执行完成后回到 Flops Desktop，重新尝试登录。</li>
              </ol>
            </div>

            <div className="login-remediation-footer">
              <button
                type="button"
                className="btn btn-secondary login-remediation-close-btn"
                onClick={() => setRemediationOpen(false)}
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
