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
    configureFlowTaskCore,
    getClientInstanceId,
} from './flowtask-core';
import { lsGet, lsSet, lsRemove } from './lib/localSettings.js';

/** 由渲染层（TaskPlanningTab effect）在 session 变化时回填 */
let _session = null;
export function setFlowtaskSession(session) {
    _session = session || null;
}
export function getFlowtaskSession() {
    return _session;
}

const serverBase = () =>
    String(_session?.server_base_url || '').trim().replace(/\/$/, '');

const url = (path) => `${serverBase()}/api/flowtask${path}`;

const buildAuthHeaders = () => {
    const tok = String(_session?.access_token || '').trim();
    const dev = String(_session?.device_id || '').trim();
    const headers = { 'X-Client-Instance-Id': getClientInstanceId() };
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

const fetchTasks = ({ projectId, onlyMine = false } = {}, onResult = () => {}) => {
    // Desktop 网关仅支持按 project_id 拉取；onlyMine 视图未启用
    const query = {};
    if (projectId) query.project_id = projectId;

    fetch(url('/tasks') + buildQuery(query), { headers: buildAuthHeaders() })
        .then((r) => r.json())
        .then((data) => {
            // 网关把上游裸数组包了一层：{ tasks: [...] }
            const list = Array.isArray(data) ? data : (Array.isArray(data?.tasks) ? data.tasks : []);
            onResult(list);
        })
        .catch((err) => {
            console.error('[flowtaskCoreInit] fetchTasks failed:', err);
            onResult([]);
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
    try {
        const res = await fetch(url('/add_task'), {
            method: 'POST',
            headers: getMutationHeaders(),
            body: JSON.stringify(taskBody),
        });
        if (!res.ok) {
            console.error('[flowtaskCoreInit] add_task failed:', await res.text());
            return false;
        }
        const data = await res.json();
        const createdId = data?.task?.id != null ? String(data.task.id) : null;
        if (!createdId) {
            console.error('[flowtaskCoreInit] add_task: response missing task.id', data);
            return false;
        }
        return createdId;
    } catch (err) {
        console.error('[flowtaskCoreInit] add_task error:', err);
        return false;
    }
};

const updateTask = async (taskBody) => {
    // 后端 update_tasks 显式拒绝携带 project_id：从后端加载的存量 task 本身就带该字段，
    // 拖动/编辑保存会把整个 task 对象发回 → 400。发送前统一剔除（新建 task 亦不受影响）。
    // users 同样剔除：diff-sync 回传的 users 会触发后端"不能移除自己"的负责人改写校验，
    // 负责人非当前用户的任务会整体 400；位置/relPos 更新与 users 无关。
    let payload = taskBody;
    if (taskBody && typeof taskBody === 'object') {
        const { project_id: _omitProjectId, users: _omitUsers, ...rest } = taskBody;
        payload = rest;
    }
    try {
        const res = await fetch(url('/update_tasks'), {
            method: 'POST',
            headers: getMutationHeaders(),
            body: JSON.stringify(payload),
        });
        if (!res.ok) {
            console.error('[flowtaskCoreInit] update_tasks failed:', await res.text());
        }
    } catch (err) {
        console.error('[flowtaskCoreInit] update_tasks error:', err);
    }
};

const deleteTask = async (taskId) => {
    try {
        const res = await fetch(url('/delete_task'), {
            method: 'POST',
            headers: getMutationHeaders(),
            body: JSON.stringify({ task_id: taskId }),
        });
        if (!res.ok) {
            console.error('[flowtaskCoreInit] delete_task failed:', await res.text());
            return false;
        }
        return true;
    } catch (err) {
        console.error('[flowtaskCoreInit] delete_task error:', err);
        return false;
    }
};

const moveTaskToProject = async (taskId, targetProjectId, globalPosition) => {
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
            console.error('[flowtaskCoreInit] move_task_to_project failed:', text);
            return { ok: false, error: text };
        }
        const result = await res.json();
        return { ok: true, result };
    } catch (err) {
        console.error('[flowtaskCoreInit] move_task_to_project error:', err);
        return { ok: false, error: String(err) };
    }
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
    const qs = params.toString();
    const wsUrl = `${wsBase}/api/flowtask/ws/project/${encodeURIComponent(projectId)}${qs ? `?${qs}` : ''}`;
    return new WebSocket(wsUrl);
};

const taskApi = {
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

const fetchUserProjects = async () => {
    if (!serverBase()) return [];
    try {
        const res = await fetch(url('/projects'), { headers: buildAuthHeaders() });
        if (!res.ok) return [];
        const data = await res.json();
        return Array.isArray(data) ? data : (Array.isArray(data?.projects) ? data.projects : []);
    } catch (err) {
        console.warn('[flowtaskCoreInit] fetchUserProjects failed:', err);
        return [];
    }
};

/**
 * 用户信息缓存。Desktop MVP 暂无用户昵称/头像系统接入 —— peek 返回 null、request 回调 null，
 * UserNameDisplay 等组件回退展示 userId。后续可接 core IPC 的用户档案查询。
 */
const peekUserInfo = () => null;
const requestUserInfo = (_id, cb) => {
    if (typeof cb === 'function') cb(null);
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
    getMutationHeaders,
    peekUserInfo,
    requestUserInfo,
    fetchUserCandidates,
    fetchUserProjects,
    preferenceStore: desktopPreferenceStore,
});

export { taskApi, getMutationHeaders, buildAuthHeaders, fetchUserProjects };
