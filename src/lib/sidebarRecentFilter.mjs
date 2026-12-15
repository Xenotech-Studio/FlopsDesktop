/**
 * Pure helpers for ConversationSidebar:
 * 1. "近期对话" filter ("全部" / "非项目") — non-project predicate strictly matches
 *    FlopsWeb `sidebarRowsModel.js` (`!(typeof c?.flowtask_project_id === 'string' && c.flowtask_project_id.trim())`).
 * 2. Client-side pagination over the filtered recent list (filter BEFORE slicing).
 * 3. Creating a new encrypted conversation bound to a FlowTask project, reusing
 *    Desktop's existing K_user guard, agent resolution, Core IPC, and fallback placement path.
 */

export const RECENT_FILTER_ALL = 'all';
export const RECENT_FILTER_NON_PROJECT = 'non-project';

export const MISSING_KUSER_ERROR =
  '本机暂未持有加密主密钥（K_user），请重新登录以解锁新建对话能力。';

export function normalizeRecentFilter(value) {
  return value === RECENT_FILTER_NON_PROJECT ? RECENT_FILTER_NON_PROJECT : RECENT_FILTER_ALL;
}

/**
 * Strictly matches FlopsWeb `buildSidebarRows` (FlopsWeb/src/components/sidebarRowsModel.js):
 * only a non-empty trimmed string `flowtask_project_id` counts as belonging to a project.
 * Missing field, null, undefined, empty/whitespace string, or non-string values are all non-project.
 * Orphan non-empty string project IDs remain excluded from non-project, matching Web.
 */
export function isNonProjectConversation(conv) {
  const rawPid = conv?.flowtask_project_id;
  const pid = typeof rawPid === 'string' ? rawPid.trim() : '';
  return !pid;
}

export function filterRecentConversations(conversations, filterMode = RECENT_FILTER_ALL) {
  if (!Array.isArray(conversations)) return [];
  if (normalizeRecentFilter(filterMode) === RECENT_FILTER_NON_PROJECT) {
    return conversations.filter(isNonProjectConversation);
  }
  return conversations;
}

export function paginateRecentConversations(conversations, displayCount) {
  if (!Array.isArray(conversations)) return [];
  const limit = Number.isFinite(displayCount) ? Math.max(0, Math.floor(displayCount)) : 0;
  return conversations.slice(0, limit);
}

export async function createProjectConversation({
  coreApi,
  projectId,
  sessionBase = '',
  buildAuthHeaders = () => ({}),
  hasKUser,
  resolveAgentId,
  onOpenConversation,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  nowIso = () => new Date().toISOString(),
}) {
  const pid = typeof projectId === 'string' ? projectId.trim() : String(projectId ?? '').trim();
  if (!pid) {
    return { ok: false, error: '无效的项目 ID' };
  }
  if (!coreApi || typeof coreApi.startConversation !== 'function') {
    return { ok: false, error: '当前版本不支持新建对话' };
  }
  const kUserPresent = typeof hasKUser === 'function'
    ? Boolean(hasKUser())
    : (() => {
        try {
          return Boolean(globalThis?.window?.localStorage?.getItem('flowuser_kUser'));
        } catch {
          return false;
        }
      })();
  if (!kUserPresent) {
    return { ok: false, error: MISSING_KUSER_ERROR };
  }

  const boundAgentId = typeof resolveAgentId === 'function' ? await resolveAgentId(coreApi) : '';
  const res = await coreApi.startConversation({
    encrypted: true,
    ...(boundAgentId ? { bound_agent_id: boundAgentId } : undefined),
  });
  const cid = String(res?.conversation?.id || '').trim();
  if (!cid) {
    throw new Error('未返回新对话');
  }

  let bound = false;
  let bindError = null;
  if (typeof coreApi.setConversationFlowtaskProject === 'function') {
    try {
      await coreApi.setConversationFlowtaskProject({
        conversation_id: cid,
        flowtask_project_id: pid,
      });
      bound = true;
    } catch (e) {
      bindError = e;
    }
  }
  if (!bound && sessionBase && typeof fetchImpl === 'function') {
    try {
      const placementRes = await fetchImpl(
        `${sessionBase}/api/conversations/${encodeURIComponent(cid)}/placement`,
        {
          method: 'POST',
          headers: { ...buildAuthHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ flowtask_project_id: pid, flowtask_folder_id: null }),
        },
      );
      if (placementRes && placementRes.ok) {
        bound = true;
        bindError = null;
      } else {
        bindError = new Error(`HTTP ${placementRes?.status ?? 'unknown'}`);
      }
    } catch (e) {
      bindError = e;
    }
  }

  const newBoundAgentId = String(res?.conversation?.bound_agent_id || '').trim();
  const newAgentProfile = res?.conversation?.agent_profile;
  onOpenConversation?.(cid, {
    title: '新对话',
    updated_at: res?.conversation?.updated_at || nowIso(),
    encrypted: Boolean(res?.conversation?.encrypted ?? true),
    ...(newBoundAgentId ? { bound_agent_id: newBoundAgentId } : {}),
    ...(newAgentProfile ? { agent_profile: newAgentProfile } : {}),
  });

  return { ok: true, id: cid, projectId: pid, bound, bindError };
}
