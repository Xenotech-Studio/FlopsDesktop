export const DEFAULT_SERVER_URL = "http://flops.xenotech.studio/";
export const LAST_LAUNCHED_VERSION_KEY = "flops-desktop-last-launched-version";

export const ALLOWLIST_PROVIDER_ORDER = [
  "OpenRouter",
  "MiniMax",
  "DashScope（Qwen 直连）",
  "BoundlessAI",
  "Flops Resource Node",
  "其他",
];

/** 执行端 capability 与友好名称（与 runtime 上报一致） */
export const EXECUTOR_CAPABILITY_LABELS = {
  "executor.command.exec": "执行命令",
  "executor.files.list": "列出文件",
  "executor.files.read": "读取文件",
  "executor.project.run_summary": "项目运行摘要",
  "executor.cursor.agent": "Cursor Agent",
};

export function getExecutorCapabilityLabel(cap) {
  return EXECUTOR_CAPABILITY_LABELS[cap] || cap;
}
