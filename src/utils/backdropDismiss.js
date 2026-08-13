/**
 * 弹窗遮罩「点击空白处关闭」的统一判定：起点（mousedown）必须落在遮罩本身。
 *
 * 只挂 onClick 会误关——在弹窗输入框里框选文字、鼠标拖出到遮罩上再松手时，
 * click 派发在 mousedown/mouseup 的最近公共祖先（= 遮罩）上，于是
 * `e.target === e.currentTarget` 与「真的点了遮罩」完全同形，光看 click 分不出来。
 * 故用 mousedown 记起点、click 时要求起点与落点都是遮罩本身才关。
 *
 * mousedown 走 capture：弹窗卡片常带 stopPropagation，冒泡阶段收不到卡片内的按下，
 * 会漏记起点、留下上一手势的陈旧标记。capture 在遮罩上先于任何后代触发，不受影响。
 *
 * 用法：<div className="xxx-backdrop" {...backdropDismiss(onClose)} />
 * 返回的 onClick 已按 target 判定，弹窗卡片上的 stopPropagation 不再必需（留着也无妨）。
 */

/** 当前手势的起点遮罩节点（同一时刻只可能有一个 mousedown 手势，故模块级即可） */
let armedBackdrop = null;

export function backdropDismiss(onDismiss) {
  return {
    onMouseDownCapture: (e) => {
      armedBackdrop = e.target === e.currentTarget ? e.currentTarget : null;
    },
    onClick: (e) => {
      const hit = armedBackdrop === e.currentTarget && e.target === e.currentTarget;
      armedBackdrop = null;
      if (hit) onDismiss?.(e);
    },
  };
}

export default backdropDismiss;
