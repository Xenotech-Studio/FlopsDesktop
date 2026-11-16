/** One in-flight refresh. Publish only after POST (when connected) and GET both succeed. */
export async function refreshModelCatalogue({ lock, connected, baseUrl, getAuthHeaders,
  fetchImpl, getConfig, publish, setBusy, setError, isCurrent = () => true }) {
  if (lock.current) return;
  lock.current = true;
  setBusy(true);
  setError('');
  try {
    if (connected) {
      const response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/api/user/siwc/refresh-models`, {
        method: 'POST', headers: getAuthHeaders(),
      });
      if (!response.ok) throw new Error(`ChatGPT 模型目录刷新失败（HTTP ${response.status}）`);
      const result = await response.json();
      if (result?.ok === false) throw new Error('ChatGPT 模型目录刷新失败');
    }
    if (!isCurrent()) return;
    const config = await getConfig();
    if (!config || config.ok === false || !config.all_models || typeof config.all_models !== 'object' || Array.isArray(config.all_models)) {
      throw new Error('模型配置加载失败');
    }
    if (isCurrent()) publish(config);
  } catch (error) {
    if (isCurrent()) setError(error?.message || String(error));
  } finally {
    lock.current = false;
    setBusy(false);
  }
}
