import React, { useEffect, useLayoutEffect, useState } from "react";
import { ChevronLeft, Code2, FileText, Globe, Hammer, Workflow } from "lucide-react";
import {
  ENTRANCE_ANIMATION_NAME,
  ENTRANCE_FALLBACK_MS,
  prefersReducedMotion,
} from "./ReplyRecommendations.jsx";
import { attachCapsuleHorizontalScroll } from "../lib/capsuleHorizontalScroll.mjs";
import { taskCapsuleRuntime } from "../lib/taskCapsuleRuntime.mjs";
import { WORKSPACE_FLAT_MODES } from "../utils/workspaceFlatTabs.js";
import "../flowtask-core/components/TaskAgenda/TaskAgenda.css";
import "./ConversationStatusCapsules.css";

// A portal can add chips without replaying the entrance of existing chips.
export function useStatusCapsuleMotion(track) {
  useLayoutEffect(() => {
    if (!track) return undefined;
    const seen = new WeakSet();
    const entering = new Map();
    const finishEntrance = item => {
      clearTimeout(entering.get(item));
      entering.delete(item);
      delete item.dataset.entering;
    };
    const onAnimationEnd = event => {
      if (event.animationName === ENTRANCE_ANIMATION_NAME && entering.has(event.target)) {
        finishEntrance(event.target);
      }
    };
    const updateCapsules = () => {
      const animate = track.clientWidth && track.parentElement?.dataset.scrollHidden === "false"
        && !prefersReducedMotion();
      track.querySelectorAll(".conversation-status-capsule").forEach((item, index) => {
        item.parentElement.style.setProperty("--status-motion-index", Math.min(index, 4));
        if (seen.has(item)) return;
        seen.add(item);
        if (!animate) return;
        item.dataset.entering = "true";
        entering.set(item, setTimeout(() => finishEntrance(item), ENTRANCE_FALLBACK_MS));
      });
    };

    const detachScroll = attachCapsuleHorizontalScroll(track, ".conversation-status-capsule-slot");
    const observer = new MutationObserver(updateCapsules);
    observer.observe(track, { childList: true, subtree: true });
    track.addEventListener("animationend", onAnimationEnd);
    track.addEventListener("animationcancel", onAnimationEnd);
    updateCapsules();
    return () => {
      observer.disconnect();
      detachScroll();
      track.removeEventListener("animationend", onAnimationEnd);
      track.removeEventListener("animationcancel", onAnimationEnd);
      for (const item of entering.keys()) finishEntrance(item);
    };
  }, [track]);
}

const workspaceModes = {
  coplanner: { label: "CoPlanner", Icon: Workflow },
  cowriter: { label: "CoWriter", Icon: FileText },
  cocoder: { label: "CoCoder", Icon: Code2 },
  cobrowser: { label: "CoBrowser", Icon: Globe },
};

function StatusCapsule({ label, title = label, onClick, working, runtime, subagent }) {
  const content = (
    <>
      <span
        className="ftc-root conversation-status-capsule__task-icon"
        data-subagent={subagent || undefined}
        aria-hidden
      >
        <Hammer size={12} className={working ? "ftc-agenda-task__hammer" : undefined} />
      </span>
      <span className="conversation-status-capsule__label">{label}</span>
      {runtime ? <span className="conversation-status-capsule__runtime">{runtime}</span> : null}
    </>
  );
  return (
    <div className="conversation-status-capsule-slot">
      {onClick ? (
        <button type="button" className="reply-recommendations__option conversation-status-capsule" title={title} aria-label={runtime ? `${label}，已运行 ${runtime}` : undefined} onClick={onClick}>
          {content}
        </button>
      ) : (
        <span className="reply-recommendations__option conversation-status-capsule" title={title}>
          {content}
        </span>
      )}
    </div>
  );
}

export function WorkspaceStatusCapsule({ modes, restoreMode, onRestore }) {
  const openModes = WORKSPACE_FLAT_MODES.filter(mode => modes.includes(mode));
  const target = openModes.includes(restoreMode) ? restoreMode : openModes[0];
  if (!target) return null;

  const title = `恢复 ${workspaceModes[target].label}`;
  const modeLabels = openModes.map(mode => workspaceModes[mode].label).join("、");
  return (
    <div className="conversation-status-capsule-slot">
      <button
        type="button"
        className="reply-recommendations__option conversation-status-capsule conversation-status-capsule--workspace"
        title={title}
        aria-label={`${title}。已打开的工作区：${modeLabels}`}
        onClick={() => onRestore(target)}
      >
        <ChevronLeft size={14} aria-hidden />
        {openModes.map(mode => {
          const { Icon } = workspaceModes[mode];
          return <Icon key={mode} className="conversation-status-capsule__mode-icon" size={14} aria-hidden />;
        })}
      </button>
    </div>
  );
}

export function TaskStatusCapsules({ entries, openTask, onOpenSubagentView, visible = true }) {
  const [runtimeTick, refreshRuntime] = useState(0);
  const now = Date.now();
  const runtimes = entries.map(entry => taskCapsuleRuntime(entry, now));
  const nextAt = runtimes.reduce((earliest, runtime) => Math.min(earliest, runtime?.nextAt ?? Infinity), Infinity);

  useEffect(() => {
    if (!visible || !Number.isFinite(nextAt)) return undefined;
    const timer = window.setTimeout(() => refreshRuntime(tick => tick + 1), Math.max(1, Math.ceil(nextAt - Date.now())));
    return () => window.clearTimeout(timer);
  }, [nextAt, runtimeTick, visible]);

  return entries.map((entry, index) => {
    const { task, deviceId, cloudStatus } = entry;
    const subagent = task.kind === "subagent" || Boolean(task.agent_type);
    const label = String(task.title || task.description || task.command || "").trim()
      || (subagent ? "子 Agent" : "后台任务");
    const title = cloudStatus
      ? [label, cloudStatus.label, cloudStatus.detail].filter(Boolean).join(" · ")
      : label;

    let onClick;
    if (cloudStatus) {
      if (task.conversationId && onOpenSubagentView) {
        onClick = () => onOpenSubagentView({
          sessionId: task.conversationId,
          title: label,
          agentType: task.agent_type,
        });
      }
    } else if (subagent && task.session_id && onOpenSubagentView) {
      onClick = () => onOpenSubagentView({
        sessionId: task.session_id,
        title: label,
        agentType: task.subagent_kind,
        deviceId,
        cwd: task.agent_cwd,
      });
    } else {
      onClick = () => openTask(entry);
    }

    return (
      <StatusCapsule
        key={`${deviceId || "cloud"}:${task.task_id}`}
        subagent={subagent}
        working={!cloudStatus || task.status === "running"}
        runtime={runtimes[index]?.label}
        label={label}
        title={title}
        onClick={onClick}
      />
    );
  });
}
