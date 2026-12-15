/**
 * Pure helpers for ConversationSidebar:
 * 1. "近期对话" filter ("全部" / "非项目") — non-project predicate strictly matches
 *    FlopsWeb `sidebarRowsModel.js` (`!(typeof c?.flowtask_project_id === 'string' && c.flowtask_project_id.trim())`).
 * 2. Authoritative persistence via `/api/user/layout-preferences` (`conv_sidebar_recent_filter`),
 *    synced cross-device via Core IPC (`coreApi.getLayoutPreferences` / `setLayoutPreferences`)
 *    with direct HTTP fallback (matching `src/utils/ttsVoices.js`), defaulting to `'non-project'`
 *    when unset or unknown while distinguishing missing / unknown / explicit saved values.
 * 3. Client-side pagination over the filtered recent list (filter BEFORE slicing).
 * 4. Creating a new encrypted conversation bound to a FlowTask project, reusing
 *    Desktop's existing K_user guard, agent resolution, Core IPC, and fallback placement path.
 */

export const RECENT_FILTER_ALL = 'all';
export const RECENT_FILTER_NON_PROJECT = 'non-project';
export const DEFAULT_RECENT_FILTER = RECENT_FILTER_NON_PROJECT;
export const RECENT_FILTER_PREF_KEY = 'conv_sidebar_recent_filter';

export const MISSING_KUSER_ERROR =
  '本机暂未持有加密主密钥（K_user），请重新登录以解锁新建对话能力。';

/**
 * Parse a persisted layout-preference value while explicitly distinguishing:
 * - 'valid': explicit saved user choice ('all' | 'non-project')
 * - 'missing': absent / null / undefined / empty string -> defaults to 'non-project'
 * - 'unknown': unrecognized or wrong-typed value -> defaults to 'non-project'
 */
export function parseSavedRecentFilter(raw) {
  if (raw === undefined || raw === null) {
    return { status: 'missing', value: DEFAULT_RECENT_FILTER };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { status: 'missing', value: DEFAULT_RECENT_FILTER };
    }
    if (trimmed === RECENT_FILTER_ALL) {
      return { status: 'valid', value: RECENT_FILTER_ALL };
    }
    if (trimmed === RECENT_FILTER_NON_PROJECT) {
      return { status: 'valid', value: RECENT_FILTER_NON_PROJECT };
    }
  }
  return { status: 'unknown', value: DEFAULT_RECENT_FILTER };
}

export function normalizeRecentFilter(value) {
  return parseSavedRecentFilter(value).value;
}

function extractLayoutPreferencesMap(res) {
  if (!res || typeof res !== 'object') return null;
  if (res.preferences && typeof res.preferences === 'object') return res.preferences;
  return res;
}

/**
 * Read `conv_sidebar_recent_filter` from the authoritative user layout-preferences store.
 * Prefers Core IPC (`coreApi.getLayoutPreferences`), falling back to `GET /api/user/layout-preferences`.
 */
