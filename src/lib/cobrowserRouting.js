/**
 * Cobrowser：这一列显示/驱动**哪一台执行端**的浏览器。
 *
 * 抽成纯函数是因为这段判定出过一次自相矛盾的 bug，值得能被单独验证：
 * 曾经的实现在「多台在线且本对话未绑定」时，只要本机具备浏览器能力就把目标钉在本机，
 * 完全不看该对话的窗口实际在哪台机器。于是出现 isCross=false（自认同机、显示本机原生浏览器）
 * 而标签条里却混着另一台机器的窗口并标成「影子·远端」——「驱动哪台」（单数判定）与
 * 「窗口在哪台」（复数事实）用了两个不同的事实源，必然打架。
 *
 * 现在两者都由**窗口的物理位置**这一个事实源决定。
 */

/** 该对话的窗口按执行端分布：executorId → {count, lastAt}。这是「浏览器物理上在哪」的事实。 */
export function groupWindowsByExecutor(serverWindows) {
  const m = new Map();
  for (const w of serverWindows || []) {
    const eid = String(w?.executor_id || "").trim();
    if (!eid) continue;
    const cur = m.get(eid) || { count: 0, lastAt: 0 };
    cur.count += 1;
    cur.lastAt = Math.max(cur.lastAt, Number(w?.updated_at || 0));
    m.set(eid, cur);
  }
  return m;
}

const hasBrowser = (d) => Array.isArray(d?.capabilities) && d.capabilities.includes("executor.browser");

/**
 * 判据优先级（越靠前越权威）：
 *   0. 用户手动切换的查看目标（点了「影子·远端」标签）——视图层的显式选择。
 *   1. 对话显式绑定的执行端（session_default_device_id…）——与 agent 侧 local_* 路由一致。
 *   2. **该对话的窗口实际在哪台执行端**：本机有窗口 → 本机（原生快路径，零传输，人就在这台机器前）；
 *      否则指向持有窗口的远端执行端（多台时取最近活跃的）→ 走中继。
 *   3. 无任何窗口记录时才回到纯路由镜像：唯一在线 > 唯一注册 > 不明确降级。
 *
 * @returns {{targetId, targetName, targetOnline, targetHasBrowser, ambiguous, reason}}
 */
export function deriveBrowserTarget({
  devices = [],
  windowsByExecutor = new Map(),
  localDeviceId = "",
  boundDeviceId = "",
  viewTargetOverride = "",
} = {}) {
  const byId = new Map((devices || []).map((d) => [d.deviceId, d]));
  const online = (devices || []).filter((d) => d.online);
  const mk = (dev, ambiguous, reason) => ({
    targetId: dev.deviceId,
    targetName: dev.name || dev.deviceId,
    targetOnline: !!dev.online,
    targetHasBrowser: hasBrowser(dev),
    ambiguous,
    reason,
  });

  // 0) 用户显式切换的查看目标。**不在注册表里也要尊重**（本机 core 未注册、远端已注销等）：
  //    静默忽略会让「点了本机没反应」——自动判定会因为「本机没有该对话的窗口」立刻把目标推回远端。
  const ov = String(viewTargetOverride || "").trim();
  if (ov) {
    if (byId.has(ov)) return mk(byId.get(ov), false, "user-switch");
    const isLocal = ov === localDeviceId;
    return {
      targetId: ov,
      targetName: isLocal ? "" : ov,
      targetOnline: false,
      // 本机时 isCross 恒 false（targetId === localDeviceId），此值不影响判定。
      targetHasBrowser: !isLocal,
      ambiguous: false,
      reason: "user-switch-unknown",
    };
  }

  // 1) 对话显式绑定
  const bound = String(boundDeviceId || "").trim();
  if (bound && byId.has(bound)) return mk(byId.get(bound), false, "bound");

  // 2) 窗口的物理位置
  if (localDeviceId && (windowsByExecutor.get(localDeviceId)?.count || 0) > 0) {
    const d = byId.get(localDeviceId);
    return d
      ? mk(d, false, "local-windows")
      : {
          targetId: localDeviceId,
          targetName: "",
          targetOnline: true,
          targetHasBrowser: true,
          ambiguous: false,
          reason: "local-windows",
        };
  }
  const remoteHolders = Array.from(windowsByExecutor.entries())
    .filter(([eid]) => eid && eid !== localDeviceId)
    .sort((a, b) => b[1].lastAt - a[1].lastAt || b[1].count - a[1].count);
  if (remoteHolders.length) {
    const [eid] = remoteHolders[0];
    const d = byId.get(eid);
    // 持有过该对话窗口 = 它确实是浏览器执行端（哪怕此刻已离线或未上报能力），据此判跨机；
    // 在线与否交给 targetOnline 驱动离线提示——不要因为离线就退回「同机」这个错误结论。
    return d
      ? { ...mk(d, remoteHolders.length > 1, "remote-windows"), targetHasBrowser: true }
      : {
          targetId: eid,
          targetName: eid,
          targetOnline: false,
          targetHasBrowser: true,
          ambiguous: remoteHolders.length > 1,
          reason: "remote-windows-unknown",
        };
  }

  // 3) 无窗口记录 → 纯路由镜像
  if (online.length === 1) return mk(online[0], false, "single-online");
  if ((devices || []).length === 1) return mk(devices[0], false, "single-registered");

  // 不明确（多台在线、未绑定、且该对话还没有任何窗口）：agent 侧此时也会要求先
  // select_default_executor，不会静默选一台。UI 同样不猜：本机有浏览器能力就留在本机
  // （用户仍可手动浏览，开出来的窗口会立刻让第 2 条命中本机）；否则指向唯一的在线浏览器执行端。
  const browserDevs = online.filter(hasBrowser);
  const localIsBrowser = !!localDeviceId && browserDevs.some((d) => d.deviceId === localDeviceId);
  if (localIsBrowser || browserDevs.length !== 1) {
    return {
      targetId: localDeviceId,
      targetName: "",
      targetOnline: true,
      targetHasBrowser: localIsBrowser,
      ambiguous: true,
      reason: "ambiguous-local",
    };
  }
  return { ...mk(browserDevs[0], true, "ambiguous-single-remote"), targetHasBrowser: true };
}

/** 跨机 = 目标执行端不是本机。目标既然是「持有该对话窗口的那台机器」，这个布尔就如实反映
 *  浏览器的物理位置：窗口在别的机器上 → true（走中继）；窗口在本机 → false（原生直连）。 */
export function isCrossTarget(routing, localDeviceId) {
  const tid = routing?.targetId || "";
  return !!tid && !!localDeviceId && tid !== localDeviceId && !!routing?.targetHasBrowser;
}
