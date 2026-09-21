/** Agent 读取可按请求取消；request_id 仅供桌面 IPC 使用，不发往服务端。 */
function createAgentReadRequests(requestRuntime) {
  const pending = new Map();
  const keyFor = (event, payload) => `${event.sender.id}:${payload?.request_id || ""}`;
  return {
    async read(event, payload, path) {
      if (!payload?.request_id) return requestRuntime(path);
      const key = keyFor(event, payload);
      const controller = new AbortController();
      const abort = () => controller.abort();
      pending.set(key, controller);
      event.sender.once("destroyed", abort);
      try {
        return await requestRuntime(path, { signal: controller.signal });
      } finally {
        pending.delete(key);
        event.sender.removeListener("destroyed", abort);
      }
    },
    cancel(event, payload) {
      pending.get(keyFor(event, payload))?.abort();
      return { ok: true };
    },
  };
}
module.exports = { createAgentReadRequests };