export async function readRecentFilterPreference({
  coreApi = null,
  sessionBase = '',
  buildAuthHeaders = () => ({}),
  fetchImpl = typeof fetch === 'function' ? fetch : null,
} = {}) {
  if (coreApi && typeof coreApi.getLayoutPreferences === 'function') {
    try {
      const res = await coreApi.getLayoutPreferences();
      if (res && res.ok === false) {
        return {
          ok: false,
          status: 'error',
          value: DEFAULT_RECENT_FILTER,
          error: res.error || '读取布局偏好失败',
        };
      }
      const prefs = extractLayoutPreferencesMap(res);
      if (!prefs) {
        return { ok: true, status: 'missing', value: DEFAULT_RECENT_FILTER };
      }
      return { ok: true, ...parseSavedRecentFilter(prefs[RECENT_FILTER_PREF_KEY]) };
    } catch (e) {
      return {
        ok: false,
        status: 'error',
        value: DEFAULT_RECENT_FILTER,
        error: e?.message || String(e),
      };
    }
  }

  const base = String(sessionBase || '').trim().replace(/\/$/, '');
  const headers = buildAuthHeaders() || {};
  if (base && headers.Authorization && typeof fetchImpl === 'function') {
    try {
      const res = await fetchImpl(`${base}/api/user/layout-preferences`, { headers });
      if (!res || !res.ok) {
        return {
          ok: false,
          status: 'error',
          value: DEFAULT_RECENT_FILTER,
          error: `HTTP ${res?.status ?? 'unknown'}`,
        };
      }
      const data = await res.json();
      const prefs = extractLayoutPreferencesMap(data);
      if (!prefs) {
        return { ok: true, status: 'missing', value: DEFAULT_RECENT_FILTER };
      }
      return { ok: true, ...parseSavedRecentFilter(prefs[RECENT_FILTER_PREF_KEY]) };
    } catch (e) {
      return {
        ok: false,
        status: 'error',
        value: DEFAULT_RECENT_FILTER,
        error: e?.message || String(e),
      };
    }
  }

  return { ok: false, status: 'unavailable', value: DEFAULT_RECENT_FILTER };
}

/**
 * Persist an explicit recent-filter choice to `/api/user/layout-preferences` (merge semantics).
 */
export async function saveRecentFilterPreference(
  mode,
  {
    coreApi = null,
    sessionBase = '',
    buildAuthHeaders = () => ({}),
    fetchImpl = typeof fetch === 'function' ? fetch : null,
  } = {},
) {
  const parsed = parseSavedRecentFilter(mode);
  if (parsed.status !== 'valid') {
    return { ok: false, error: '无效的筛选选项' };
  }
  const value = parsed.value;

  if (coreApi && typeof coreApi.setLayoutPreferences === 'function') {
    try {
      const res = await coreApi.setLayoutPreferences({ [RECENT_FILTER_PREF_KEY]: value });
      if (res && res.ok === false) {
        return { ok: false, value, error: res.error || '保存布局偏好失败' };
      }
      return { ok: true, value };
    } catch (e) {
      return { ok: false, value, error: e?.message || String(e) };
    }
  }

  const base = String(sessionBase || '').trim().replace(/\/$/, '');
  const headers = buildAuthHeaders() || {};
  if (base && headers.Authorization && typeof fetchImpl === 'function') {
    try {
      const res = await fetchImpl(`${base}/api/user/layout-preferences`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...headers,
        },
        body: JSON.stringify({ [RECENT_FILTER_PREF_KEY]: value }),
      });
      if (!res || !res.ok) {
        return { ok: false, value, error: `HTTP ${res?.status ?? 'unknown'}` };
      }
      return { ok: true, value };
    } catch (e) {
      return { ok: false, value, error: e?.message || String(e) };
    }
  }

  return { ok: false, value, error: '布局偏好存储不可用' };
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

