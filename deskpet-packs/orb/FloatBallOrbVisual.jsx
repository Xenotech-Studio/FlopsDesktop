import React, { useEffect, useRef, useState } from "react";
import "./FloatBallOrbVisual.css";

const VIS_LERP = 0.24;
const HOVER_ENTER_KICK = 0.62;
const HOVER_KICK_DECAY_HOVER = 0.95;
const HOVER_KICK_DECAY_IDLE = 0.9;
const HOVER_ORBIT_BASE_SPEED = 0.17;
const HOVER_ORBIT_SPEED_GAIN = 0.28;

function readReducedMotion() {
  if (typeof window === "undefined") return false;
  if (window.__flopsMotion && typeof window.__flopsMotion.isReduced === "function") {
    return Boolean(window.__flopsMotion.isReduced());
  }
  const attr = document.documentElement?.dataset?.motion;
  if (attr === "full") return false;
  if (attr === "reduce") return true;
  try {
    return Boolean(typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)")?.matches);
  } catch (_e) {
    return false;
  }
}

export default function FloatBallOrbVisual({ interaction }) {
  const [, setTick] = useState(0);
  const [reducedMotion, setReducedMotion] = useState(readReducedMotion);
  const { isHovered, isPressed, isDragging, dirX, dirY, normalizedDragSpeed } = interaction;

  const visSmooth = useRef({ ox: 0, oy: 0, ox2: 0, oy2: 0, squash: 0, dragBoost: 0 });
  const hoverKickRef = useRef(0);
  const prevHoveredRef = useRef(false);
  const hoverOrbitPhaseRef = useRef(0);
  const lastStepMsRef = useRef(0);

  useEffect(() => {
    const sync = () => setReducedMotion(readReducedMotion());
    sync();
    const unsubRuntime =
      typeof window !== "undefined" && window.__flopsMotion && typeof window.__flopsMotion.subscribe === "function"
        ? window.__flopsMotion.subscribe(sync)
        : null;
    const mq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    if (mq) {
      if (typeof mq.addEventListener === "function") mq.addEventListener("change", sync);
      else if (typeof mq.addListener === "function") mq.addListener(sync);
    }
    return () => {
      if (typeof unsubRuntime === "function") unsubRuntime();
      if (mq) {
        if (typeof mq.removeEventListener === "function") mq.removeEventListener("change", sync);
        else if (typeof mq.removeListener === "function") mq.removeListener(sync);
      }
    };
  }, []);

  useEffect(() => {
    if (reducedMotion) {
      visSmooth.current = { ox: 0, oy: 0, ox2: 0, oy2: 0, squash: 0, dragBoost: 0 };
      hoverKickRef.current = 0;
      lastStepMsRef.current = 0;
      return undefined;
    }
    let raf = 0;
    let lastPaint = 0;
    const loop = (ts) => {
      if (lastPaint === 0 || ts - lastPaint >= 16) {
        lastPaint = ts;
        setTick((n) => (n + 1) % 1000000);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [reducedMotion]);

  const hoverScale = isHovered && !isDragging ? (reducedMotion ? 1.03 : 1.09) : 1;
  const pressScale = isPressed ? (reducedMotion ? 0.94 : 0.84) : 1;
  if (!reducedMotion) {
    if (isHovered && !prevHoveredRef.current) {
      hoverKickRef.current = Math.min(1, hoverKickRef.current + HOVER_ENTER_KICK);
    }
    prevHoveredRef.current = isHovered;

    const nowMs = Date.now();
    const lastMs = lastStepMsRef.current || nowMs;
    const step = Math.min(4, Math.max(0.2, (nowMs - lastMs) / 16.67));
    lastStepMsRef.current = nowMs;
    hoverKickRef.current *= Math.pow(isHovered ? HOVER_KICK_DECAY_HOVER : HOVER_KICK_DECAY_IDLE, step);
    hoverOrbitPhaseRef.current +=
      (HOVER_ORBIT_BASE_SPEED + hoverKickRef.current * HOVER_ORBIT_SPEED_GAIN) * step;

    const dragPx = normalizedDragSpeed * (isDragging ? 36 : 24);
    const hoverPx = isHovered && !isDragging ? hoverKickRef.current * 22 : 0;
    const orbitX = Math.cos(hoverOrbitPhaseRef.current);
    const orbitY = Math.sin(hoverOrbitPhaseRef.current);

    const lim = isDragging ? 24 : 18;
    const oxTarget = Math.max(-lim, Math.min(lim, -dirX * dragPx + orbitX * hoverPx));
    const oyTarget = Math.max(-lim, Math.min(lim, -dirY * dragPx + orbitY * hoverPx));

    const t = VIS_LERP;
    const v = visSmooth.current;
    v.ox = v.ox * (1 - t) + oxTarget * t;
    v.oy = v.oy * (1 - t) + oyTarget * t;
    v.squash = v.squash * (1 - t) + normalizedDragSpeed * (isDragging ? 0.34 : 0.2) * t;
    v.dragBoost = v.dragBoost * (1 - t) + (isDragging ? normalizedDragSpeed * 0.2 : 0) * t;
    const lim2 = isDragging ? 18 : 14;
    v.ox2 = v.ox2 * (1 - t) + Math.max(-lim2, Math.min(lim2, -v.ox * 0.4 + orbitX * hoverPx * 0.25)) * t;
    v.oy2 = v.oy2 * (1 - t) + Math.max(-lim2, Math.min(lim2, -v.oy * 0.4 + orbitY * hoverPx * 0.25)) * t;
  } else {
    prevHoveredRef.current = isHovered;
  }

  const v = visSmooth.current;
  const baseScale = hoverScale * pressScale * (1 + v.dragBoost);
  const stackStyle = {
    "--fb-light-x": `${v.ox}%`,
    "--fb-light-y": `${v.oy}%`,
    "--fb-light2-x": `${v.ox2}%`,
    "--fb-light2-y": `${v.oy2}%`,
  };
  const contentStyle = {
    transform: `scale(${baseScale * (1 + v.squash)}, ${baseScale * (1 - v.squash * 0.58)})`,
  };

  return (
    <div
      className="float-orb-stack"
      style={stackStyle}
      data-hovered={isHovered ? "1" : "0"}
      data-dragging={isDragging ? "1" : "0"}
      data-pressed={isPressed ? "1" : "0"}
      data-reduced-motion={reducedMotion ? "1" : "0"}
      aria-hidden
    >
      <div className="float-orb-clip">
        <div className="float-orb-content" style={contentStyle}>
          <div className="float-orb-body" />
          <div className="float-orb-layer float-orb-layer--1" />
          <div className="float-orb-layer float-orb-layer--2" />
          <div className="float-orb-layer float-orb-layer--3" />
          <div className="float-orb-pulse" />
          <div className="float-orb-core-shine" />
          <div className="float-orb-depth-rim" />
        </div>
      </div>
    </div>
  );
}
