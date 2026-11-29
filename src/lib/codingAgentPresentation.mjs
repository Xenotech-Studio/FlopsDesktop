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

export function bridgeEligibilityHint(eligibility) {
  return {
    signed_out: "请先登录 Flops，再刷新配置以确认会员桥接资格。",
    ineligible: "当前 Flops 账号没有会员桥接资格，可选择本机配置或无配置。",
    unknown: "暂时无法确认会员资格，请确认 Flops 联网后刷新配置。",
  }[eligibility];
}

export function modeOptions(config, cliName = "此 CLI") {
  if (!config) return [];
  const options = config.supported_modes
    .filter(value => value === "local" || value === "direct")
    .map(value => ({ value, label: modeLabels[value] }));

  if (config.eligibility === "eligible") {
    let reason;
    if (!config.bridge_supported || !config.supported_modes.includes("member")) {
      const version = /^[0-9]{1,6}(?:\.[0-9]{1,6}){2}$/.test(config.cli_version) ? config.cli_version : null;
      reason = {
        cli_build: version
          ? `${cliName} ${version} 尚未经过会员桥接验证，暂不可选。`
          : `当前 ${cliName} 构建尚未经过会员桥接验证，暂不可选。`,
        platform: `${cliName} 在当前平台尚未开放会员桥接，可选择本机配置或无配置。`,
        agent_unsupported: `${cliName} 在当前平台尚无通过会员桥接验证的构建，可选择本机配置或无配置。`,
        transport: "当前 Core 缺少会员桥接所需的传输支持，可选择本机配置或无配置。",
        sandbox_unavailable: "当前 macOS 环境缺少会员桥接所需的系统沙箱，可选择本机配置或无配置。",
        cli_missing: `Core 未找到 ${cliName}。请检查安装及 Core 的 PATH，再刷新配置。`,
        cli_version_unavailable: `Core 未能读取 ${cliName} 版本。请确认 CLI 可正常运行后刷新配置。`,
      }[config.bridge_unsupported_reason] || "当前 Core 未报告具体的会员桥接禁用原因，请刷新配置。";
    } else if (config.bridge_state === "unconfigured") {
      reason = "会员桥接服务尚未配置，可选择本机配置或无配置。";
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
