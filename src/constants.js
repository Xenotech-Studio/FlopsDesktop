/** 桌面客户端登录与 API 默认网关（固定生产环境） */
export const DEFAULT_SERVER_URL = "https://flops.xenotech.studio";
export const LAST_LAUNCHED_VERSION_KEY = "flops-desktop-last-launched-version";

/** 执行端 capability 与友好名称（与 runtime 上报一致） */
export const EXECUTOR_CAPABILITY_LABELS = {
  "executor.command.exec": "执行命令",
  "executor.files.list": "列出文件",
  "executor.files.read": "读取文件",
  "executor.project.run_summary": "项目运行摘要",
  "executor.task.list": "后台任务列表",
  "executor.task.stop": "停止后台任务",
  "executor.task.wait": "等待后台任务",
  "executor.task.detail": "后台任务详情",
  "executor.cursor.agent": "Cursor Agent",
};

export function getExecutorCapabilityLabel(cap) {
  return EXECUTOR_CAPABILITY_LABELS[cap] || cap;
}

/** 与 index.js 中 `coreApi.runtimeInfo` 轮询间隔一致（Executor 卡片提示用） */
export const RUNTIME_INFO_POLL_INTERVAL_MS = 8000;
