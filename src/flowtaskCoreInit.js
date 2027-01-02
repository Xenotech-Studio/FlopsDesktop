/**
 * FlopsDesktop 侧 flowtask-core 依赖注入桥。
 *
 * 与 FlopsWeb 版本同构，差异只在「API 层走直连」：
 *   - Web 走站内相对 `/api/flowtask`，鉴权落在浏览器 cookie / 同源 token；
 *   - Desktop 渲染层直连远端 `session.server_base_url`，手动补 `Authorization: Bearer`
 *     和 `X-Flops-Device-Id`（与 CowriterDocPane 的直连先例一致）。
 *
 * 任务图元数据非 E2E 加密，所以这里不经 core IPC，直接 fetch 远端 Flops 网关。
 * 网关把上游 FlowTaskServer 的裸数组包成 `{tasks|projects|ids: ...}` envelope，这里负责拆。
 *
 * core 是模块级单例：本文件 import 时 configure 一次。但 Desktop 的 session 是 React 态、
 * 登录后才有且可能刷新 —— 所以 taskApi 闭包不捕获 session，而是读模块级 `_session`，
 * 由渲染层在 session 变化时调 `setFlowtaskSession(session)` 同步进来。
 */

import {
    FLOWTASK_CREATE_PROJECT_BUCKET,
    configureFlowTaskCore,
    getClientInstanceId,
    getFlowtaskFailureSeq,
    registerFlowtaskTaskProject,
    registerFlowtaskTasksForProject,
    lookupFlowtaskProjectByTaskId,
    clearFlowtaskUnconfirmedFailures,
    runFlowtaskGuardedWrite,
} from './flowtask-core';
import { lsGet, lsSet, lsRemove } from './lib/localSettings.js';
import { getUserTimeZone, setUserTimeZone } from './utils/timeZoneState.js';
import { configureFlowdocTimeZoneGetter } from './flowdoc-editor-core/timePolicy.js';
import { configureChatTime } from './flops-chat-ui/utils/formatMessageTime.js';
import { parseInstant as parseChatInstant } from './flowtask-core/utils/timezone.js';

configureFlowdocTimeZoneGetter(getUserTimeZone);
configureChatTime({ getUserTimeZone: getUserTimeZone, parseUserInstant: parseChatInstant });

/** 由渲染层（TaskPlanningTab effect）在 session 变化时回填 */
let _session = null;
/** Identity-scoped setting supplied by the authenticated desktop shell. */
export function setFlowtaskTimeZone(value) {
    setUserTimeZone(value);
}

export function getFlowtaskTimeZone() {
    return getUserTimeZone();
}

export function setFlowtaskSession(session) {
    _session = session || null;
}
export function getFlowtaskSession() {
    return _session;
}

const serverBase = () =>
    String(_session?.server_base_url || '').trim().replace(/\/$/, '');

const url = (path) => `${serverBase()}/api/flowtask${path}`;

const buildAuthHeaders = (session = _session) => {
    const tok = String(session?.access_token || '').trim();
    const dev = String(session?.device_id || '').trim();
    const headers = {
        'X-Client-Instance-Id': getClientInstanceId(),
        'X-Flops-Time-Zone': getUserTimeZone(),
    };
    if (tok) headers.Authorization = `Bearer ${tok}`;
    if (dev) headers['X-Flops-Device-Id'] = dev;
    return headers;
};

const getMutationHeaders = () => ({
    'Content-Type': 'application/json',
    ...buildAuthHeaders(),
});

/**
 * GET / WS 鉴权 query 参数。Flops 网关用 header bearer 解析用户身份（见
 * backend/routers/flowtask.py 全程 Depends(get_current_user_id)），所以直连时不需要
 * 把 user_id / access_token 塞进 query。保留空对象以满足 core 契约。
 */
const getAuthParams = () => ({});

