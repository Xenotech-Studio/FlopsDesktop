import React from "react";

export default function LoginForm({
  userId,
  onUserIdChange,
  password,
  onPasswordChange,
  loading,
  onSubmit,
  loginError,
}) {
  const err = typeof loginError === "string" ? loginError.trim() : "";

  return (
    <div className="login-screen">
      <div className="login-panel">
        <header className="section-head login-panel-head">
          <h3 className="section-title">登录 Flops</h3>
        </header>

        {err ? (
          <div id="login-alert-text" className="login-alert login-alert--error" role="alert">
            {err}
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
