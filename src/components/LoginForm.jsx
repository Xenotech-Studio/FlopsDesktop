import React from "react";

export default function LoginForm({
  serverBaseUrl,
  onServerBaseUrlChange,
  userId,
  onUserIdChange,
  password,
  onPasswordChange,
  loading,
  onSubmit,
}) {
  return (
    <div className="card">
      <div className="section-head">
        <h3 className="section-title">登录</h3>
        <code className="code-chip">{serverBaseUrl}</code>
      </div>
      <form onSubmit={onSubmit} className="form-grid">
        <input
          className="field"
          placeholder="Server URL"
          value={serverBaseUrl}
          onChange={(e) => onServerBaseUrlChange(e.target.value)}
          disabled={loading}
        />
        <input
          className="field"
          placeholder="User ID"
          value={userId}
          onChange={(e) => onUserIdChange(e.target.value)}
          disabled={loading}
        />
        <input
          className="field"
          placeholder="Password"
          type="password"
          value={password}
          onChange={(e) => onPasswordChange(e.target.value)}
          disabled={loading}
        />
        <div className="actions-row">
          <button
            type="submit"
            disabled={loading || !userId || !password}
            className="btn btn-primary"
          >
            {loading ? "Logging in..." : "Login"}
          </button>
        </div>
      </form>
    </div>
  );
}