const buildQuery = (paramsObj = {}) => {
    const parts = [];
    for (const [k, v] of Object.entries(paramsObj)) {
        if (v !== undefined && v !== null && v !== '') {
            parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
        }
    }
    return parts.length ? `?${parts.join('&')}` : '';
};

const fetchTasks = (
    {
        projectId,
        onlyMine = false,
        reconcileFailures = false,
        reconcileSnapshotSeq,
        includeGlobal = false,
    } = {},
    onResult = () => {},
) => {
    // Desktop 网关仅支持按 project_id 拉取；onlyMine 视图未启用
    const query = {};
    if (projectId) query.project_id = projectId;
    // M2: Capture causal failure sequence BEFORE issuing GET (never Date.now()).
    const snapSeq = Number.isFinite(reconcileSnapshotSeq)
        ? Number(reconcileSnapshotSeq)
        : getFlowtaskFailureSeq();

    fetch(url('/tasks') + buildQuery(query), { headers: buildAuthHeaders() })
        .then((r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r.json();
        })
        .then((data) => {
            // 网关把上游裸数组包了一层：{ tasks: [...] }
            const list = Array.isArray(data) ? data : (Array.isArray(data?.tasks) ? data.tasks : []);
            registerFlowtaskTasksForProject(list, projectId);
            onResult(list);
            // M1b + M2 + M3: Passive/background GET MUST NEVER auto-clear unconfirmed failures!
            // ONLY clear when caller explicitly passes `reconcileFailures: true` (after user
            // confirmation), bounded causally by `snapSeq` so concurrent failures survive.
            if (reconcileFailures === true && projectId) {
                clearFlowtaskUnconfirmedFailures(projectId, {
                    beforeSeq: snapSeq,
                    includeGlobal: Boolean(includeGlobal),
                });
            }
        })
        .catch((err) => {
            console.error('[flowtaskCoreInit] fetchTasks failed:', err);
            onResult([], err);
        });
};

const allocateTaskIds = async (count = 1) => {
    const n = Math.min(50, Math.max(1, parseInt(String(count), 10) || 1));
    try {
        const res = await fetch(url(`/allocate_task_ids?count=${n}`), { headers: getMutationHeaders() });
        if (!res.ok) {
            console.error('[flowtaskCoreInit] allocate_task_ids failed', await res.text());
            return [];
        }
        const data = await res.json();
        return Array.isArray(data?.ids) ? data.ids : [];
    } catch (err) {
        console.error('[flowtaskCoreInit] allocate_task_ids error', err);
        return [];
    }
};

const addTask = async (taskBody) => {
    if (!taskBody || typeof taskBody !== 'object') {
        console.error('[flowtaskCoreInit] addTask: invalid taskBody', taskBody);
        return false;
    }
    const pid = taskBody?.project_id != null ? String(taskBody.project_id).trim() : '';
    let writeOk = false;
    let writeErr = '';
    return runFlowtaskGuardedWrite(
        pid,
        {
            op: 'add_task',
            // K2a: Use stable per-project key (NEVER Date.now()) so retry success clears prior failure!
            targetKey: `add_task:${pid || 'global'}`,
            isSuccess: () => ({ ok: writeOk, error: writeErr }),
            onTerminalLocked: () => false,
        },
        async () => {
            try {
                const res = await fetch(url('/add_task'), {
                    method: 'POST',
                    headers: getMutationHeaders(),
                    body: JSON.stringify(taskBody),
                });
                if (!res.ok) {
                    const txt = await res.text();
                    writeErr = txt || `HTTP ${res.status}`;
                    console.error('[flowtaskCoreInit] add_task failed:', txt);
                    return false;
                }
                const data = await res.json();
                const createdId = data?.task?.id != null ? String(data.task.id) : null;
                if (!createdId) {
                    writeErr = 'add_task missing task.id';
                    console.error('[flowtaskCoreInit] add_task: response missing task.id', data);
                    return false;
                }
                writeOk = true;
                registerFlowtaskTaskProject(createdId, data?.task?.project_id ?? pid);
                return { ...data.task, id: createdId };
            } catch (err) {
                writeErr = String(err?.message || err);
                console.error('[flowtaskCoreInit] add_task error:', err);
                return false;
            }
        },
    );
};

