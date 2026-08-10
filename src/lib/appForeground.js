/**
 * 「应用回到前台 / 系统唤醒」统一信号源。
 *
 * 所有长连都是两段：renderer → 本地 Core（loopback）→ flops server。App 退到后台、机器休眠、
 * 网络切换时死掉的是**后一段**，而前一段的 loopback 连接依旧「健康」：读不到任何数据，也永远
 * 等不到 EOF。于是页面停在一个静默的死连接上——不报错、不重连、也收不到新消息（正是「退到后台
 * 再回来，这个对话就不动了，必须退回首页重进」的根因）。半开连接没法靠 socket 事件发现，只能
 * 在「刚才可能断过」的时刻主动重建，这里就是那个时刻的唯一定义处。
 *
 * 归一四类信号：
 *  - window focus：应用被切回前台（最常见）
 *  - visibilitychange → visible：窗口从最小化 / 被完全遮挡恢复
 *  - online：网络回来了
 *  - 主进程 powerMonitor 转发的 resume / unlock-screen：合盖唤醒、锁屏解锁。这条尤其重要——
 *    睡醒时窗口可能压根没失焦过，只有主进程知道刚才睡过。
 *
 * 在两个应用间快速点来点去不该触发重连，故设了 MIN_AWAY_MS 门槛；系统唤醒 / 网络恢复这类
 * 「明确断过」的信号不受门槛约束。
 */

/**
 * 离开不足这么久视作「只是点了下别处」，不当作回到前台。
 *
 * 门槛不能小：inbox SSE 每重连一次，服务端都要把该用户所有会话批量读一遍算 inbox_snapshot
 * （server.py 里明确点名这是会卡 worker 的重活）。而真要断连也不会在一分钟内发生——短暂切走
 * 时 socket 还好好的。两边取平衡：一分钟以上才认。
 */
const MIN_AWAY_MS = 60000;

const handlers = new Set();
let installed = false;
/** 进入后台的时刻（ms）；0 表示当前就在前台 */
let awaySince = 0;
/** 每派发一次前台信号 +1。后台 tab 可用它判断「我睡过头了，欠一次对齐」 */
let epoch = 0;

function markBackground() {
  if (!awaySince) awaySince = Date.now();
}

function markForeground(reason, ignoreThreshold) {
  const awayMs = awaySince ? Date.now() - awaySince : 0;
  awaySince = 0;
  if (!ignoreThreshold && awayMs < MIN_AWAY_MS) return;
  epoch += 1;
  const payload = { awayMs, reason, epoch };
  handlers.forEach((handler) => {
    try {
      handler(payload);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[appForeground] handler threw:", e);
    }
  });
}

function install() {
  if (installed || typeof window === "undefined" || typeof document === "undefined") return;
  installed = true;
  if (document.visibilityState === "hidden") markBackground();
  window.addEventListener("blur", markBackground);
  window.addEventListener("focus", () => markForeground("focus", false));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") markBackground();
    else markForeground("visible", false);
  });
  window.addEventListener("online", () => markForeground("online", true));
  try {
    window.flopsCore?.onSystemResume?.((data) =>
      markForeground(String(data?.reason || "system-resume"), true),
    );
  } catch (_e) {
    /* 老 preload 没有这条通道：退化为只靠 focus / visibility，功能不缺，只是睡醒不失焦时晚一拍 */
  }
}

/** 当前前台信号计数。与自己记下的值不等 = 期间发生过「回到前台」，欠一次重连/对齐。 */
export function getForegroundEpoch() {
  return epoch;
}

/**
 * 订阅「回到前台 / 系统唤醒」。handler 收到 { awayMs, reason, epoch }。
 * @returns {() => void} 取消订阅
 */
export function subscribeAppForeground(handler) {
  if (typeof handler !== "function") return () => {};
  install();
  handlers.add(handler);
  return () => {
    handlers.delete(handler);
  };
}
