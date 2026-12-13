import React, { useEffect, useRef, useState } from "react";
import { copyDiagnosticText, formatLoginDiagnosticText } from "../utils/loginDiagnostic.js";

export default function LoginForm({
  userId,
  onUserIdChange,
  password,
  onPasswordChange,
  loading,
  onSubmit,
  loginError,
  loginDiagnostic = null,
}) {
  const err = typeof loginError === "string" ? loginError.trim() : "";
  const [copyState, setCopyState] = useState("idle");
  const [fallbackText, setFallbackText] = useState("");
  const resetTimerRef = useRef(null);

  useEffect(() => {
    setCopyState("idle");
    setFallbackText("");
    if (resetTimerRef.current) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
  }, [err, loginDiagnostic]);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current) {
        clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
    };
  }, []);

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
      </div>
    </div>
  );
}