const updateTask = async (taskBody) => {
    // 后端 update_tasks 现为纯代理（零鉴权、不锁 project_id/users/creator），
    // 整条 task 对象原样透传给上游 FlowTaskServer 即可，无需剔字段。
    const tid = taskBody?.id != null ? String(taskBody.id).trim() : '';
    const pid =
        (taskBody?.project_id != null ? String(taskBody.project_id).trim() : '') ||
        lookupFlowtaskProjectByTaskId(tid);
    if (tid && pid) registerFlowtaskTaskProject(tid, pid);
    let writeOk = false;
    let writeErr = '';
    return runFlowtaskGuardedWrite(
        pid,
        {
            op: 'update_task',
            targetKey: tid ? `task:${tid}` : 'update_task',
            isSuccess: () => ({ ok: writeOk, error: writeErr }),
            onTerminalLocked: () => undefined,
        },
        async () => {
            try {
                const res = await fetch(url('/update_tasks'), {
                    method: 'POST',
                    headers: getMutationHeaders(),
                    body: JSON.stringify(taskBody),
                });
                if (!res.ok) {
                    const txt = await res.text();
                    writeErr = txt || `HTTP ${res.status}`;
                    console.error('[flowtaskCoreInit] update_tasks failed:', txt);
                    return;
                }
                writeOk = true;
            } catch (err) {
                writeErr = String(err?.message || err);
                console.error('[flowtaskCoreInit] update_tasks error:', err);
            }
        },
    );
};

const deleteTask = async (taskId) => {
    const tid = taskId != null ? String(taskId).trim() : '';
    const pid = lookupFlowtaskProjectByTaskId(tid);
    let writeOk = false;
    let writeErr = '';
    return runFlowtaskGuardedWrite(
        pid,
        {
            op: 'delete_task',
            targetKey: tid ? `task:${tid}` : 'delete_task',
            isSuccess: () => ({ ok: writeOk, error: writeErr }),
            onTerminalLocked: () => false,
        },
        async () => {
            try {
                const res = await fetch(url('/delete_task'), {
                    method: 'POST',
                    headers: getMutationHeaders(),
                    body: JSON.stringify({ task_id: taskId }),
                });
                if (!res.ok) {
                    const txt = await res.text();
                    writeErr = txt || `HTTP ${res.status}`;
                    console.error('[flowtaskCoreInit] delete_task failed:', txt);
                    return false;
                }
                writeOk = true;
                return true;
            } catch (err) {
                writeErr = String(err?.message || err);
                console.error('[flowtaskCoreInit] delete_task error:', err);
                return false;
            }
        },
    );
};

const moveTaskToProject = async (taskId, targetProjectId, globalPosition) => {
    const tid = taskId != null ? String(taskId).trim() : '';
    const srcPid = lookupFlowtaskProjectByTaskId(tid);
    const dstPid = targetProjectId != null ? String(targetProjectId).trim() : '';
    const buckets = srcPid ? [srcPid, dstPid] : ['', dstPid];
    let writeOk = false;
    let writeErr = '';
    return runFlowtaskGuardedWrite(
        buckets,
        {
            op: 'move_task_to_project',
            targetKey: tid ? `task:${tid}` : 'move_task_to_project',
            isSuccess: () => ({ ok: writeOk, error: writeErr }),
            onTerminalLocked: () => ({ ok: false, error: 'AUX_RECLAIM_COMMIT_LOCKED' }),
        },
        async () => {
            try {
                const res = await fetch(url('/move_task_to_project'), {
                    method: 'POST',
                    headers: getMutationHeaders(),
                    body: JSON.stringify({
                        task_id: taskId,
                        target_project_id: targetProjectId,
                        global_position: globalPosition || null,
                    }),
                });
                if (!res.ok) {
                    const text = await res.text();
                    writeErr = text || `HTTP ${res.status}`;
                    console.error('[flowtaskCoreInit] move_task_to_project failed:', text);
                    return { ok: false, error: text };
                }
                const result = await res.json();
                writeOk = true;
                if (tid && dstPid) registerFlowtaskTaskProject(tid, dstPid);
                return { ok: true, result };
            } catch (err) {
                writeErr = String(err?.message || err);
                console.error('[flowtaskCoreInit] move_task_to_project error:', err);
                return { ok: false, error: String(err) };
            }
        },
    );
};

