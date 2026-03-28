import React, { useCallback, useEffect, useState } from "react";
import { FloatBallShell, getDeskPetVisualComponent } from "./floatBall/index.js";

/**
 * Electron 悬浮球路由入口：仅球体命中区 + Visual；快捷对话在独立窗口。
 */
export default function FloatBallOverlay() {
  const [visualStyle, setVisualStyle] = useState("orb");
  const [ballSize, setBallSize] = useState(60);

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
    if (!deskPet?.getSettings) return undefined;
    (async () => {
      try {
        const s = await deskPet.getSettings();
        if (cancelled) return;
        const id = typeof s?.floatBallStyle === "string" ? s.floatBallStyle.trim() : "";
        setVisualStyle(id || "orb");
        const sz = Number(s?.floatBallSizeEffective);
        if (Number.isFinite(sz) && sz > 0) {
          setBallSize(Math.round(sz));
        }
      } catch (_e) {}
    })();
    return () => {
      cancelled = true;
    };
  }, [deskPet]);

  useEffect(() => {
    if (!deskPet?.onBallSizeApplied) return undefined;
    return deskPet.onBallSizeApplied((data) => {
      const sz = Number(data?.floatBallSize);
      if (Number.isFinite(sz) && sz > 0) {
        setBallSize(Math.round(sz));
      }
    });
  }, [deskPet]);

  const onOpenMainDoubleTap = useCallback(() => {
    if (deskPet && typeof deskPet.openMain === "function") {
      deskPet.openMain().catch(() => {});
    }
  }, [deskPet]);

  const toggleQuickChat = useCallback(() => {
    if (!deskPet || typeof deskPet.toggleQuickChat !== "function") return;
    deskPet.toggleQuickChat().catch(() => {});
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
    <div className="float-ball-overlay-root float-ball-overlay-root--ball-only">
      <div className="float-ball-dock" style={{ width: ballSize, height: ballSize }}>
        <FloatBallShell
          ariaLabel="单击打开快捷对话，双击打开 FlopsDesktop，拖动可移动"
          onTap={onOpenMainDoubleTap}
          onSingleTap={toggleQuickChat}
          onMoveBy={onMoveBy}
        >
          {(interaction) => <VisualComponent interaction={interaction} />}
        </FloatBallShell>
      </div>
    </div>
  );
}
