/** Attribute only requests to the configured Flops API, never third-party URLs. */
export function isFlopsApiRequest(input, base, pageUrl) {
  try {
    const server = new URL(base);
    const request = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, pageUrl);
    const apiPath = `${server.pathname.replace(/\/$/, '')}/api`;
    return /^https?:$/.test(server.protocol) && request.origin === server.origin &&
      (request.pathname === apiPath || request.pathname.startsWith(`${apiPath}/`));
  } catch {
    return false;
  }
}

export function withDeviceAttribution(input, init, { base, deviceId, pageUrl } = {}) {
  if (!isFlopsApiRequest(input, base, pageUrl)) return init;
  const headers = new Headers(init?.headers ?? (typeof input === 'object' ? input.headers : undefined));
  const id = typeof deviceId === 'string' ? deviceId.trim() : '';
  // A stale session/caller must not override the physical origin from core config.
  if (id) headers.set('X-Flops-Device-Id', id);
  else headers.delete('X-Flops-Device-Id');
  return { ...init, headers };
}
