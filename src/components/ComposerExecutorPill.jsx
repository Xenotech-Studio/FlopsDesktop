import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Monitor, Loader2, CheckCircle2, AlertCircle } from "lucide-react";
import { UsageHoverTooltip } from "../flops-chat-ui";
import ExecutorTaskDetailModal from "./ExecutorTaskDetailModal.jsx";
import "./ComposerExecutorPill.css";

// 兜底轮询：任务状态实时由 inbox 的 task_status 推送驱动（flopsInboxTaskStatus → 即时 fetchOnce），
// 本轮询只在推送丢失 / runtime 秒数走动时慢速兜底，故拉长到 15s 降载。
const REFRESH_INTERVAL_MS = 15000;

function formatRuntime(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) return "";
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return `${h}h${m}m`;
}

/** 优先用执行端给的 runtime_seconds（任务结束时算的），否则用 started_at_ts 客户端实时算。 */
function computeRuntimeSeconds(task) {
  const rt = Number(task?.runtime_seconds);
  if (Number.isFinite(rt) && rt > 0) return rt;
  const started = Number(task?.started_at_ts);
  if (Number.isFinite(started) && started > 0) {
    return Math.max(0, Date.now() / 1000 - started);
  }
  return NaN;
}

function formatRel(iso) {
  if (!iso) return "";
  try {
    const t = new Date(iso).getTime();
    if (!Number.isFinite(t)) return "";
    const diff = Math.max(0, (Date.now() - t) / 1000);
    if (diff < 60) return `${Math.floor(diff)}s 前`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m 前`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h 前`;
    return new Date(iso).toLocaleString("zh-CN");
  } catch {
    return "";
  }
}

function taskStatusBadge(t) {
  const s = String(t?.status || "").toLowerCase();
  if (s === "running")
    return (
      <span className="executor-pill-task-status executor-pill-task-status--running">
        <Loader2 size={12} className="executor-pill-spin" aria-hidden="true" /> 运行中
      </span>
    );
  if (s === "exited") {
    const code = Number(t?.exit_code);
    if (Number.isFinite(code) && code !== 0) {
      return (
        <span className="executor-pill-task-status executor-pill-task-status--failed">
          <AlertCircle size={12} aria-hidden="true" /> 退出 {code}
        </span>
      );
    }
    return (
      <span className="executor-pill-task-status executor-pill-task-status--done">
        <CheckCircle2 size={12} aria-hidden="true" /> 已完成
      </span>
    );
  }
  if (s === "killed")
    return (
      <span className="executor-pill-task-status executor-pill-task-status--failed">
        <AlertCircle size={12} aria-hidden="true" /> 已终止
      </span>
    );
  return <span className="executor-pill-task-status">{s || "—"}</span>;
}

