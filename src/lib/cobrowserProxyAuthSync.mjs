export function cobrowserProxyAuthPayload(session, hydrated) {
  if (!hydrated) return null;
  return {
    userId: String(session?.user_id || "").trim(),
    serverBaseUrl: String(session?.server_base_url || "").trim(),
    accessToken: String(session?.access_token || "").trim(),
    deviceId: String(session?.device_id || "").trim(),
  };
}
