import React, { useEffect, useState } from "react";
import SettingsSkillsLocalSection from "./SettingsSkillsLocalSection.jsx";
import SettingsSkillsDiscoverSection from "./SettingsSkillsDiscoverSection.jsx";
import {
  clearPendingDesktopSkillManage,
  getPendingDesktopSkillManage,
  subscribeDesktopSkillManage,
} from "../lib/skillManageTarget.js";
import { resolveDesktopSkillManageRoute } from "../flops-chat-ui/slashSkills.js";
import "./settings-skills-hub.css";

/**
 * 设置 → 本地技能：管理本机工作区 vs 发现/安装（与 Web 技能目录能力对齐）。
 */
export default function SettingsSkillsHub({ coreApi, onGoToExecutorTab, session }) {
  const [topTab, setTopTab] = useState("manage");
  const [activeTargetEntry, setActiveTargetEntry] = useState(null);
  const [routeNotice, setRouteNotice] = useState("");
  const localDeviceId = session && typeof session.device_id === "string" ? session.device_id : "";

  useEffect(() => {
    const applyEntry = (entry) => {
      if (!entry?.target) return;
      const resolved = resolveDesktopSkillManageRoute(entry.target, localDeviceId);
      if (!resolved) return;
      setTopTab(resolved.hubTab);
      setActiveTargetEntry({ ...entry, resolved });
      setRouteNotice(resolved.notice || "");
      clearPendingDesktopSkillManage(entry.token);
    };
    const pending = getPendingDesktopSkillManage();
    if (pending) applyEntry(pending);
    return subscribeDesktopSkillManage(applyEntry);
  }, [localDeviceId]);

  return (
    <div className="settings-skills-hub-wrap">
      <div className="settings-skills-hub-tabbar">
        <div className="settings-agent-tabs-wrap" role="tablist" aria-label="技能">
          <div className="settings-agent-tab-row">
            <button
              type="button"
              role="tab"
              aria-selected={topTab === "manage"}
              aria-label="本机工作区已安装技能"
              className={`settings-agent-tab${topTab === "manage" ? " is-active" : ""}`}
              onClick={() => {
                setTopTab("manage");
                setRouteNotice("");
              }}
            >
              本地
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={topTab === "discover"}
              aria-label="目录浏览与安装技能"
              className={`settings-agent-tab${topTab === "discover" ? " is-active" : ""}`}
              onClick={() => {
                setTopTab("discover");
                setRouteNotice("");
              }}
            >
              发现
            </button>
          </div>
        </div>
      </div>
      {routeNotice ? (
        <div className="skills-hub-route-notice" role="status">
          <span>{routeNotice}</span>
          <button
            type="button"
            className="skills-hub-route-notice-close"
            onClick={() => setRouteNotice("")}
            aria-label="关闭提示"
          >
            知道了
          </button>
        </div>
      ) : null}
      {topTab === "manage" ? (
        <SettingsSkillsLocalSection
          coreApi={coreApi}
          onGoToExecutorTab={onGoToExecutorTab}
          focusTargetEntry={activeTargetEntry?.resolved?.subTab === "local" ? activeTargetEntry : null}
        />
      ) : (
        <SettingsSkillsDiscoverSection
          coreApi={coreApi}
          localDeviceId={localDeviceId}
          focusTargetEntry={activeTargetEntry?.resolved?.subTab === "installed" ? activeTargetEntry : null}
        />
      )}
    </div>
  );
}
