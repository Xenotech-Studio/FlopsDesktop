import React, { useState } from "react";
import SettingsSkillsLocalSection from "./SettingsSkillsLocalSection.jsx";
import SettingsSkillsDiscoverSection from "./SettingsSkillsDiscoverSection.jsx";
import "./settings-skills-hub.css";

/**
 * 设置 → 本地技能：管理本机工作区 vs 发现/安装（与 Web 技能目录能力对齐）。
 */
export default function SettingsSkillsHub({ coreApi, onGoToExecutorTab, session }) {
  const [topTab, setTopTab] = useState("manage");
  const localDeviceId = session && typeof session.device_id === "string" ? session.device_id : "";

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
              onClick={() => setTopTab("manage")}
            >
              本地
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={topTab === "discover"}
              aria-label="目录浏览与安装技能"
              className={`settings-agent-tab${topTab === "discover" ? " is-active" : ""}`}
              onClick={() => setTopTab("discover")}
            >
              发现
            </button>
          </div>
        </div>
      </div>
      {topTab === "manage" ? (
        <SettingsSkillsLocalSection coreApi={coreApi} onGoToExecutorTab={onGoToExecutorTab} />
      ) : (
        <SettingsSkillsDiscoverSection coreApi={coreApi} localDeviceId={localDeviceId} />
      )}
    </div>
  );
}
