/**
 * 前端展示用固定美元兑人民币汇率（与 FlopsWeb 一致，仅供用量预估展示）。
 */
export const USD_TO_CNY_FIXED = 7.25;

export const USAGE_CURRENCY_USD = "usd";
export const USAGE_CURRENCY_CNY = "cny";
export const USAGE_CURRENCY_BOTH = "both";

/** @param {unknown} raw */
export function normalizeUsageCurrencyMode(raw) {
  if (raw === USAGE_CURRENCY_USD || raw === USAGE_CURRENCY_CNY || raw === USAGE_CURRENCY_BOTH) {
    return raw;
  }
  return USAGE_CURRENCY_BOTH;
}
