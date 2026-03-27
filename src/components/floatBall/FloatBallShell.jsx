import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  createInitialFloatBallInteraction,
  mergeFloatBallPhysics,
  recomputeDerivedInteractionFields,
} from "./floatBallInteractionState.js";
import "./floatBallHitSurface.css";

const DEFAULT_CLICK_MAX_MS = 450;
const DEFAULT_LONG_PRESS_MS = 160;
const DOUBLE_TAP_MAX_MS = 150;
const DOUBLE_TAP_MAX_PX = 28;
/** 晚于双击时间窗 1ms 再认定单击，避免与第二次点击同一时刻与 setTimeout 抢顺序 */
const SINGLE_TAP_DEFER_MS = DOUBLE_TAP_MAX_MS + 1;
const DRAG_IDLE_DECAY_FRAME = 0.78;
const DRAG_IDLE_DEADZONE = 0.03;

/**
 * 悬浮球「外壳」：命中区、指针捕获、拖动位移、双击判定、交互状态聚合。
 * 外观由 children(interaction) 决定，与主进程通过 onTap（双次轻点）/ onSingleTap（单击，延后触发）/ onMoveBy 通信。
 *
 * @param {object} props
 * @param {(interaction: import('./floatBallInteractionState.js').FloatBallInteractionState) => React.ReactNode} props.children
 * @param {() => void} props.onTap 连续两次轻点（时间/位移窗口内）时触发，用于打开主界面等
 * @param {() => void} [props.onSingleTap] 指针单次轻点：在双次判定时间窗结束且未命中第二次时触发（键盘不触发）
 * @param {(dx: number, dy: number) => void} props.onMoveBy
 * @param {string} [props.ariaLabel]
 * @param {string} [props.className]
 * @param {string} [props.hitClassName]
 * @param {number} [props.clickMaxMs]
 * @param {number} [props.longPressMs]
 * @param {Partial<typeof import('./floatBallInteractionState.js').FLOAT_BALL_PHYSICS_DEFAULT>} [props.physics]
 */
