import React, { forwardRef } from "react";
import "./SlideToLock.css";

/**
 * iPhone 锁屏式「滑动锁定」轨道——受控 / 纯展示版。
 * 现由 composer 的麦克风按钮长按后驱动：轨道自麦克风向左展开，麦克风按钮持有指针捕获，其
 * pointermove 直接换算成 thumbX（向左位移，像素）传入本组件；越过 LOCK_RATIO 由外层触发锁定
 * （见 DesktopChatComposerPill 的 finishSlideLock → localDictationStore.lockDictation）。
 *
 * 布局（无文字）：[○ 圆形滑块=麦克风] ‹‹‹ [🔒 目的地锁]。滑块停在右端（麦克风上），向左滑向左端
 * 的锁图标；到达即锁定。本组件不自持指针逻辑，只按 props 渲染滑块位置 / 琥珀轨迹 / 锁定闪光；
 * 外层需读轨道实际宽度换算最大行程，故 forwardRef 暴露根元素。
 */

export const STL_THUMB_SIZE = 32; // 滑块直径，与麦克风按钮 / CSS 对齐
export const STL_TRACK_PAD = 3; // 轨道内边距，与 CSS 对齐
export const STL_LOCK_RATIO = 0.82; // 拖到行程 82% 判定锁定

const LOCK_SVG = (
  <>
    <rect x="5" y="10.5" width="14" height="9.5" rx="2.2" stroke="currentColor" strokeWidth="1.7" />
    <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </>
);

const SlideToLock = forwardRef(function SlideToLock(
  { thumbX = 0, max = 0, dragging = false, locked = false, label = "滑动锁定" },
  ref,
) {
  const pct = max > 0 ? Math.min(1, thumbX / max) : 0;
  return (
    <div
      ref={ref}
      className={`slide-to-lock${locked ? " is-locked" : ""}${dragging ? " is-dragging" : ""}`}
      role="slider"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={locked ? 100 : Math.round(pct * 100)}
    >
      {/* 滑块划过（自右向左）留下的琥珀轨迹：右锚、与滑块右端对齐，向左随位移增长（起点时恰被滑块盖住） */}
      <div className="slide-to-lock__fill" style={{ width: `${STL_THUMB_SIZE + thumbX}px` }} />
      {/* 目的地：轨道左端的锁图标，越接近越亮，扣合即锁定 */}
      <span
        className="slide-to-lock__target"
        aria-hidden="true"
        style={{ opacity: locked ? 1 : 0.5 + pct * 0.5 }}
      >
        <svg viewBox="0 0 24 24" fill="none" className="slide-to-lock__target-icon" aria-hidden="true">
          {LOCK_SVG}
        </svg>
      </span>
      {/* 中间的向左箭头：指向锁，随进度淡出 */}
      <span className="slide-to-lock__chevrons" aria-hidden="true" style={{ opacity: 1 - pct }}>
        ‹‹‹
      </span>
      {/* 圆形滑块：停在右端（麦克风位置），向左平移；拖动中显麦克风，锁定后显锁 */}
      <span
        className="slide-to-lock__thumb"
        style={{ transform: `translateX(${-thumbX}px)` }}
        aria-hidden="true"
      >
        {locked ? (
          <svg viewBox="0 0 24 24" fill="none" className="slide-to-lock__thumb-icon" aria-hidden="true">
            {LOCK_SVG}
          </svg>
        ) : (
          <svg viewBox="0 0 24 24" fill="none" className="slide-to-lock__thumb-icon" aria-hidden="true">
            <rect x="9" y="3" width="6" height="11" rx="3" stroke="currentColor" strokeWidth="1.6" />
            <path
              d="M5.5 11.5a6.5 6.5 0 0 0 13 0"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
            <path d="M12 18v3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        )}
      </span>
    </div>
  );
});

export default SlideToLock;
