import React, { useEffect, useMemo, useState } from "react";
import DeskPetQuickChatPanel from "./DeskPetQuickChatPanel.jsx";
import { bubbleTailFromLayout } from "../utils/deskPetBubbleTail.js";
import "./DeskPetQuickChat.css";

/**
 * 桌宠快捷对话：独立 BrowserWindow 入口（hash `float-ball-quick`），仅渲染面板。
 */
export default function FloatBallQuickChatOverlay() {
  const [layout, setLayout] = useState(null);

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
    if (!deskPet?.onQuickChatLayout) return undefined;
    const off = deskPet.onQuickChatLayout((L) => setLayout(L));
    if (deskPet.syncQuickChatLayout) {
      deskPet.syncQuickChatLayout().catch(() => {});
    }
    return off;
  }, [deskPet]);

  const rootClassName = useMemo(() => {
    const parts = ["desk-pet-quick-chat-window-root"];
    if (!layout) return parts.join(" ");
    if (layout.kind === "column") {
      parts.push("desk-pet-quick-chat-window-root--col");
      parts.push(
        layout.hAlign === "left"
          ? "desk-pet-quick-chat-window-root--h-left"
          : "desk-pet-quick-chat-window-root--h-right",
      );
    } else {
      parts.push("desk-pet-quick-chat-window-root--row");
      parts.push(
        layout.panelSide === "left"
          ? "desk-pet-quick-chat-window-root--panel-left"
          : "desk-pet-quick-chat-window-root--panel-right",
      );
    }
    return parts.join(" ");
  }, [layout]);

  const stackInputPlacement = useMemo(() => {
    if (!layout) return undefined;
    if (layout.kind === "row") {
      return layout.vAlign === "top" ? "top" : "bottom";
    }
    if (layout.kind === "column") {
      const anchor = layout.columnAnchor || "above-ball";
      return anchor === "below-ball" ? "top" : "bottom";
    }
    return undefined;
  }, [layout]);

  const bubbleTail = useMemo(() => bubbleTailFromLayout(layout), [layout]);

  return (
    <div className={rootClassName}>
      <DeskPetQuickChatPanel
        layout={layout}
        bubbleTail={bubbleTail}
        stackInputPlacement={stackInputPlacement}
        onReplyExpandChange={(expanded) => {
          if (deskPet?.setQuickChatExpandExtra) {
            deskPet.setQuickChatExpandExtra({ expanded }).catch(() => {});
          }
        }}
      />
    </div>
  );
}
