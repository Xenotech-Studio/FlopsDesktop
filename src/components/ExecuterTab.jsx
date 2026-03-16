import React from "react";
import { getExecutorCapabilityLabel } from "../constants.js";

export default function ExecuterTab({
  session,
  runtimeInfo,
  runtimeUp,
  executorConfigLoading,
  executorWorkspaceRoot,
  onExecutorWorkspaceChange,
  onExecutorWorkspaceBlur,
  executorAllowOutside,
  onExecutorAllowOutsideToggle,
  executorConfigSaveError,
  workspacePlaceholder,
  onRuntimeStart,
  onRuntimeRestart,
  onRuntimeStop,
  onLogout,
  runtimeCtlLoading,
  loading,
}) {
  return (
    <div className="card">
      <div className="section-head">
        <h3 className="section-title">Executer</h3>
        <div className="status-row">
          <code className="code-chip">{session.server_base_url}</code>
        </div>
      </div>
      <div className="tool-cards-wrap">
        {runtimeInfo?.device?.device_id ? (
          <div className="conversation-meta">Device: {runtimeInfo.device.device_id}</div>
        ) : null}
        <div className="conversation-meta">
          Executor: {runtimeInfo?.executor?.registered ? "registered" : "pending"}
        </div>
        <div className="conversation-meta">
          Core Service: {runtimeUp ? "running" : "stopped"}
          {runtimeInfo?.core_version ? ` · 版本 ${runtimeInfo.core_version}` : null}
        </div>
      </div>
      {Array.isArray(runtimeInfo?.executor_capabilities) &&
      runtimeInfo.executor_capabilities.length > 0 ? (
        <div className="executor-capabilities-section">
          <div className="executor-capabilities-title">
            本机支持的能力（已上报给云端的本地工具）
          </div>
          <div className="executor-capabilities-list">
            {runtimeInfo.executor_capabilities.map((cap) => (
              <span
                key={cap}
                className={`executor-capability-chip${cap === "executor.cursor.agent" ? " is-cursor" : ""}`}
                title={cap}
              >
                {getExecutorCapabilityLabel(cap)}
              </span>
            ))}
          </div>
          {runtimeInfo.executor_capabilities.includes("executor.cursor.agent") ? (
            <div className="executor-cursor-status">
              ✅ 支持 Cursor Agent（可使用 local_cursor_agent）
            </div>
          ) : (
            <div className="executor-cursor-status executor-cursor-status-no">
              ❌ 未安装 Cursor CLI，安装后本机将自动上报 Cursor Agent 能力
            </div>
          )}
        </div>
      ) : runtimeUp ? (
        <div className="conversation-meta">能力列表加载中…</div>
      ) : null}
      {runtimeUp ? (
        <div className="executor-config-section">
          <div className="executor-config-title">默认工作区与路径权限</div>
          {executorConfigLoading ? (
            <div className="conversation-meta">加载中…</div>
          ) : (
            <>
              <div className="executor-config-row">
                <label className="executor-config-label">默认工作区目录</label>
                <input
                  type="text"
                  className="executor-config-input"
                  value={executorWorkspaceRoot}
                  onChange={(e) => onExecutorWorkspaceChange(e.target.value)}
                  onBlur={onExecutorWorkspaceBlur}
                  placeholder={workspacePlaceholder || "例如 D:\\Projects"}
                />
              </div>
              <div className="startup-toggle-row">
                <span className="startup-toggle-label">允许 AI 访问工作区外路径</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={executorAllowOutside}
                  onClick={onExecutorAllowOutsideToggle}
                  className={`startup-toggle${executorAllowOutside ? " is-on" : ""}`}
                  title={
                    executorAllowOutside
                      ? "已允许：AI 可操作工作区外的目录（如父目录）"
                      : "关闭时仅允许工作区内的路径"
                  }
                >
                  <span className="startup-toggle-thumb" />
                </button>
                <span className="conversation-meta startup-toggle-status">
                  {executorAllowOutside ? "已允许" : "仅工作区内"}
                </span>
              </div>
              {executorConfigSaveError ? (
                <div className="conversation-meta executor-config-error">
                  {executorConfigSaveError}
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      <div className="actions-row runtime-actions">
        <button
          onClick={onRuntimeStart}
          disabled={runtimeCtlLoading}
          className="btn btn-secondary"
        >
          Start Core Service
        </button>
        <button
          onClick={onRuntimeRestart}
          disabled={runtimeCtlLoading}
          className="btn btn-secondary"
        >
          Restart Core Service
        </button>
        <button
          onClick={onRuntimeStop}
          disabled={runtimeCtlLoading}
          className="btn btn-secondary"
        >
          Stop Core Service
        </button>
        <button onClick={onLogout} disabled={loading} className="btn btn-secondary">
          Logout
        </button>
      </div>
    </div>
  );
}
