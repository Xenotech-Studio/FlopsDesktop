// Only use with the native bridge on this machine, never with remote frame/relay responses.
export function localNewtabSnapshot(data, localDeviceId) {
  if (!data || data.ok === false || !localDeviceId) return null;
  const supportsConsumption = Array.isArray(data.consumedNewtabIds);
  // New main process, identity not injected yet: wait for identify's broadcast.
  if (supportsConsumption && data.executorId !== localDeviceId) return null;
  if (data.executorId && data.executorId !== localDeviceId) return null;
  // Old main processes do not consume replicas. Missing fields mean no exclusions, not no tabs.
  return { executorId: localDeviceId, consumedNewtabIds: supportsConsumption ? data.consumedNewtabIds : [] };
}
