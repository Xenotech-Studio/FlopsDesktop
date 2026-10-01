/**
 * Coplanner 任务详情底部卡片（CoplannerTaskDetailCard）的高度持久化：localSettings
 * （layout.coplanner.detailCardHeight）。与 FlopsWeb `utils/coplannerDetailCardHeight.js` 同构。
 */
import { lsGet, lsSet, LS_KEYS } from "./localSettings.js";

export const DETAIL_CARD_MIN_H = 160;
const DETAIL_CARD_DEFAULT_H = 260;
/** 两卡接缝，与 CSS --coplanner-detail-card-gap 一致（聚焦补偿要把它算进画布收缩量） */
export const DETAIL_CARD_GAP = 10;

/** 读持久化高度（Electron facade 存数字，fallback localStorage 存字符串）；缺省/非法回落默认值。 */
export function readDetailCardHeight() {
  const n = Number(lsGet(LS_KEYS.coplannerDetailCardHeight, DETAIL_CARD_DEFAULT_H));
  return Number.isFinite(n) && n >= DETAIL_CARD_MIN_H ? n : DETAIL_CARD_DEFAULT_H;
}

export function persistDetailCardHeight(h) {
  lsSet(LS_KEYS.coplannerDetailCardHeight, Math.round(h));
}