export default function FloatBallShell({
  children,
  onTap,
  onSingleTap,
  onMoveBy,
  ariaLabel = "悬浮球",
  className = "",
  hitClassName = "float-ball-hit",
  clickMaxMs = DEFAULT_CLICK_MAX_MS,
  longPressMs = DEFAULT_LONG_PRESS_MS,
  physics: physicsPartial,
}) {
  const physics = useRef(mergeFloatBallPhysics(physicsPartial));
  physics.current = mergeFloatBallPhysics(physicsPartial);

  const ixRef = useRef(createInitialFloatBallInteraction());
  const [interaction, setInteraction] = useState(() => {
    const ix = createInitialFloatBallInteraction();
    recomputeDerivedInteractionFields(ix, physics.current);
    return ix;
  });

  const dragRef = useRef({
    active: false,
    pointerId: null,
    startTime: 0,
    didDrag: false,
    longPressTriggered: false,
    lastMoveAt: 0,
  });
  const dragSettleRafRef = useRef(0);
  const longPressTimerRef = useRef(0);

  const lastClientRef = useRef({ x: null, y: null });
  /** @type {React.MutableRefObject<{ time: number; x: number; y: number } | null>} */
  const doubleTapRef = useRef(null);
  const singleTapDeferTimerRef = useRef(0);

  const clearSingleTapDeferTimer = useCallback(() => {
    if (singleTapDeferTimerRef.current) {
      clearTimeout(singleTapDeferTimerRef.current);
      singleTapDeferTimerRef.current = 0;
    }
  }, []);

  const applyPointerTap = useCallback(
    (clientX, clientY) => {
      const now = Date.now();
      const prev = doubleTapRef.current;
      if (prev && now - prev.time <= DOUBLE_TAP_MAX_MS) {
        const dist = Math.hypot(clientX - prev.x, clientY - prev.y);
        if (dist <= DOUBLE_TAP_MAX_PX) {
          doubleTapRef.current = null;
          clearSingleTapDeferTimer();
          onTap();
          return;
        }
      }
      clearSingleTapDeferTimer();
      doubleTapRef.current = { time: now, x: clientX, y: clientY };
      if (typeof onSingleTap === "function") {
        singleTapDeferTimerRef.current = window.setTimeout(() => {
          singleTapDeferTimerRef.current = 0;
          doubleTapRef.current = null;
          onSingleTap();
        }, SINGLE_TAP_DEFER_MS);
      }
    },
    [onTap, onSingleTap, clearSingleTapDeferTimer],
  );

  /** 无障碍：仅双次 Enter/Space 打开主界面，避免误触旁侧面板 */
  const applyKeyboardDoubleTapOnly = useCallback(() => {
    clearSingleTapDeferTimer();
    const now = Date.now();
    const prev = doubleTapRef.current;
    if (prev && now - prev.time <= DOUBLE_TAP_MAX_MS) {
      doubleTapRef.current = null;
      onTap();
      return;
    }
    doubleTapRef.current = { time: now, x: 0, y: 0 };
  }, [onTap, clearSingleTapDeferTimer]);

  const publish = useCallback(() => {
    const ix = ixRef.current;
    recomputeDerivedInteractionFields(ix, physics.current);
    setInteraction({ ...ix });
  }, []);

  const stopDragSettleLoop = useCallback(() => {
    if (dragSettleRafRef.current) {
      cancelAnimationFrame(dragSettleRafRef.current);
      dragSettleRafRef.current = 0;
    }
  }, []);

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = 0;
    }
  }, []);

  const ensureDragSettleLoop = useCallback(() => {
    if (dragSettleRafRef.current) return;
    const tick = () => {
      const d = dragRef.current;
      if (!d.active) {
        dragSettleRafRef.current = 0;
        return;
      }
      const ix = ixRef.current;
      const idleForMs = Date.now() - d.lastMoveAt;
      // 按住但停止移动时，持续衰减拖拽速度，让视觉渐回静息。
      if (idleForMs > 24) {
        ix.velocityX *= DRAG_IDLE_DECAY_FRAME;
        ix.velocityY *= DRAG_IDLE_DECAY_FRAME;
        if (Math.abs(ix.velocityX) < DRAG_IDLE_DEADZONE) ix.velocityX = 0;
        if (Math.abs(ix.velocityY) < DRAG_IDLE_DEADZONE) ix.velocityY = 0;
        publish();
      }
      dragSettleRafRef.current = requestAnimationFrame(tick);
    };
    dragSettleRafRef.current = requestAnimationFrame(tick);
  }, [publish]);

  const onPointerEnter = useCallback(() => {
    ixRef.current.isHovered = true;
    lastClientRef.current = { x: null, y: null };
    publish();
  }, [publish]);

  const onPointerLeave = useCallback(() => {
    ixRef.current.isHovered = false;
    ixRef.current.hoverVelocityX = 0;
    ixRef.current.hoverVelocityY = 0;
    lastClientRef.current = { x: null, y: null };
    publish();
  }, [publish]);

  const onPointerDown = useCallback(
    (e) => {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      const ix = ixRef.current;
      ix.isPressed = true;
      ix.isDragging = false;
      ix.lastFrameDx = 0;
      ix.lastFrameDy = 0;
      dragRef.current = {
        active: true,
        pointerId: e.pointerId,
        startTime: Date.now(),
        didDrag: false,
        longPressTriggered: false,
        lastMoveAt: Date.now(),
      };
      clearLongPressTimer();
      // 长按即进入抓取态：即使没有发生位移，也应切到 dragging visual。
      longPressTimerRef.current = setTimeout(() => {
        const d = dragRef.current;
        if (!d.active || d.pointerId !== e.pointerId) return;
        d.longPressTriggered = true;
        const cur = ixRef.current;
        cur.isDragging = true;
        publish();
      }, Math.max(0, Number(longPressMs) || 0));
      ensureDragSettleLoop();
      publish();
    },
    [clearLongPressTimer, ensureDragSettleLoop, longPressMs, publish],
  );

  const onPointerMove = useCallback(
    (e) => {
      const ix = ixRef.current;
      const ph = physics.current;
      const d = dragRef.current;

      if (ix.isHovered && !ix.isPressed) {
        const prev = lastClientRef.current;
        if (prev.x != null && prev.y != null) {
          const rdx = e.clientX - prev.x;
          const rdy = e.clientY - prev.y;
          const a = ph.hoverVelocitySmooth;
          ix.hoverVelocityX = ix.hoverVelocityX * a + rdx * (1 - a);
          ix.hoverVelocityY = ix.hoverVelocityY * a + rdy * (1 - a);
        }
        lastClientRef.current = { x: e.clientX, y: e.clientY };
      }

      if (!d.active || e.pointerId !== d.pointerId) {
        publish();
        return;
      }

      if ((e.buttons & 1) === 0) return;

      const mx = e.movementX;
      const my = e.movementY;
      ix.lastFrameDx = mx;
      ix.lastFrameDy = my;

      if (mx || my) {
        d.didDrag = true;
        ix.isDragging = true;
        d.lastMoveAt = Date.now();
        onMoveBy(mx, my);
        const a = ph.dragVelocitySmooth;
        ix.velocityX = ix.velocityX * a + mx * (1 - a);
        ix.velocityY = ix.velocityY * a + my * (1 - a);
      }

      publish();
    },
    [onMoveBy, publish],
  );

  const onPointerUp = useCallback(
    (e) => {
      const d = dragRef.current;
      if (!d.active || e.pointerId !== d.pointerId) return;
      d.active = false;
      clearLongPressTimer();
      stopDragSettleLoop();
      const ix = ixRef.current;
      ix.isPressed = false;
      ix.isDragging = false;
      ix.velocityX = 0;
      ix.velocityY = 0;
      ix.lastFrameDx = 0;
      ix.lastFrameDy = 0;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch (_err) {}
      if (!d.didDrag && !d.longPressTriggered && Date.now() - d.startTime <= clickMaxMs) {
        applyPointerTap(e.clientX, e.clientY);
      }
      publish();
    },
    [applyPointerTap, clearLongPressTimer, clickMaxMs, publish, stopDragSettleLoop],
  );

  const onPointerCancel = useCallback(
    (e) => {
      const d = dragRef.current;
      if (!d.active || e.pointerId !== d.pointerId) return;
      d.active = false;
      clearLongPressTimer();
      stopDragSettleLoop();
      const ix = ixRef.current;
      ix.isPressed = false;
      ix.isDragging = false;
      ix.velocityX = 0;
      ix.velocityY = 0;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch (_err) {}
      publish();
    },
    [clearLongPressTimer, publish, stopDragSettleLoop],
  );

  useEffect(
    () => () => {
      clearLongPressTimer();
      stopDragSettleLoop();
      clearSingleTapDeferTimer();
    },
    [clearLongPressTimer, clearSingleTapDeferTimer, stopDragSettleLoop],
  );

  return (
    <div
      className={[hitClassName, className].filter(Boolean).join(" ")}
      data-dragging={interaction.isDragging ? "1" : "0"}
      role="button"
      tabIndex={0}
      aria-label={ariaLabel}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          applyKeyboardDoubleTapOnly();
        }
      }}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
    >
      {children(interaction)}
    </div>
  );
}
