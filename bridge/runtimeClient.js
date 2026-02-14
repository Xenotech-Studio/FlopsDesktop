const RUNTIME_BASE_URL = process.env.FLOPS_RUNTIME_URL || "http://127.0.0.1:18300";

async function requestRuntime(path, options = {}) {
  const response = await fetch(`${RUNTIME_BASE_URL}${path}`, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || `Runtime request failed: ${response.status}`);
  }
  if (payload && typeof payload === "object" && payload.error) {
    throw new Error(payload.error);
  }

  return payload;
}

async function waitForRuntimeReady(maxRetries = 20, delayMs = 200) {
  for (let i = 0; i < maxRetries; i += 1) {
    try {
      const response = await fetch(`${RUNTIME_BASE_URL}/health`);
      if (response.ok) {
        return true;
      }
    } catch (error) {
      // Runtime may still be booting.
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return false;
}

module.exports = {
  RUNTIME_BASE_URL,
  requestRuntime,
  waitForRuntimeReady,
};

