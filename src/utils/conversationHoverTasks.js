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
  const details = new Map();
  await Promise.all([...deviceIds].map(async (deviceId) => {
    try {
      const result = await coreApi.localExecutorBgTasks({ deviceId, runningOnly: true });
      for (const task of result?.tasks || []) {
        if (String(task.conversation_id || "") === String(conversationId)) {
          details.set(String(task.task_id), task);
        }
      }
    } catch { /* 单个执行端不可用不影响其他设备。 */ }
  }));
  return tasks.map((task) => {
    const detail = details.get(task.id);
    return {
      ...task,
      description: String(detail?.description || "").trim() || task.description,
      startedAt: detail?.started_at || task.startedAt,
    };
  });
}
