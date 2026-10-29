// 不使用 getGPUInfo("basic") 中未初始化的 GL/Skia 字段推断能力。
export function usesSoftwareCompositing(snapshot) {
  const status = snapshot?.gpuFeatureStatus?.gpu_compositing;
  if (typeof status === "string" && /^(disabled|unavailable)/.test(status)) return true;
  const aux = snapshot?.gpuCompleteInfo?.auxAttributes;
  if (aux?.softwareRendering === true) return true;
  return /swiftshader|llvmpipe|software rasterizer|microsoft basic render/i.test(aux?.glRenderer || "");
}

export function initComposerRendering() {
  if (!window.flopsCore?.getMachineDiagSnapshot) return;
  let pending = false;
  const refresh = async () => {
    if (pending || document.visibilityState === "hidden") return;
    pending = true;
    try {
      const snapshot = await window.flopsCore.getMachineDiagSnapshot();
      document.documentElement.dataset.softwareRendering = String(usesSoftwareCompositing(snapshot));
    } catch (_error) {
      // 查询失败保留现有状态；未知能力不应改变正常机器的视觉。
    } finally {
      pending = false;
    }
  };
  void refresh();
  document.addEventListener("visibilitychange", refresh);
}
