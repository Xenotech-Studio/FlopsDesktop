export const modeLabels = {
  member: "会员桥接",
  local: "本机配置",
  direct: "无配置",
  legacy: "现有配置（兼容模式）",
};

export function currentProxyMode(config) {
  const mode = config?.configured_mode === "legacy" ? config.display_mode : config?.configured_mode;
  return mode === "member" || mode === "local" || mode === "direct" ? mode : "";
}

export function modeOptions(config) {
  if (!config) return [];
  const options = config.supported_modes
    .filter(value => value === "local" || value === "direct")
    .map(value => ({ value, label: modeLabels[value] }));

  if (config.eligibility === "eligible") {
    let reason;
    if (!config.bridge_supported || !config.supported_modes.includes("member")) {
      reason = {
        platform: "此 Agent 在当前平台尚未开放会员桥接。",
        transport: "当前 Core 缺少会员桥接所需的传输支持。",
        cli_missing: "Core 未找到可用的 AGY CLI。",
      }[config.bridge_unsupported_reason] || "此 CLI 版本尚未验证会员桥接。";
    } else if (config.bridge_state === "unconfigured") {
      reason = "会员桥接服务尚未配置。";
    }
    options.unshift({ value: "member", label: modeLabels.member, disabled: Boolean(reason), reason });
  }
  return options;
}

export function configRequest(config, mode, input, acceptedReplacement) {
  return {
    mode,
    proxy_url: mode === "local" ? input.trim() : undefined,
    expected_revision: config.revision,
    accept_replace_http_proxy_keys: acceptedReplacement,
  };
}
