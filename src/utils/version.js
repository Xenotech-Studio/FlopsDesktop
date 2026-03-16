/** 比较版本号 a、b（x.y.z），返回 1 表示 a > b，-1 表示 a < b，0 表示相等 */
export function compareVersions(a, b) {
  const parts = (v) => String(v || "").split(".").map((n) => parseInt(n, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = pa[i] ?? 0;
    const nb = pb[i] ?? 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}