/**
 * 项目实时协作 WebSocket：订阅 project_changed / collab_presence_updated / title_editors_updated。
 * useTaskGraph 负责挂 onopen/onmessage/onclose 与断线重连，这里只建连接。
 *
 * 与直连 HTTP 同走 session.server_base_url（http→ws、https→wss），路径带网关的 /flowtask 前缀。
 * 但渲染层的浏览器 WebSocket 无法设自定义 header，故鉴权随 query 传递
 * （access_token / user_id / device_id / client_instance_id；Flops 网关 WS 端点支持 query token）。
 */
const openProjectSocket = (projectId, extraParams = {}) => {
    const wsBase = serverBase().replace(/^http/i, 'ws'); // http→ws, https→wss
    const params = new URLSearchParams();
    const uid = _session?.user_id != null ? String(_session.user_id) : '';
    const tok = String(_session?.access_token || '').trim();
    const dev = String(_session?.device_id || '').trim();
    if (uid) params.set('user_id', uid);
    if (dev) params.set('device_id', dev);
    params.set('client_instance_id', getClientInstanceId());
    if (tok) params.set('access_token', tok);
    // useTaskGraph 传入的 extraParams（device_id / client_instance_id）覆盖上面的默认值
    for (const [k, v] of Object.entries(extraParams || {})) {
        if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
    }
    // Origin is physical desktop identity; extraParams.device_id remains the collaboration/target field.
    params.delete('origin_device_id');
    if (dev) params.set('origin_device_id', dev);
    const qs = params.toString();
    const wsUrl = `${wsBase}/api/flowtask/ws/project/${encodeURIComponent(projectId)}${qs ? `?${qs}` : ''}`;
    return new WebSocket(wsUrl);
};

const fetchProjectEvents = async (projectId, { limit = 50, cursor, signal } = {}) => {
    const query = buildQuery({ limit, cursor });
    const response = await fetch(url(`/projects/${encodeURIComponent(projectId)}/events`) + query,
        { headers: buildAuthHeaders(), signal });
    if (!response.ok) throw new Error(`Activity request failed (${response.status})`);
    const page = await response.json();
    if (!Array.isArray(page.items)) throw new Error('Invalid activity response');
    return page;
};

const taskApi = {
    fetchProjectEvents,
    fetchTasks,
    allocateTaskIds,
    addTask,
    updateTask,
    deleteTask,
    moveTaskToProject,
    openProjectSocket,
};

/** Inspector 委托人候选：从用户参与的项目里聚合 user 频次。 */
const fetchUserCandidates = async ({ fallbackUserOptions = [], signal } = {}) => {
    const fallback = () =>
        Array.from(new Set(fallbackUserOptions.map((u) => String(u)))).map((userId) => ({
            userId,
            count: 1,
        }));
    if (!serverBase()) return fallback();
    try {
        const res = await fetch(url('/projects'), { headers: buildAuthHeaders(), signal });
        if (!res.ok) return fallback();
        const data = await res.json();
        // 网关返回 { projects: [...] }；兼容裸数组
        const projects = Array.isArray(data) ? data : (Array.isArray(data?.projects) ? data.projects : []);
        const freq = new Map();
        projects.forEach((p) => {
            (Array.isArray(p?.users) ? p.users : []).forEach((uid) => {
                const id = String(uid);
                freq.set(id, (freq.get(id) || 0) + 1);
            });
        });
        const list = Array.from(freq.entries()).map(([uid, count]) => ({ userId: uid, count }));
        list.sort((a, b) => b.count - a.count || (a.userId > b.userId ? 1 : -1));
        if (list.length) return list;
    } catch (err) {
        if (err?.name !== 'AbortError') {
            console.warn('[flowtaskCoreInit] fetchUserCandidates failed:', err);
        }
    }
    return fallback();
};

