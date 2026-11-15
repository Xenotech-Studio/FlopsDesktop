// Network preference restart is cooperative and identity-bound. Never fall back
// to lock-file candidates, process-name scans, or terminating process groups.
async function stopVerifiedCore({ blockAutoStart, getIdentity, listeners, requestShutdown, waitForPidExit }) {
  blockAutoStart();
  const identity = await getIdentity();
  if (!Number.isInteger(identity?.pid) || identity.pid <= 0 || !identity.shutdown_token) {
    throw new Error('无法核实 Core 的安全关闭能力。请先手动退出并重新启动 Core 和桌面程序一次。');
  }
  const owners = listeners();
  if (owners.length !== 1 || owners[0] !== identity.pid) {
    throw new Error('Core 端口归属不明确，已取消重启。');
  }
  const result = await requestShutdown(identity);
  if (!result?.ok) throw new Error('Core 拒绝关闭，应用未重启。');
  if (!(await waitForPidExit(identity.pid, 30000))) {
    throw new Error('Core 尚未完成退出，应用未重启。请等待退出完成后手动重启应用。');
  }
  if (listeners().length || await getIdentity()) {
    throw new Error('Core 端口仍被占用，应用未重启；未停止其他进程。');
  }
  return { ok: true };
}
function createNetworkRestart({ stopCore, relaunch }) {
  let pending = null;
  return () => {
    if (pending) return pending;
    pending = (async () => {
      const result = await stopCore();
      if (!result?.ok) throw new Error('Core 停止失败，应用未重启。');
      await relaunch();
      return { ok: true };
    })();
    // Keep successful restart latched until this process exits; allow retry on failure.
    pending.catch(() => { pending = null; });
    return pending;
  };
}
module.exports = { stopVerifiedCore, createNetworkRestart };
