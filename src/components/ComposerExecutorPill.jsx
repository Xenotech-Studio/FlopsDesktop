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

/**
 * 面板主体。已从「按对话设备开 tab」改为「顶部下拉选设备 + 单列表」。
 * tasks 为归一化条目 [{ task, deviceId, deviceName }]（单设备模式=该设备任务；全部模式=各在线设备任务合并），
 * 且已按对话过滤过——下拉挑设备、复选框挑对话，两者正交。
 * 顶部只留一行：「<下拉框> 上的后台任务：  包含其他对话 [ ]」——设备名/在线态都由下拉框自身表达
 * （离线设备的选项带「（离线）」后缀），运行中条数看列表本身，故不再单开标题行与计数行。
 */
function DevicePanelContent({
  selectEl,
  error,
  loading,
  tasks,
  showDeviceOnCard,
  fetchedAt,
  emptyHint,
  showConvFilter,
  onlyThisConv,
  onToggleOnlyThisConv,
  onOpenTask,
}) {
  return (
    <>
      <div className="executor-pill-scope-row">
        {selectEl}
        <span className="executor-pill-scope-text">后台：</span>
        {showConvFilter ? (
          <label
            className="executor-pill-conv-filter"
            title="勾选后同时显示其它对话发起的后台任务；不勾选只看当前这个对话"
          >
            <span>其他对话</span>
            <input
              type="checkbox"
              className="executor-pill-conv-filter-box"
              checked={!onlyThisConv}
              onChange={(ev) => onToggleOnlyThisConv?.(!ev.target.checked)}
            />
          </label>
        ) : null}
      </div>
      {error ? <div className="executor-pill-error">读取失败：{error}</div> : null}
      {tasks.length > 0 ? (
        <ul className="executor-pill-task-list">
          {tasks.map((e) => {
            const t = e.task;
            const desc = String(t?.description || t?.command || "").trim() || "(无描述)";
            const tid = String(t?.task_id || "").slice(0, 8);
            const rt = formatRuntime(computeRuntimeSeconds(t));
            const started = formatRel(t?.started_at);
            return (
              <li
                key={`${e.deviceId}:${t?.task_id || desc}`}
                className="executor-pill-task-item executor-pill-task-item--clickable"
                role="button"
                tabIndex={0}
                title="点击查看任务详情与最近输出"
                onClick={() => onOpenTask?.(e)}
                onKeyDown={(ev) => {
                  if (ev.key === "Enter" || ev.key === " ") {
                    ev.preventDefault();
                    onOpenTask?.(e);
                  }
                }}
              >
                <div className="executor-pill-task-desc">{desc}</div>
                <div className="executor-pill-task-meta">
                  {taskStatusBadge(t)}
                  {showDeviceOnCard && e.deviceName ? (
                    <span className="executor-pill-task-dev" title={e.deviceId}>
                      {e.deviceName}
                    </span>
                  ) : null}
                  {rt ? <span>已跑 {rt}</span> : null}
                  {started && !rt ? <span>启动 {started}</span> : null}
                  {tid ? <span className="executor-pill-task-id">{tid}</span> : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="executor-pill-tasks-empty">{emptyHint}</div>
      )}
      {fetchedAt ? (
        <div className="executor-pill-footer">自动刷新中 · 最近更新 {formatRel(fetchedAt)}</div>
      ) : null}
    </>
  );
}

/**
 * 输入框底部右侧"本对话用过的执行端"小图标 + hover 卡片（Desktop 版）。
 * 与 FlopsWeb 同款交互；数据走 coreApi（renderer→core→server 代理），不直连 flops server。
 * 点击任务项弹出任务详情（指令/目录/最近输出，running 时轮询刷新）。
 */
const ALL_DEVICES = "__all__";
const SELECTED_DEVICE_STORAGE_KEY = "flops.executorPill.selectedDevice";
const ONLY_THIS_CONV_STORAGE_KEY = "flops.executorPill.onlyThisConv";

function readStoredSelection() {
  try {
    const v = window.localStorage.getItem(SELECTED_DEVICE_STORAGE_KEY);
    return v ? String(v) : "";
  } catch {
    return "";
  }
}

function readStoredOnlyThisConv() {
  try {
    return window.localStorage.getItem(ONLY_THIS_CONV_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export default function ComposerExecutorPill({
  deviceIds,
  coreApi,
  active = false,
  conversationId = "",
}) {
  const ids = useMemo(
    () => (Array.isArray(deviceIds) ? deviceIds.filter((x) => typeof x === "string" && x.trim()) : []),
    [deviceIds],
  );
  const [hovering, setHovering] = useState(false);
  const [stateByDev, setStateByDev] = useState({}); // device_id → { data, error, loading }
  const [onlineDevices, setOnlineDevices] = useState([]); // 全量在线执行端 [{ device_id, device_name, online }]
  const [selectedDev, setSelectedDev] = useState(
    () => readStoredSelection() || ALL_DEVICES,
  );
  // 「只看本对话」：面板级过滤，与设备下拉正交（下拉挑设备，它挑对话）。记忆到 localStorage。
  // 注意 UI 上的复选框是它的反面（「包含其他对话」= !onlyThisConv），存储与语义仍以本变量为准。
  const [onlyThisConv, setOnlyThisConv] = useState(readStoredOnlyThisConv);
  const [detailTask, setDetailTask] = useState(null); // { deviceId, deviceName, task }
  const refreshTimerRef = useRef(null);
  const aliveRef = useRef(true);
  const defaultResolvedRef = useRef(false);

  const onlineIds = useMemo(
    () =>
      onlineDevices
        .filter((d) => d?.online)
        .map((d) => String(d?.device_id || ""))
        .filter(Boolean),
    [onlineDevices],
  );

  const isAll = selectedDev === ALL_DEVICES;
  const displayedIds = useMemo(
    () => (isAll ? onlineIds : selectedDev ? [selectedDev] : []),
    [isAll, onlineIds, selectedDev],
  );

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

  const fetchDevices = useCallback(async () => {
    if (!coreApi || typeof coreApi.localExecutorDevices !== "function") return;
    try {
      const json = await coreApi.localExecutorDevices();
      if (!aliveRef.current) return;
      setOnlineDevices(Array.isArray(json?.devices) ? json.devices : []);
    } catch {
      /* ignore：设备列表拉不到不影响已有单设备视图 */
    }
  }, [coreApi]);

  // 概览轮询：对话激活（本面板是当前可见对话）时就持续被动刷新本对话设备的
  // runningOnly 概览，驱动触发器上的脉冲点——与 hover / 下拉选择无关。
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

  // 面板展开时才拉「全量在线设备列表」与「当前选中设备」的任务：
  // 打开 / 切换选择即时拉一次（命中 stateByDev 缓存则无闪烁），并 15s 兜底刷新。
  useEffect(() => {
    if (!hovering) return undefined;
    const tick = () => {
      fetchDevices();
      displayedIds.forEach((did) => fetchOnce(did));
    };
    tick();
    const timer = window.setInterval(tick, REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [hovering, displayedIds, fetchDevices, fetchOnce]);

  // 记忆上次选择（含「全部」）。
  useEffect(() => {
    if (!selectedDev) return;
    try {
      window.localStorage.setItem(SELECTED_DEVICE_STORAGE_KEY, selectedDev);
    } catch {
      /* ignore */
    }
  }, [selectedDev]);

  // 记忆「只看本对话」开关。
  useEffect(() => {
    try {
      window.localStorage.setItem(ONLY_THIS_CONV_STORAGE_KEY, onlyThisConv ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, [onlyThisConv]);

  // 首次拿到在线设备列表后校正默认值：记忆项若已不在线且非本对话设备，回落到全部在线。
  // 只校正一次，不覆盖用户随后的手动切换。
  useEffect(() => {
    if (defaultResolvedRef.current) return;
    if (onlineDevices.length === 0) return;
    defaultResolvedRef.current = true;
    setSelectedDev((cur) => {
      if (cur === ALL_DEVICES) return cur;
      if (onlineIds.includes(cur) || ids.includes(cur)) return cur;
      return ALL_DEVICES;
    });
  }, [onlineDevices, onlineIds, ids]);

  // inbox task_status 推送驱动：任务在「本对话设备」或「当前展示设备」上启停时立即刷新该设备概览，
  // 不等下一轮兜底轮询。激活（驱动脉冲点）或面板展开（驱动列表）时才响应。
  useEffect(() => {
    const onTaskStatus = (e) => {
      if (!active && !hovering) return;
      const dev = String(e?.detail?.deviceId || "").trim();
      if (!dev) return;
      if (ids.includes(dev) || displayedIds.includes(dev)) fetchOnce(dev);
    };
    window.addEventListener("flopsInboxTaskStatus", onTaskStatus);
    return () => window.removeEventListener("flopsInboxTaskStatus", onTaskStatus);
  }, [active, hovering, ids, displayedIds, fetchOnce]);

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

  const convId = String(conversationId || "").trim();
  // 触发器上的数字与脉冲点：仅统计「本对话设备」上属于本对话的 running 后台任务——浏览其它设备 / 切过滤都不影响它。
  const runningTaskCount = ids.reduce((n, did) => {
    const tasks = stateByDev[did]?.data?.tasks;
    if (!Array.isArray(tasks)) return n;
    return n + tasks.filter((t) => String(t?.status || "").toLowerCase() === "running" && String(t?.conversation_id || "") === convId).length;
  }, 0);
  const anyRunning = runningTaskCount > 0;

  // 归一化当前视图任务：单设备=该设备任务；全部=各在线设备任务合并（卡片标注设备）。
  const allViewTasks = displayedIds.flatMap((did) => {
    const d = stateByDev[did]?.data;
    const arr = Array.isArray(d?.tasks) ? d.tasks : [];
    return arr.map((t) => ({ task: t, deviceId: did, deviceName: d?.device_name || did }));
  });

  // 「只看本对话」过滤：执行端 bg task 记录自带 conversation_id（bg_task_registry 落库、
  // local_task_list 原样透传），故纯前端即可过滤，不必额外请求。没有 cid（欢迎态）时不提供过滤。
  const canFilterByConv = !!convId;
  const viewTasks =
    onlyThisConv && canFilterByConv
      ? allViewTasks.filter((e) => String(e.task?.conversation_id || "") === convId)
      : allViewTasks;
  const hiddenByConvCount = allViewTasks.length - viewTasks.length;
  const viewLoading = displayedIds.some((did) => !!stateByDev[did]?.loading && !stateByDev[did]?.data);
  const viewFetchedAt = displayedIds
    .map((did) => stateByDev[did]?.data?.fetched_at)
    .filter(Boolean)
    .sort()
    .pop();

  const singleData = !isAll ? stateByDev[selectedDev]?.data || null : null;
  const singleError = !isAll
    ? stateByDev[selectedDev]?.error ||
      (stateByDev[selectedDev]?.data?.ok === false ? stateByDev[selectedDev].data.error || "未知错误" : null)
    : null;

  // 过滤把非空列表清空时，明确说是过滤造成的——否则会被误读成「执行端上没任务」。
  const emptyHint =
    hiddenByConvCount > 0 && allViewTasks.length > 0
      ? `本对话暂无运行中的后台任务（已隐藏 ${hiddenByConvCount} 条其它对话的任务）`
      : isAll
        ? viewLoading
          ? "加载中…"
          : "所有在线执行端暂无运行中的后台任务"
        : singleData?.online === false
          ? "执行端离线"
          : viewLoading
            ? "加载中…"
            : "暂无运行中的后台任务";

  // 下拉：全部 + 全量在线设备（本对话设备标注）；选中项若已离线仍保留一个可选项以维持受控值。
  // 直接返回 <select>（不再包一层行容器）——它现在是顶部那一行里的第一个 flex 子项。
  const selectEl = (
    <select
      className="executor-pill-select"
      value={selectedDev || ALL_DEVICES}
      onChange={(e) => setSelectedDev(e.target.value)}
      title="选择要查看的执行端"
    >
      <option value={ALL_DEVICES}>
        全部在线执行端{onlineIds.length ? `（${onlineIds.length}）` : ""}
      </option>
      {onlineDevices
        .filter((d) => d?.online)
        .map((d) => {
          const id = String(d?.device_id || "");
          if (!id) return null;
          const nm = d?.device_name || id;
          return (
            <option key={id} value={id}>
              {nm}
              {ids.includes(id) ? " · 本对话" : ""}
            </option>
          );
        })}
      {!isAll && selectedDev && !onlineIds.includes(selectedDev) ? (
        <option value={selectedDev}>
          {stateByDev[selectedDev]?.data?.device_name || selectedDev}（离线）
        </option>
      ) : null}
    </select>
  );

  const panel = (
    <div
      className="executor-pill-panel"
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      <DevicePanelContent
        selectEl={selectEl}
        error={singleError}
        loading={viewLoading}
        tasks={viewTasks}
        showDeviceOnCard={isAll}
        fetchedAt={viewFetchedAt}
        emptyHint={emptyHint}
        showConvFilter={canFilterByConv}
        onlyThisConv={onlyThisConv}
        onToggleOnlyThisConv={setOnlyThisConv}
        onOpenTask={(e) =>
          setDetailTask({
            deviceId: e.deviceId,
            deviceName: e.deviceName,
            task: e.task,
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
          title={`${ids.length === 1 ? "本对话使用过的执行端" : `本对话用过 ${ids.length} 台执行端`}${
            runningTaskCount > 0 ? ` · ${runningTaskCount} 个后台任务运行中` : ""
          }`}
        >
          <Monitor size={14} aria-hidden="true" />
          {runningTaskCount > 0 ? (
            <span className="composer-executor-pill-count">{runningTaskCount}</span>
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
