import React from "react";
import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { ALLOWLIST_PROVIDER_ORDER } from "../constants.js";
import {
  USAGE_CURRENCY_USD,
  USAGE_CURRENCY_CNY,
  USAGE_CURRENCY_BOTH,
} from "../constants/pricingDisplay.js";
import { groupModelsByProvider } from "../utils/models.js";
import UsageStatsPanel from "./UsageStatsPanel.jsx";

export default function SettingsTab({
  activeSection,
  onSectionChange,
  // models
  showModelPriceInDropdown,
  onShowModelPriceChange,
  allowlistSaveError,
  modelConfigForSettings,
  allowlistSelectedIds,
  onAllowlistModelToggle,
  allowlistProvidersExpanded,
  onAllowlistProviderToggle,
  // general
  startupSetting,
  onToggleStartup,
  startupCtlLoading,
  windowCloseBehavior,
  onToggleWindowClose,
  windowCloseCtlLoading,
  appIcon,
  onSelectAppIcon,
  appIconOptions,
  appIconCtlLoading,
  // updates
  appVersion,
  onCheckForUpdates,
  updateStatus,
  updateNewVersion,
  updateProgress,
  updateError,
  onQuitAndInstall,
  versionHistoryExpanded,
  onVersionHistoryExpandToggle,
  versionHistory,
  onLoadVersionHistory,
  versionHistoryLoading,
  versionHistoryError,
  changelogByVersion,
  expandedChangelogVersion,
  onExpandedChangelogVersionChange,
  onOpenWelcomeDialog,
  downloadingVersion,
  downloadingPercent,
  onDownloadVersion,
  showTokenUsageInChat,
  onShowTokenUsageInChatChange,
  usageCurrencyDisplay,
  onUsageCurrencyDisplayChange,
  usageSummary,
  usageSummaryLoading,
  usageSummaryError,
  onRefreshUsageSummary,
}) {
  const sections = [
    { id: "models", label: "模型" },
    { id: "general", label: "常规" },
    { id: "usage", label: "用量统计" },
    { id: "updates", label: "应用更新" },
  ];

  return (
    <div className="settings-page">
      <nav className="settings-sidebar">
        <h3 className="settings-sidebar-title">设置</h3>
        <ul className="settings-sidebar-list">
          {sections.map((item) => (
            <li key={item.id}>
              <button
                className={`settings-sidebar-item${activeSection === item.id ? " is-active" : ""}`}
                onClick={() => onSectionChange(item.id)}
              >
                {item.label}
              </button>
            </li>
          ))}
        </ul>
      </nav>
      <div className="settings-main">
        <div className="settings-sections">
          {activeSection === "models" ? (
            <section className="settings-section">
              <h4 className="settings-section-title">模型 allowlist</h4>
              <p className="settings-section-desc">
                勾选的模型会出现在聊天页的模型下拉框中，未勾选则不会显示。
              </p>
              <div className="settings-checkbox-row">
                <label className="settings-checkbox-label">
                  <input
                    type="checkbox"
                    checked={showModelPriceInDropdown}
                    onChange={(e) => onShowModelPriceChange(e.target.checked)}
                  />
                  <span>在聊天页模型下拉框中显示价格</span>
                </label>
              </div>
              {allowlistSaveError ? (
                <p className="error-message settings-error">{allowlistSaveError}</p>
              ) : null}
              {modelConfigForSettings == null ? (
                <p className="settings-section-desc">加载中…</p>
              ) : (
                <>
                  {(function renderAllowlist() {
                    const allModels = modelConfigForSettings.all_models || {};
                    const groups = groupModelsByProvider(allModels);
                    const priceRefMap = modelConfigForSettings.model_price_reference || {};
                    const renderRow = (label, modelId) => {
                      const checked = allowlistSelectedIds.includes(modelId);
                      const priceRef = priceRefMap[modelId];
                      const isFree = priceRef === 0;
                      const priceObj =
                        typeof priceRef === "object" && priceRef != null ? priceRef : null;
                      return (
                        <label
                          key={modelId}
                          className={`allowlist-checkbox-row${checked ? " is-checked" : ""}`}
                        >
                          <span className="allowlist-checkbox-wrap">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => onAllowlistModelToggle(modelId, checked)}
                            />
                          </span>
                          <span className="allowlist-checkbox-label">{label}</span>
                          <span className="allowlist-price-wrap">
                            {isFree ? (
                              <span className="allowlist-price-badge is-free">免费</span>
                            ) : priceObj ? (
                              <span className="allowlist-price-badge">
                                入 ${priceObj.input} · 出 ${priceObj.output} /M
                              </span>
                            ) : null}
                          </span>
                        </label>
                      );
                    };
                    return ALLOWLIST_PROVIDER_ORDER.map((provider) => {
                      const entries = groups[provider];
                      if (!entries || entries.length === 0) return null;
                      const isExpanded = allowlistProvidersExpanded[provider] !== false;
                      return (
                        <div key={provider} className="allowlist-provider-section">
                          <button
                            type="button"
                            className="allowlist-provider-header"
                            onClick={() => onAllowlistProviderToggle(provider)}
                          >
                            <span className="allowlist-provider-chevron">
                              {isExpanded ? (
                                <ChevronDown size={18} />
                              ) : (
                                <ChevronRight size={18} />
                              )}
                            </span>
                            <span className="allowlist-provider-name">{provider}</span>
                            <span className="allowlist-provider-count">{entries.length}</span>
                          </button>
                          {isExpanded ? (
                            <div className="allowlist-checkbox-list allowlist-provider-body">
                              {entries.map(([label, modelId]) => renderRow(label, modelId))}
                            </div>
                          ) : null}
                        </div>
                      );
                    });
                  })()}
                </>
              )}
            </section>
          ) : null}

          {activeSection === "general" ? (
            <section className="settings-section">
              <h4 className="settings-section-title">常规</h4>
              <div className="startup-toggle-row">
                <span className="startup-toggle-label">开机自动启动 Core Service</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={startupSetting.enabled}
                  onClick={onToggleStartup}
                  disabled={startupCtlLoading || !startupSetting.supported}
                  className={`startup-toggle${startupSetting.enabled ? " is-on" : ""}`}
                  title={
                    !startupSetting.supported
                      ? "当前模式不支持"
                      : startupSetting.enabled
                        ? "点击关闭开机自动启动"
                        : "点击开启开机自动启动"
                  }
                >
                  <span className="startup-toggle-thumb" />
                </button>
                <span className="conversation-meta startup-toggle-status">
                  {!startupSetting.supported
                    ? "not supported in dev"
                    : startupCtlLoading
                      ? "updating..."
                      : startupSetting.enabled
                        ? "enabled"
                        : "disabled"}
                </span>
              </div>
              <div className="startup-toggle-row">
                <span className="startup-toggle-label">关闭窗口时</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={!windowCloseBehavior.destroyWindowOnClose}
                  onClick={onToggleWindowClose}
                  disabled={windowCloseCtlLoading}
                  className={`startup-toggle${!windowCloseBehavior.destroyWindowOnClose ? " is-on" : ""}`}
                  title={
                    windowCloseBehavior.destroyWindowOnClose
                      ? "当前：关闭即销毁，再次打开为新建窗口。点击改为保留窗口。"
                      : "当前：关闭仅隐藏，再次打开为恢复。点击改为关闭即销毁。"
                  }
                >
                  <span className="startup-toggle-thumb" />
                </button>
                <span className="conversation-meta startup-toggle-status">
                  {windowCloseCtlLoading
                    ? "updating..."
                    : windowCloseBehavior.destroyWindowOnClose
                      ? "关闭即销毁（再次打开为新建）"
                      : "关闭仅隐藏（再次打开为恢复）"}
                </span>
              </div>
              <div className="startup-toggle-row">
                <span className="startup-toggle-label">应用图标</span>
                <select
                  className="app-icon-select"
                  value={appIcon.appIcon}
                  onChange={(e) => onSelectAppIcon(e.target.value)}
                  disabled={appIconCtlLoading || appIconOptions.length === 0}
                  title="切换任务栏/托盘与窗口上显示的图标"
                >
                  {appIconOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <span className="conversation-meta startup-toggle-status">
                  {appIconCtlLoading ? "updating..." : ""}
                </span>
              </div>
            </section>
          ) : null}

          {activeSection === "usage" ? (
            <section className="settings-section">
              <h4 className="settings-section-title">对话中的用量显示</h4>
              <p className="settings-section-desc">
                与 Web 端共用服务端偏好：是否在每条助手回复旁显示本段 token 与参考价；关闭后聊天区不再展示用量行，本页仍可查看汇总。
              </p>
              <div className="settings-checkbox-row">
                <label className="settings-checkbox-label">
                  <input
                    type="checkbox"
                    checked={showTokenUsageInChat}
                    onChange={(e) => onShowTokenUsageInChatChange(e.target.checked)}
                  />
                  <span>在对话中显示 token 用量</span>
                </label>
              </div>
              <h4 className="settings-section-title" style={{ marginTop: "1.25rem" }}>
                用量金额显示
              </h4>
              <p className="settings-section-desc">
                「参考价」以何种货币展示（人民币由美元按固定汇率换算，与 Web 一致）。
              </p>
              <div className="settings-checkbox-row settings-usage-currency-row">
                <label className="settings-checkbox-label">
                  <input
                    type="radio"
                    name="usage-currency-desktop"
                    checked={usageCurrencyDisplay === USAGE_CURRENCY_USD}
                    onChange={() => onUsageCurrencyDisplayChange(USAGE_CURRENCY_USD)}
                  />
                  <span>仅美元</span>
                </label>
                <label className="settings-checkbox-label">
                  <input
                    type="radio"
                    name="usage-currency-desktop"
                    checked={usageCurrencyDisplay === USAGE_CURRENCY_CNY}
                    onChange={() => onUsageCurrencyDisplayChange(USAGE_CURRENCY_CNY)}
                  />
                  <span>仅人民币</span>
                </label>
                <label className="settings-checkbox-label">
                  <input
                    type="radio"
                    name="usage-currency-desktop"
                    checked={usageCurrencyDisplay === USAGE_CURRENCY_BOTH}
                    onChange={() => onUsageCurrencyDisplayChange(USAGE_CURRENCY_BOTH)}
                  />
                  <span>美元 + 人民币</span>
                </label>
              </div>
              <h4 className="settings-section-title" style={{ marginTop: "1.25rem" }}>
                用量统计（参考）
              </h4>
              <button
                type="button"
                className="settings-refresh-usage"
                onClick={onRefreshUsageSummary}
                disabled={usageSummaryLoading}
              >
                {usageSummaryLoading ? "刷新中…" : "刷新"}
              </button>
              <div className="settings-usage-body">
                <UsageStatsPanel
                  usageCurrencyDisplay={usageCurrencyDisplay}
                  usageSummary={usageSummary}
                  loading={usageSummaryLoading}
                  error={usageSummaryError}
                  noteClassName="usage-stats-note"
                  sectionClassName="usage-stats-section"
                  labelClassName="usage-stats-label"
                  listClassName="usage-stats-list"
                  dailyClassName="usage-stats-daily"
                  monthClassName="usage-stats-month"
                  dateClassName="usage-stats-date"
                  numsClassName="usage-stats-nums"
                  mutedClassName="usage-stats-muted"
                  errClassName="usage-stats-err"
                />
              </div>
            </section>
          ) : null}

          {activeSection === "updates" ? (
            <section className="settings-section">
              <h4 className="settings-section-title">应用更新</h4>
              <div className="startup-toggle-row app-update-row">
                <span className="startup-toggle-label">当前版本</span>
                <span className="conversation-meta app-update-version">
                  {appVersion ? appVersion : "—"}
                </span>
                <button
                  type="button"
                  className="app-update-check-btn"
                  onClick={onCheckForUpdates}
                  disabled={updateStatus === "checking" || updateStatus === "downloading"}
                  title="检查是否有新版本"
                >
                  {updateStatus === "checking" ? "检查中…" : "检查更新"}
                </button>
                {updateStatus !== "idle" || updateError ? (
                  <span className="conversation-meta startup-toggle-status app-update-status">
                    {updateStatus === "checking" ? "正在检查…" : null}
                    {updateStatus === "up-to-date" ? "已是最新版" : null}
                    {updateStatus === "available"
                      ? `发现新版本 ${updateNewVersion}，正在下载…`
                      : null}
                    {updateStatus === "downloading"
                      ? `下载中 ${Math.round(updateProgress)}%`
                      : null}
                    {updateStatus === "downloaded" ? "新版本已就绪" : null}
                    {updateStatus === "error" && updateError ? updateError : null}
                  </span>
                ) : null}
                {updateStatus === "downloaded" ? (
                  <button
                    type="button"
                    className="app-update-install-btn"
                    onClick={onQuitAndInstall}
                    title="立即重启并安装新版本"
                  >
                    安装并重启
                  </button>
                ) : null}
              </div>
              <div className="version-history-section">
                <div className="version-history-header">
                  <button
                    type="button"
                    className="version-history-toggle"
                    onClick={() => {
                      const next = !versionHistoryExpanded;
                      onVersionHistoryExpandToggle(next);
                      if (next && versionHistory.length === 0) {
                        onLoadVersionHistory();
                      }
                    }}
                    title={versionHistoryExpanded ? "点击收起" : "点击展开"}
                  >
                    <span
                      className={`version-history-chevron${!versionHistoryExpanded ? " is-expanded" : ""}`}
                    />
                    <h5 className="version-history-title">
                      历史版本
                      {versionHistory.length > 0 ? ` (${versionHistory.length})` : ""}
                    </h5>
                  </button>
                  {versionHistoryExpanded ? (
                    <button
                      type="button"
                      className="version-history-refresh-btn"
                      onClick={onLoadVersionHistory}
                      disabled={versionHistoryLoading}
                      title="刷新列表"
                    >
                      <RefreshCw
                        size={16}
                        className={
                          versionHistoryLoading
                            ? "version-history-refresh-icon spinning"
                            : "version-history-refresh-icon"
                        }
                      />
                    </button>
                  ) : null}
                </div>
                {versionHistoryError ? (
                  <p className="error-message settings-error">{versionHistoryError}</p>
                ) : null}
                {versionHistoryExpanded ? (
                  <div className="version-history-list">
                    <div className="version-history-item is-current">
                      <div className="version-history-item-info">
                        <span className="version-history-version">
                          v{appVersion}
                          <span className="version-history-current-badge">当前</span>
                        </span>
                        <span className="version-history-meta">当前安装的版本</span>
                      </div>
                      <div className="version-history-item-actions" />
                      {changelogByVersion[appVersion] ? (
                        <div className="version-item-changelog">
                          <button
                            type="button"
                            className="version-changelog-toggle"
                            onClick={() =>
                              onExpandedChangelogVersionChange(
                                expandedChangelogVersion === appVersion ? null : appVersion,
                              )
                            }
                            title={
                              expandedChangelogVersion === appVersion ? "点击收起" : "点击展开"
                            }
                          >
                            <span className="version-changelog-chevron">
                              {expandedChangelogVersion === appVersion ? (
                                <ChevronDown size={16} />
                              ) : (
                                <ChevronRight size={16} />
                              )}
                            </span>
                            更新说明
                          </button>
                          {expandedChangelogVersion === appVersion ? (
                            <ul
                              className="changelog-changes"
                              onDoubleClick={() =>
                                onOpenWelcomeDialog(appVersion, true)
                              }
                              title="双击弹出更新说明弹窗"
                            >
                              {(changelogByVersion[appVersion].changes || []).map((line, i) => (
                                <li key={i} className="changelog-change-item">
                                  {line}
                                </li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                    {versionHistoryLoading && versionHistory.length === 0 ? (
                      <p className="settings-section-desc">加载中…</p>
                    ) : null}
                    {!versionHistoryLoading && versionHistory.length > 0
                      ? versionHistory
                          .filter((rel) => rel.version !== appVersion)
                          .map((rel) => {
                            const isDownloading = downloadingVersion === rel.version;
                            const entry = changelogByVersion[rel.version];
                            return (
                              <div
                                key={`${rel.version}-${rel.platform}`}
                                className="version-history-item"
                              >
                                <div className="version-history-item-info">
                                  <span className="version-history-version">
                                    v{rel.version}
                                  </span>
                                  <span className="version-history-meta">
                                    {rel.platform_label || rel.platform}
                                    {rel.uploaded_at
                                      ? ` · ${rel.uploaded_at.slice(0, 10)}`
                                      : ""}
                                    {rel.size
                                      ? ` · ${(rel.size / 1024 / 1024).toFixed(1)} MB`
                                      : ""}
                                  </span>
                                </div>
                                <div className="version-history-item-actions">
                                  {isDownloading ? (
                                    <span className="version-history-downloading">
                                      下载中 {downloadingPercent}%
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      className="version-history-install-btn"
                                      onClick={() =>
                                        onDownloadVersion(rel.version, rel.filename)
                                      }
                                      disabled={!!downloadingVersion}
                                      title={`下载并安装 v${rel.version}`}
                                    >
                                      安装此版本
                                    </button>
                                  )}
                                </div>
                                {entry ? (
                                  <div className="version-item-changelog">
                                    <button
                                      type="button"
                                      className="version-changelog-toggle"
                                      onClick={() =>
                                        onExpandedChangelogVersionChange(
                                          expandedChangelogVersion === rel.version
                                            ? null
                                            : rel.version,
                                        )
                                      }
                                      title={
                                        expandedChangelogVersion === rel.version
                                          ? "点击收起"
                                          : "点击展开"
                                      }
                                    >
                                      <span className="version-changelog-chevron">
                                        {expandedChangelogVersion === rel.version ? (
                                          <ChevronDown size={16} />
                                        ) : (
                                          <ChevronRight size={16} />
                                        )}
                                      </span>
                                      更新说明
                                    </button>
                                    {expandedChangelogVersion === rel.version ? (
                                      <ul
                                        className="changelog-changes"
                                        onDoubleClick={() =>
                                          onOpenWelcomeDialog(rel.version, true)
                                        }
                                        title="双击弹出更新说明弹窗"
                                      >
                                        {(entry.changes || []).map((line, i) => (
                                          <li key={i} className="changelog-change-item">
                                            {line}
                                          </li>
                                        ))}
                                      </ul>
                                    ) : null}
                                  </div>
                                ) : null}
                              </div>
                            );
                          })
                      : null}
                    {!versionHistoryLoading && versionHistory.length === 0 ? (
                      <p className="settings-section-desc">暂无已发布版本。</p>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}
