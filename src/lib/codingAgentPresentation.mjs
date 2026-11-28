export const modeLabels = {
  member: "会员桥接",
  local: "本机配置",
  direct: "直连",
  legacy: "现有配置（兼容模式）",
};

export function modeOptions(config) {
  if (!config) return [];
  const options = config.supported_modes.map(value => ({ value, label: modeLabels[value], disabled: false }));
  if (!options.some(item => item.value === config.configured_mode)) {
    options.unshift({ value: config.configured_mode, label: modeLabels[config.configured_mode], disabled: true });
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
