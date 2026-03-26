import React, { useCallback, useEffect, useState } from "react";
import { FloatBallShell, getDeskPetVisualComponent } from "./floatBall/index.js";

/**
 * Electron 悬浮球路由入口：文档透明背景 + Shell（交互/命中区） + 可替换的 Visual。
 */
export default function FloatBallOverlay() {
  const [visualStyle, setVisualStyle] = useState("orb");

  useEffect(() => {
    document.documentElement.style.background = "transparent";
    document.documentElement.style.height = "100%";
    document.body.style.background = "transparent";
    document.body.style.height = "100%";
    document.body.style.margin = "0";
    const el = document.getElementById("root");
    if (el) {
      el.style.background = "transparent";
      el.style.height = "100%";
    }
  }, []);

  const core = typeof window !== "undefined" ? window.flopsCore : null;
  const deskPet = core?.deskPet;

  useEffect(() => {
    let cancelled = false;
    if (!deskPet?.getSettings) return;
    (async () => {
      try {
        const s = await deskPet.getSettings();
        if (cancelled) return;
        const id = typeof s?.floatBallStyle === "string" ? s.floatBallStyle.trim() : "";
        setVisualStyle(id || "orb");
      } catch (_e) {}
    })();
    return () => {
      cancelled = true;
    };
  }, [deskPet]);

  const onOpenMainDoubleTap = useCallback(() => {
    if (deskPet && typeof deskPet.openMain === "function") {
      deskPet.openMain().catch(() => {});
    }
  }, [deskPet]);

  const onMoveBy = useCallback(
    (dx, dy) => {
      if (!deskPet || typeof deskPet.moveBy !== "function") return;
      if (dx === 0 && dy === 0) return;
      deskPet.moveBy({ dx, dy }).catch(() => {});
    },
    [deskPet],
  );

  const VisualComponent = getDeskPetVisualComponent(visualStyle);

  return (
    <FloatBallShell
      ariaLabel="双击打开 FlopsDesktop，拖动可移动"
      onTap={onOpenMainDoubleTap}
      onMoveBy={onMoveBy}
    >
      {(interaction) => <VisualComponent interaction={interaction} />}
    </FloatBallShell>
  );
}