function DevicePanelContent({ data, error, loading, deviceIdFallback, onOpenTask }) {
  const runningCount = useMemo(() => {
    const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
    return tasks.filter((t) => String(t?.status || "").toLowerCase() === "running").length;
  }, [data]);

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
      {error ? (
        <div className="executor-pill-error">读取失败：{error}</div>
      ) : data?.ok === false ? (
        <div className="executor-pill-error">读取失败：{data.error || "未知错误"}</div>
      ) : null}
      <div className="executor-pill-tasks-header">
        <span>正在跑的后台任务</span>
        <span className="executor-pill-tasks-count">{runningCount}</span>
      </div>
      {Array.isArray(data?.tasks) && data.tasks.length > 0 ? (
        <ul className="executor-pill-task-list">
          {data.tasks.map((t) => {
            const desc = String(t?.description || t?.command || "").trim() || "(无描述)";
            const tid = String(t?.task_id || "").slice(0, 8);
            const rt = formatRuntime(computeRuntimeSeconds(t));
            const started = formatRel(t?.started_at);
            return (
              <li
                key={t?.task_id || desc}
                className="executor-pill-task-item executor-pill-task-item--clickable"
                role="button"
                tabIndex={0}
                title="点击查看任务详情与最近输出"
                onClick={() => onOpenTask?.(t)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onOpenTask?.(t);
                  }
                }}
              >
                <div className="executor-pill-task-desc">{desc}</div>
                <div className="executor-pill-task-meta">
                  {taskStatusBadge(t)}
                  {rt ? <span>已跑 {rt}</span> : null}
                  {started && !rt ? <span>启动 {started}</span> : null}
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
      {data?.fetched_at ? (
        <div className="executor-pill-footer">
          自动刷新中 · 最近更新 {formatRel(data.fetched_at)}
        </div>
      ) : null}
    </>
  );
}

/**
 * 输入框底部右侧"本对话用过的执行端"小图标 + hover 卡片（Desktop 版）。
 * 与 FlopsWeb 同款交互；数据走 coreApi（renderer→core→server 代理），不直连 flops server。
 * 点击任务项弹出任务详情（指令/目录/最近输出，running 时轮询刷新）。
 */
export default function ComposerExecutorPill({ deviceIds, coreApi, active = false }) {
  const ids = useMemo(
    () => (Array.isArray(deviceIds) ? deviceIds.filter((x) => typeof x === "string" && x.trim()) : []),
    [deviceIds],
  );
  const [hovering, setHovering] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [stateByDev, setStateByDev] = useState({}); // device_id → { data, error, loading }
  const [detailTask, setDetailTask] = useState(null); // { deviceId, deviceName, task }
  const refreshTimerRef = useRef(null);
  const aliveRef = useRef(true);

  const activeDevice = ids[Math.min(activeIdx, Math.max(0, ids.length - 1))] || "";

  const fetchOnce = useCallback(
    async (devId) => {
      if (!devId || !coreApi || typeof coreApi.localExecutorBgTasks !== "function") return;
      // 只在首次（尚无数据）时显示"加载中"，避免后台持续轮询导致的每 4s 闪烁。
      setStateByDev((m) => {
        const prev = m[devId] || {};
        return { ...m, [devId]: { ...prev, loading: prev.data ? false : true } };
      });
      try {
        const json = await coreApi.localExecutorBgTasks({ deviceId: devId, runningOnly: true });
        if (!aliveRef.current) return;
        setStateByDev((m) => ({ ...m, [devId]: { data: json, error: null, loading: false } }));
      } catch (e) {
        if (!aliveRef.current) return;
        setStateByDev((m) => ({
          ...m,
          [devId]: { ...(m[devId] || {}), error: String(e?.message || e || "fetch failed"), loading: false },
        }));
      }
    },
    [coreApi],
  );

  // 概览轮询：对话激活（本面板是当前可见对话）时就持续被动刷新所有设备的
  // runningOnly 概览，驱动触发器上的脉冲点与任务数——与 hover 无关。
  // hover 只控制 tooltip 详情面板的展开（见下方 UsageHoverTooltip）。
  // 后台（未激活）对话不轮询，避免每个常驻面板都发请求。
  useEffect(() => {
    if (!active || ids.length === 0) {
      if (refreshTimerRef.current) {
        window.clearInterval(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      return undefined;
    }
    const tick = () => ids.forEach((did) => fetchOnce(did));
    tick();
    refreshTimerRef.current = window.setInterval(tick, REFRESH_INTERVAL_MS);
    return () => {
      if (refreshTimerRef.current) {
        window.clearInterval(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [active, ids, fetchOnce]);

  // 切 tab / 打开面板时即时拉一次当前 tab，让切换手感不必等下一轮轮询。
  useEffect(() => {
    if (!hovering || !activeDevice) return;
    fetchOnce(activeDevice);
  }, [hovering, activeDevice, fetchOnce]);

  // inbox task_status 推送驱动：某后台任务在本对话用过的设备上启动/结束时立即刷新该设备概览，
  // 不等下一轮兜底轮询。仅激活（可见）对话响应——隐藏面板切回时 active effect 会即时补拉一拍。
  useEffect(() => {
    const onTaskStatus = (e) => {
      if (!active) return;
      const dev = String(e?.detail?.deviceId || "").trim();
      if (!dev || !ids.includes(dev)) return;
      fetchOnce(dev);
    };
    window.addEventListener("flopsInboxTaskStatus", onTaskStatus);
    return () => window.removeEventListener("flopsInboxTaskStatus", onTaskStatus);
  }, [active, ids, fetchOnce]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const fetchTaskDetail = useCallback(
    async (devId, taskId) => {
      if (!coreApi || typeof coreApi.localExecutorBgTaskDetail !== "function") {
        throw new Error("coreApi unavailable");
      }
      return coreApi.localExecutorBgTaskDetail({ deviceId: devId, taskId, tailBytes: 16384 });
    },
    [coreApi],
  );

  if (ids.length === 0) return null;

  // 触发器顶上的脉冲点：任一设备有 running 任务就亮（数据未加载时无）。
  const anyRunning = Object.values(stateByDev).some((s) => {
    const tasks = Array.isArray(s?.data?.tasks) ? s.data.tasks : [];
    return tasks.some((t) => String(t?.status || "").toLowerCase() === "running");
  });

  const activeState = stateByDev[activeDevice] || {};
  const activeData = activeState.data || null;

  const panel = (
    <div
      className="executor-pill-panel"
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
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
        data={activeData}
        error={activeState.error}
        loading={!!activeState.loading}
        deviceIdFallback={activeDevice}
        onOpenTask={(t) =>
          setDetailTask({
            deviceId: activeDevice,
            deviceName: activeData?.device_name || activeDevice,
            task: t,
          })
        }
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
        showDelayMs={120}
      >
        <span
          className="composer-executor-pill"
          title={ids.length === 1 ? "本对话使用过的执行端" : `本对话用过 ${ids.length} 台执行端`}
        >
          <Monitor size={14} aria-hidden="true" />
          {ids.length > 1 ? (
            <span className="composer-executor-pill-count">{ids.length}</span>
          ) : null}
          {anyRunning ? (
            <span
              className="composer-executor-pill-running-dot"
              aria-label="有任务运行中"
            />
          ) : null}
        </span>
      </UsageHoverTooltip>
      <ExecutorTaskDetailModal
        open={!!detailTask}
        deviceId={detailTask?.deviceId || ""}
        deviceName={detailTask?.deviceName || ""}
        task={detailTask?.task || null}
        fetchDetail={fetchTaskDetail}
        onClose={() => setDetailTask(null)}
      />
    </span>
  );
}
