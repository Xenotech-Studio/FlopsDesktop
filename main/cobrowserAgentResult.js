/** Remove device-local reconciliation state before a browser command crosses
 * the Agent bridge. Native renderer state keeps the original payload. */
function agentBrowserResult(result) {
  if (result && typeof result === "object") delete result.consumedNewtabIds;
  return result;
}

module.exports = { agentBrowserResult };
