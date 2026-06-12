import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { UsageHoverTooltip } from "../flops-chat-ui";
import "./ComposerExecutorPill.css";

const REFRESH_INTERVAL_MS = 4000;

function formatRuntime(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) return "";
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return `${h}h${m}m`;
}

/** 优先用执行端给的 runtime_seconds，否则用 started_at_ts 客户端实时算。 */
function computeRuntimeSeconds(task) {
  const rt = Number(task?.runtime_seconds);
  if (Number.isFinite(rt) && rt > 0) return rt;
  const started = Number(task?.started_at_ts);
  if (Number.isFinite(started) && started > 0) return Math.max(0, Date.now() / 1000 - started);
  return NaN;
}

function TaskStatusBadge({ task }) {
  const s = String(task?.status || "").toLowerCase();
  if (s === "running") {
    return (
      <span className="executor-pill-task-status executor-pill-task-status--running">
        <span className="executor-pill-dot-running" aria-hidden="true" /> 运行中
      </span>
    );
  }
  if (s === "exited") {
    const code = Number(task?.exit_code);
    if (Number.isFinite(code) && code !== 0) {
      return (
        <span className="executor-pill-task-status executor-pill-task-status--failed">退出 {code}</span>
      );
    }
    return <span className="executor-pill-task-status executor-pill-task-status--done">已完成</span>;
  }
  if (s === "killed") {
    return <span className="executor-pill-task-status executor-pill-task-status--failed">已终止</span>;
  }
  return <span className="executor-pill-task-status">{s || "—"}</span>;
}

