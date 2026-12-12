import React, { useEffect, useLayoutEffect, useState } from "react";
import { ChevronLeft, Code2, FileText, Globe, Hammer, Workflow } from "lucide-react";
import {
  ENTRANCE_ANIMATION_NAME,
  ENTRANCE_FALLBACK_MS,
  prefersReducedMotion,
} from "./ReplyRecommendations.jsx";
import { attachCapsuleHorizontalScroll } from "../lib/capsuleHorizontalScroll.mjs";
import { taskCapsuleLabel, taskCapsuleTooltip } from "../lib/taskCapsulePresentation.mjs";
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

export function WorkspaceStatusCapsule({ modes = [], restoreMode, onRestore, onSelectMode }) {
  const openModes = WORKSPACE_FLAT_MODES.filter(mode => modes.includes(mode));
  const target = openModes.includes(restoreMode) ? restoreMode : openModes[0];
  if (!target) return null;

  const title = `恢复 ${workspaceModes[target].label}`;
  const modeLabels = openModes.map(mode => workspaceModes[mode].label).join("、");
  const activateRestore = () => onRestore?.(target);
  const activateMode = mode => (onSelectMode || onRestore)?.(mode);

  const handleContainerClick = event => {
    if (event.target instanceof Element && event.target.closest("button")) return;
    activateRestore();
  };

  const handleRestoreClick = event => {
    event.stopPropagation();
    activateRestore();
  };

  const handleModeClick = (event, mode) => {
    event.stopPropagation();
    activateMode(mode);
  };

  const handleKeyDown = event => {
    if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
    const index = buttons.indexOf(event.target);
    if (index < 0 || buttons.length === 0) return;
    const nextIndex =
      event.key === "Home" ? 0
      : event.key === "End" ? buttons.length - 1
      : event.key === "ArrowLeft" ? Math.max(0, index - 1)
      : Math.min(buttons.length - 1, index + 1);
    event.preventDefault();
    if (nextIndex !== index) buttons[nextIndex].focus();
  };

  return (
    <div className="conversation-status-capsule-slot">
      <div
        className="reply-recommendations__option conversation-status-capsule conversation-status-capsule--workspace"
        role="group"
        title={title}
        aria-label={`${title}。已打开的工作区：${modeLabels}`}
        onClick={handleContainerClick}
        onKeyDown={handleKeyDown}
      >
        <button
          type="button"
          className="conversation-status-capsule__restore"
          title={title}
          aria-label={title}
          onClick={handleRestoreClick}
        >
          <ChevronLeft size={14} aria-hidden />
        </button>
        {openModes.map(mode => {
          const { label, Icon } = workspaceModes[mode];
          const modeTitle = `打开 ${label}`;
          return (
            <button
              key={mode}
              type="button"
              className="conversation-status-capsule__mode-btn"
              data-status-workspace-mode={mode}
              title={modeTitle}
              aria-label={modeTitle}
              onClick={event => handleModeClick(event, mode)}
            >
              <Icon className="conversation-status-capsule__mode-icon" size={14} aria-hidden />
            </button>
          );
        })}
      </div>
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
    const label = taskCapsuleLabel(task);
    const title = taskCapsuleTooltip(task, cloudStatus);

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
