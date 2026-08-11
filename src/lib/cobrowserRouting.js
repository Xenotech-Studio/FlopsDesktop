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
 *   0. 用户手动切换的查看目标（点设备分组行）——视图层的显式选择。
 *   1. **本机优先**：本机具备 executor.browser 就留在本机（人就在这台机器前，且是原生快路径）。
 *   2. 本机托管不了（网页版等）才看窗口的物理位置：指向持有该对话窗口的远端执行端。
 *   3. 都不成立 → 纯路由镜像：唯一在线 > 唯一注册 > 不明确降级。
 *
 * **不消费 agent 的会话默认执行端**（session_default_device_id）：那是「工具在哪跑」，
 * 不是「人要看哪台」。混用两者曾让一次旧绑定把用户在本机的操作全部推到另一台机器上。
 *
 * @returns {{targetId, targetName, targetOnline, targetHasBrowser, ambiguous, reason}}
 */
export function deriveBrowserTarget({
  devices = [],
  windowsByExecutor = new Map(),
  localDeviceId = "",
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

  // 1) ~~对话显式绑定~~ —— **已移除，刻意的**。
  //
  // 这里曾经读 session_default_device_id（agent 工具 select_default_executor_for_current_session
  // 写的会话默认执行端），并让它压过下面的本机优先。后果：某次 agent 为了跑命令把默认执行端设成
  // 了另一台机器，一个月后用户在本机点「＋」，窗口却开到了那台机器上 —— 而这个绑定用户看不见、
  // 也没有任何入口能清除。
  //
  // 根子是概念错位：session_default_device_id 的语义是「**agent 的 local_* 工具在哪台执行**」，
  // 不是「**人要看哪台机器的浏览器画面**」。把前者当后者用，就是又一次把「归属/路由」当成了「视图」。
  //
  // 现在两边分开：
  //   - 数据层（工具）：浏览器工具必须显式带 device_id，连会话默认都不吃
  //     （server.py::_execute_via_executor + tools/executor_target.py）；
  //   - 视图层（这里）：默认本机优先，其余由用户在设备行手动选。
  // agent 在远端开的窗口不会因此看不见 —— 它们作为窗口记录出现在设备分组行里，点一下就过去。

  // 2) **本机优先**：本机能托管浏览器，就留在本机 —— 哪怕这个对话的窗口此刻都在别的机器上。
  //
  //    早先这里是「窗口在哪就看哪」：本机 0 个窗口、远端有 1 个陈旧记录，视图就整个被推到远端。
  //    人明明坐在本机前，浏览体验却走 5fps 的 JPEG 中继；更糟的是 `+` 新建跟随视图，于是新窗口
  //    又落在远端 → 远端记录只增不减 → 判定永远指向远端，**用光标点不回来**（唯一出口是设备行
  //    的「本机」芯片，很不显眼）。这是个自增强回路。
  //
  //    当初之所以要「窗口在哪看哪」，是为修「isCross=false 却在本机标签条里混进远端窗口」的
  //    自相矛盾态。而那个矛盾后来已被**两层结构**（设备分组行 + 标签条只列当前设备）从根上消除：
  //    远端窗口有自己的分组位置，点一下就过去。所以这条规则的激进程度已无必要。
  const devicesKnown = (devices || []).length > 0;
  const localDev = localDeviceId ? byId.get(localDeviceId) : null;
  // 能否托管的判据来自执行端能力上报（cocoderListDevices → capabilities 含 executor.browser，
  // 由 runtime_service 的 browser_bridge_available() 决定，只有跑在 FlopsDesktop 外壳里才有）。
  // 设备表尚未拉回时（首帧）先乐观认为本机可托管：桌面端几乎总是如此，且这样不会在加载完成后
  // 发生 target 翻转 —— 翻转会连带触发一次清空 + conversation.activate，白跑一趟。
  const localCanHost = localDeviceId ? (devicesKnown ? !!(localDev && hasBrowser(localDev)) : true) : false;
  // [TEMP 调试] 定位「加号仍落在远端」：把本机优先判定的每个输入都摊开。排查完请删。
  try {
    console.log("[cobrowser-debug] deriveBrowserTarget", {
      localDeviceId: localDeviceId || "(空!)",
      viewTargetOverride: viewTargetOverride || "(无)",
      devicesKnown,
      devicesCount: (devices || []).length,
      devices: (devices || []).map((d) => ({
        id: d.deviceId,
        name: d.name,
        online: d.online,
        hasBrowser: Array.isArray(d?.capabilities) && d.capabilities.includes("executor.browser"),
      })),
      localDevFound: !!localDev,
      localDevHasBrowser: localDev ? hasBrowser(localDev) : null,
      windowsByExecutor: Array.from(windowsByExecutor.entries()).map(([eid, v]) => ({ eid, count: v.count })),
      "=> localCanHost": localCanHost,
    });
  } catch (_e) {}
  if (localCanHost) {
    return localDev
      ? mk(localDev, false, "local-preferred")
      : {
          targetId: localDeviceId,
          targetName: "",
          targetOnline: true,
          targetHasBrowser: true,
          ambiguous: false,
          reason: "local-preferred-pending",
        };
  }

  // 本机托管不了（未注册为执行端 / 没有 executor.browser，如网页版）→ 才看窗口在哪台机器上。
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
  // select_default_executor，不会静默选一台，UI 同样不猜。
  //
  // 注意能走到这里必然意味着**本机托管不了**（能托管的话第 2 条已经返回本机了），所以不必再判
  // 「本机是不是浏览器执行端」——那个条件在此恒为 false。只剩一台在线浏览器执行端时指向它，
  // 否则停在本机（此时本机没有浏览器能力，UI 会走第八节的「当前环境不支持内建浏览器」降级）。
  const browserDevs = online.filter(hasBrowser);
  if (browserDevs.length !== 1) {
    return {
      targetId: localDeviceId,
      targetName: "",
      targetOnline: true,
      targetHasBrowser: false,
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
