import { isInternalTransportDescription, taskCapsuleLabel } from "../lib/taskCapsulePresentation.mjs";

/** inbox 快照只有任务 ID；备注需与 composer 一样从执行端 registry 查询。 */
export async function loadConversationHoverTasks(coreApi, conversationId, tasks) {
  if (!tasks.length || typeof coreApi?.localExecutorBgTasks !== "function") return tasks;
  const deviceIds = new Set(tasks.filter(task => task.kind !== "flops_conversation").map((task) => task.deviceId).filter(Boolean));
  // 重连快照没有设备信息，从在线执行端找回任务详情。
  if (tasks.some((task) => task.kind !== "flops_conversation" && !task.deviceId)) {
    try {
      const result = await coreApi.localExecutorDevices();
      for (const device of result?.devices || []) {
        if (device.online && device.device_id) deviceIds.add(device.device_id);
      }
    } catch { /* 离线时保留 inbox 已知信息。 */ }
  }
  const detailsByDevice = new Map();
  const devicesByTaskId = new Map();
  await Promise.all([...deviceIds].map(async (deviceId) => {
    try {
      const result = await coreApi.localExecutorBgTasks({ deviceId, runningOnly: true });
      const details = new Map();
      for (const task of result?.tasks || []) {
        if (String(task.conversation_id || "") !== String(conversationId) || !task.task_id) continue;
        const rawId = String(task.task_id);
        details.set(rawId, task);
        const devices = devicesByTaskId.get(rawId) || [];
        if (!devices.includes(deviceId)) devices.push(deviceId);
        devicesByTaskId.set(rawId, devices);
      }
      detailsByDevice.set(deviceId, details);
    } catch { /* 单个执行端不可用不影响其他设备。 */ }
  }));
  return tasks.map((task) => {
    if (task.kind === "flops_conversation") return task;
    const rawId = String(task.task_id || task.id);
    const matches = devicesByTaskId.get(rawId);
    const deviceId = task.deviceId || (matches?.length === 1 ? matches[0] : "");
    const detail = detailsByDevice.get(deviceId)?.get(rawId);
    const hasDetailText = Boolean(
      detail && (
        detail.kind === "subagent"
        || String(detail.title || "").trim()
        || String(detail.description || "").trim()
      ),
    );
    const fallbackDescription = isInternalTransportDescription(task.description)
      ? "Antigravity CLI"
      : task.description;
    return {
      ...task,
      description: hasDetailText ? taskCapsuleLabel(detail) : fallbackDescription,
      startedAt: detail?.started_at || task.startedAt,
    };
  });
}