export function filterRecentConversations(conversations, filterMode = DEFAULT_RECENT_FILTER) {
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

/**
 * Build the shared `tabDragSession` reference descriptor for a sidebar conversation drag.
 * Strictly requires a non-empty `conv.id` (never falls back to `title`), preserves `encrypted`,
 * and blanks out sentinel titles on locked subagent children (`locked_reason === 'need_parent'`).
 */
export function buildSidebarConversationDragDescriptor(conv) {
  if (!conv || typeof conv !== 'object') return null;
  const rawId = conv.id;
  if (rawId === undefined || rawId === null) return null;
  const id = String(rawId).trim();
  if (!id) return null;
  return {
    kind: 'conversation_full',
    conversationId: id,
    title: conv.locked_reason === 'need_parent' ? '' : String(conv.title || ''),
    encrypted: Boolean(conv.encrypted),
  };
}

export async function bindConversationToProject({
  coreApi = null,
  conversationId,
  projectId,
  sessionBase = '',
  buildAuthHeaders = () => ({}),
  fetchImpl = typeof fetch === 'function' ? fetch : null,
}) {
  const cid = String(conversationId || '').trim();
  const pid = typeof projectId === 'string' ? projectId.trim() : String(projectId ?? '').trim();
  if (!cid || !pid) {
    return { bound: false, error: new Error('缺少对话或项目 ID') };
  }

  let bindError = null;
  if (coreApi && typeof coreApi.setConversationFlowtaskProject === 'function') {
    try {
      const res = await coreApi.setConversationFlowtaskProject({
        conversation_id: cid,
        flowtask_project_id: pid,
      });
      if (res && res.ok === false) {
        bindError = new Error(res.error || '绑定项目归属失败');
      } else {
        return { bound: true, error: null };
      }
    } catch (e) {
      bindError = e;
    }
  }

  const base = String(sessionBase || '').trim().replace(/\/$/, '');
  if (base && typeof fetchImpl === 'function') {
    try {
      const placementRes = await fetchImpl(
        `${base}/api/conversations/${encodeURIComponent(cid)}/placement`,
        {
          method: 'POST',
          headers: { ...buildAuthHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ flowtask_project_id: pid, flowtask_folder_id: null }),
        },
      );
      if (placementRes && placementRes.ok) {
        return { bound: true, error: null };
      }
      bindError = new Error(`HTTP ${placementRes?.status ?? 'unknown'}`);
    } catch (e) {
      bindError = e;
    }
  }

  return { bound: false, error: bindError || new Error('项目归属绑定不可用') };
}

export async function createProjectConversation({
  coreApi,
  projectId,
  sessionBase = '',
  buildAuthHeaders = () => ({}),
  hasKUser,
  resolveAgentId,
  onOpenConversation,
  onPhaseChange = null,
  onCreated = null,
  requireBindSuccess = false,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  nowIso = () => new Date().toISOString(),
}) {
  const pid = typeof projectId === 'string' ? projectId.trim() : String(projectId ?? '').trim();
  if (!pid) {
    return { ok: false, stage: 'validate', error: '无效的项目 ID' };
  }
  if (!coreApi || typeof coreApi.startConversation !== 'function') {
    return { ok: false, stage: 'validate', error: '当前版本不支持新建对话' };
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
    return { ok: false, stage: 'validate', error: MISSING_KUSER_ERROR };
  }

  onPhaseChange?.('creating');
  const boundAgentId = typeof resolveAgentId === 'function' ? await resolveAgentId(coreApi) : '';
  const res = await coreApi.startConversation({
    encrypted: true,
    ...(boundAgentId ? { bound_agent_id: boundAgentId } : undefined),
  });
  const cid = String(res?.conversation?.id || '').trim();
  if (!cid) {
    throw new Error('未返回新对话');
  }

  const newBoundAgentId = String(res?.conversation?.bound_agent_id || '').trim();
  const newAgentProfile = res?.conversation?.agent_profile;
  const seed = {
    title: '新对话',
    updated_at: res?.conversation?.updated_at || nowIso(),
    encrypted: Boolean(res?.conversation?.encrypted ?? true),
    insertAtStart: true,
    ...(newBoundAgentId ? { bound_agent_id: newBoundAgentId } : {}),
    ...(newAgentProfile ? { agent_profile: newAgentProfile } : {}),
  };
  onCreated?.(cid, seed);

  onPhaseChange?.('binding');
  const { bound, error: bindError } = await bindConversationToProject({
    coreApi,
    conversationId: cid,
    projectId: pid,
    sessionBase,
    buildAuthHeaders,
    fetchImpl,
  });

  if (!bound && requireBindSuccess) {
    return {
      ok: false,
      stage: 'bind',
      id: cid,
      projectId: pid,
      bound: false,
      seed,
      bindError,
      error: bindError?.message || '绑定项目归属失败',
    };
  }

  onOpenConversation?.(cid, seed);
  return { ok: true, id: cid, projectId: pid, bound, seed, bindError };
}