function DevicePanelContent({ data, error, loading, deviceIdFallback }) {
  const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
  const runningCount = tasks.filter((t) => String(t?.status || "").toLowerCase() === "running").length;
  return (
    <>
      <div className="executor-pill-panel-header">
        <span
          className={`executor-pill-online-dot ${data?.online ? "is-online" : "is-offline"}`}
          aria-hidden="true"
        />
        <span className="executor-pill-device-name" title={deviceIdFallback}>
          {data?.device_name || deviceIdFallback || "执行端"}
        </span>
        <span className="executor-pill-online-text">
          {data == null ? (loading ? "加载中…" : "—") : data.online ? "在线" : "离线"}
        </span>
      </div>
      {error ? <div className="executor-pill-error">读取失败：{error}</div> : null}
      <div className="executor-pill-tasks-header">
        <span>正在跑的后台任务</span>
        <span className="executor-pill-tasks-count">{runningCount}</span>
      </div>
      {tasks.length > 0 ? (
        <ul className="executor-pill-task-list">
          {tasks.map((t) => {
            const desc = String(t?.description || t?.command || "").trim() || "(无描述)";
            const tid = String(t?.task_id || "").slice(0, 8);
            const rt = formatRuntime(computeRuntimeSeconds(t));
            return (
              <li key={t?.task_id || desc} className="executor-pill-task-item">
                <div className="executor-pill-task-desc" title={String(t?.command || desc)}>
                  {desc}
                </div>
                <div className="executor-pill-task-meta">
                  <TaskStatusBadge task={t} />
                  {rt ? <span>已跑 {rt}</span> : null}
                  {tid ? <span className="executor-pill-task-id">{tid}</span> : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="executor-pill-tasks-empty">
          {data?.online === false ? "执行端离线" : loading ? "加载中…" : "暂无运行中的后台任务"}
        </div>
      )}
    </>
  );
}

/**
 * 输入框底部右侧「本对话涉及的执行端」图标 + hover 卡片。多设备时卡片头部加 tab 切换，
 * 每个 tab 拉自己那台 device 的后台任务。与 FlopsWeb ComposerExecutorPill 一致；
 * desktop 范式：数据走 coreApi（renderer→core→server 中转到目标设备），不直连 server。
 */
export default function ComposerExecutorPill({ deviceIds, coreApi }) {
  const ids = useMemo(
    () => (Array.isArray(deviceIds) ? deviceIds.filter((x) => typeof x === "string" && x.trim()) : []),
    [deviceIds],
  );
  const [hovering, setHovering] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [stateByDev, setStateByDev] = useState({}); // device_id → { data, error, loading }
  const timerRef = useRef(null);

  const activeDevice = ids[Math.min(activeIdx, Math.max(0, ids.length - 1))] || "";

  const fetchOnce = useCallback(
    async (devId) => {
      if (!devId || !coreApi || typeof coreApi.getExecutorBgTasks !== "function") return;
      setStateByDev((m) => ({ ...m, [devId]: { ...(m[devId] || {}), loading: true } }));
      try {
        const json = await coreApi.getExecutorBgTasks({ device_id: devId });
        setStateByDev((m) => ({ ...m, [devId]: { data: json, error: null, loading: false } }));
      } catch (e) {
        setStateByDev((m) => ({
          ...m,
          [devId]: { ...(m[devId] || {}), error: String(e?.message || e || "fetch failed"), loading: false },
        }));
      }
    },
    [coreApi],
  );

  // 挂载拉一次当前 tab(初始脉冲点)；hover 期间 4s 轮询当前 tab；切 tab 即时拉。
  useEffect(() => {
    if (activeDevice) fetchOnce(activeDevice);
  }, [activeDevice, fetchOnce]);

  useEffect(() => {
    if (!hovering || !activeDevice) {
      if (timerRef.current) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
      return undefined;
    }
    fetchOnce(activeDevice);
    timerRef.current = window.setInterval(() => fetchOnce(activeDevice), REFRESH_INTERVAL_MS);
    return () => {
      if (timerRef.current) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [hovering, activeDevice, fetchOnce]);

  if (ids.length === 0) return null;

  const anyRunning = Object.values(stateByDev).some((s) => {
    const tasks = Array.isArray(s?.data?.tasks) ? s.data.tasks : [];
    return tasks.some((t) => String(t?.status || "").toLowerCase() === "running");
  });

  const activeState = stateByDev[activeDevice] || {};

  const panel = (
    <div className="executor-pill-panel">
      {ids.length > 1 ? (
        <div className="executor-pill-tabs" role="tablist">
          {ids.map((did, i) => {
            const s = stateByDev[did];
            const name = s?.data?.device_name || did;
            const online = s?.data?.online;
            return (
              <button
                key={did}
                type="button"
                role="tab"
                aria-selected={i === activeIdx}
                className={`executor-pill-tab${i === activeIdx ? " is-active" : ""}`}
                onClick={() => setActiveIdx(i)}
                title={did}
              >
                <span
                  className={`executor-pill-online-dot ${
                    online === false ? "is-offline" : online === true ? "is-online" : "is-unknown"
                  }`}
                  aria-hidden="true"
                />
                <span className="executor-pill-tab-name">{name}</span>
              </button>
            );
          })}
        </div>
      ) : null}
      <DevicePanelContent
        data={activeState.data || null}
        error={activeState.error}
        loading={!!activeState.loading}
        deviceIdFallback={activeDevice}
      />
    </div>
  );

  return (
    <span
      className="composer-executor-pill-wrap"
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      <UsageHoverTooltip
        content={panel}
        placement="above"
        align="end"
        panelClassName="executor-pill-tooltip-panel"
      >
        <span
          className="composer-executor-pill"
          title={ids.length === 1 ? "本对话使用过的执行端" : `本对话用过 ${ids.length} 台执行端`}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="2" y="3" width="20" height="14" rx="2" />
            <line x1="8" y1="21" x2="16" y2="21" />
            <line x1="12" y1="17" x2="12" y2="21" />
          </svg>
          {ids.length > 1 ? <span className="composer-executor-pill-count">{ids.length}</span> : null}
          {anyRunning ? (
            <span className="composer-executor-pill-running-dot" aria-label="有后台任务运行中" />
          ) : null}
        </span>
      </UsageHoverTooltip>
    </span>
  );
}
