import React from "react";
import "./FloatBallCatMaidVisual.css";
import spriteGrumpyCrawl from "./assets/cat_maid_grumpy_crawl.png";
import spriteGrumpyFlat from "./assets/cat_maid_grumpy_flat.png";
import spriteSurprisedPickup from "./assets/cat_maid_surprised_pickup.png";

function pickSprite(interaction) {
  if (interaction.isDragging) return spriteSurprisedPickup;
  if (interaction.isHovered) return spriteGrumpyFlat;
  return spriteGrumpyCrawl;
}

function isWindowOnLeftHalf() {
  if (typeof window === "undefined") return false;
  const screenWidth = Number(window.screen?.availWidth) || Number(window.screen?.width) || 0;
  const winX = Number(window.screenX);
  const winW = Number(window.outerWidth) || Number(window.innerWidth) || 0;
  if (!Number.isFinite(screenWidth) || screenWidth <= 0) return false;
  if (!Number.isFinite(winX) || !Number.isFinite(winW)) return false;
  const centerX = winX + winW / 2;
  return centerX < screenWidth / 2;
}

export default function FloatBallCatMaidVisual({ interaction }) {
  const src = pickSprite(interaction);
  const mode = interaction.isDragging ? "dragging" : interaction.isHovered ? "hover" : "idle";
  const mirrored = isWindowOnLeftHalf();
  return (
    <div className="float-catmaid-wrap" data-mode={mode} data-mirrored={mirrored ? "1" : "0"} aria-hidden>
      <img className="float-catmaid-image" src={src} alt="" draggable={false} />
    </div>
  );
}