const fetchUserProjects = async ({ throwOnError = false } = {}) => {
    if (!serverBase()) return [];
    try {
        const res = await fetch(url('/projects'), { headers: buildAuthHeaders() });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return Array.isArray(data) ? data : (Array.isArray(data?.projects) ? data.projects : []);
    } catch (err) {
        if (throwOnError) throw err;
        console.warn('[flowtaskCoreInit] fetchUserProjects failed:', err);
        return [];
    }
};

/** 新建项目（侧栏「新建项目」弹窗）。网关 POST /projects（无 id，与 upsert 的 /projects/{id} 区分）。 */
const createProject = async (projectData) => {
    if (!serverBase()) return null;
    let writeOk = false;
    let writeErr = '';
    return runFlowtaskGuardedWrite(
        // K2b: Isolate new-project creation in its own bucket so a failed createProject
        // NEVER contaminates GLOBAL_BUCKET or locks unrelated open projects!
        FLOWTASK_CREATE_PROJECT_BUCKET,
        {
            op: 'create_project',
            targetKey: 'create_project',
            isSuccess: () => ({ ok: writeOk, error: writeErr }),
            onTerminalLocked: () => null,
        },
        async () => {
            try {
                const res = await fetch(url('/projects'), {
                    method: 'POST',
                    headers: getMutationHeaders(),
                    body: JSON.stringify(projectData),
                });
                if (!res.ok) {
                    const txt = await res.text();
                    writeErr = txt || `HTTP ${res.status}`;
                    console.error('[flowtaskCoreInit] createProject failed:', txt);
                    return null;
                }
                const data = await res.json();
                writeOk = true;
                return data?.project || data;
            } catch (err) {
                writeErr = String(err?.message || err);
                console.error('[flowtaskCoreInit] createProject error:', err);
                return null;
            }
        },
    );
};

/** 项目 upsert（EditProjectModal 保存 / 侧栏归档）。网关按 project id 走 POST /projects/{id}。 */
const updateProject = async (projectData) => {
    const pid = projectData?.id != null ? String(projectData.id).trim() : '';
    if (!pid || !serverBase()) return false;
    let writeOk = false;
    let writeErr = '';
    return runFlowtaskGuardedWrite(
        pid,
        {
            op: 'update_project',
            targetKey: `project:${pid}`,
            isSuccess: () => ({ ok: writeOk, error: writeErr }),
            onTerminalLocked: () => false,
        },
        async () => {
            try {
                const res = await fetch(url(`/projects/${encodeURIComponent(pid)}`), {
                    method: 'POST',
                    headers: getMutationHeaders(),
                    body: JSON.stringify(projectData),
                });
                if (!res.ok) {
                    const txt = await res.text();
                    writeErr = txt || `HTTP ${res.status}`;
                    console.error('[flowtaskCoreInit] updateProject failed:', txt);
                    return false;
                }
                writeOk = true;
                return true;
            } catch (err) {
                writeErr = String(err?.message || err);
                console.error('[flowtaskCoreInit] updateProject error:', err);
                return false;
            }
        },
    );
};

/** 删除项目（侧栏右键删除）。网关 DELETE /projects/{id}。 */
const deleteProject = async (projectId) => {
    const pid = projectId != null ? String(projectId).trim() : '';
    if (!pid || !serverBase()) return false;
    let writeOk = false;
    let writeErr = '';
    return runFlowtaskGuardedWrite(
        pid,
        {
            op: 'delete_project',
            targetKey: `project:${pid}`,
            isSuccess: () => ({ ok: writeOk, error: writeErr }),
            onTerminalLocked: () => false,
        },
        async () => {
            try {
                const res = await fetch(url(`/projects/${encodeURIComponent(pid)}`), {
                    method: 'DELETE',
                    headers: getMutationHeaders(),
                });
                if (!res.ok) {
                    const txt = await res.text();
                    writeErr = txt || `HTTP ${res.status}`;
                    console.error('[flowtaskCoreInit] deleteProject failed:', txt);
                    return false;
                }
                writeOk = true;
                return true;
            } catch (err) {
                writeErr = String(err?.message || err);
                console.error('[flowtaskCoreInit] deleteProject error:', err);
                return false;
            }
        },
    );
};

/**
 * 用户信息缓存（昵称/头像）。直连远端 Flops 的 `GET /api/user/{id}`（非 /flowtask 前缀、非 E2E 加密）。
 * 与 FlopsWeb 的 userInfoCache.js 同构：in-flight Promise 缓存去重 + 已解析结果同步缓存，
 * 供 UserNameDisplay / 头像组件首帧同步 peek，避免 remount 先空再闪。
 *
 * 单例模块级缓存——本文件与 ProjectWorkspace.jsx 共用（后者从这里 import），两注入点同一份缓存。
 */
/** @type {Map<string, Promise<any>>} in-flight / 已发起的请求 */
const _userInfoInflight = new Map();
/** @type {Map<string, any>} 已成功拉取的用户信息，供同步 peek */
const _userInfoResolved = new Map();

const normUserId = (id) => (id != null ? String(id) : '');

/** 同步读取已成功缓存的用户信息（无网络）；未拉取过则返回 null */
const peekUserInfo = (id) => {
    const k = normUserId(id);
    if (!k) return null;
    return _userInfoResolved.get(k) ?? null;
};

/** 异步拉取用户信息（并发去重），回调 { nickname, avatarUrl } 或 null */
const requestUserInfo = (id, cb) => {
    const done = typeof cb === 'function' ? cb : () => {};
    const k = normUserId(id);
    const base = serverBase();
    if (!k || !base) {
        done(null);
        return;
    }
    let p = _userInfoInflight.get(k);
    if (!p) {
        p = fetch(`${base}/api/user/${encodeURIComponent(k)}`)
            .then((r) => (r.ok ? r.json() : Promise.reject(r)))
            .then((data) => {
                const info = {
                    nickname: data?.nickname ?? null,
                    avatarUrl: data?.avatarUrl ?? null,
                };
                _userInfoResolved.set(k, info);
                return info;
            })
            .catch((err) => {
                console.warn('[flowtaskCoreInit] requestUserInfo failed:', err);
                _userInfoInflight.delete(k); // 失败后删除，允许下次重试
                throw err;
            });
        _userInfoInflight.set(k, p);
    }
    p.then((info) => done(info)).catch(() => done(null));
};

// 本地偏好存储适配器：把 flowtask-core 的侧栏宽度/未整理区偏好收进统一门面
// window.localSettings（落盘 local-settings.json），无门面时退回 localStorage。字符串语义。
const desktopPreferenceStore = {
    get: (key, fallback = null) => {
        const v = lsGet(key, undefined);
        return v === undefined ? fallback : v;
    },
    set: (key, value) => lsSet(key, value),
    remove: (key) => lsRemove(key),
};

configureFlowTaskCore({
    taskApi,
    getAuthHeaders: buildAuthHeaders,
    getAuthParams,
    getUserId: () => (_session?.user_id ? String(_session.user_id) : null),
    getTimeZone: getUserTimeZone,
    getMutationHeaders,
    peekUserInfo,
    requestUserInfo,
    fetchUserCandidates,
    fetchUserProjects,
    updateProject,
    deleteProject,
    preferenceStore: desktopPreferenceStore,
});

export { taskApi, getMutationHeaders, buildAuthHeaders, fetchUserProjects, createProject, peekUserInfo, requestUserInfo };
