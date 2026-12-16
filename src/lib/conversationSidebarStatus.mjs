import { shouldShowTabUnread } from './manualUnreadHold.mjs';

/**
 * 与顶部对话 tab（ChatTab.jsx）完全同源的会话状态解析与折叠项目汇总纯逻辑。
 *
 * 真实状态种类与优先级（与顶部 tab 一致，不臆造任何额外状态）：
 *   1. 正交音频态：audible（「正在播放声音」，来源 window.flopsCore.conversationAudio）
 *   2. 四选一互斥主状态，优先级严格为：
 *      awaiting_user（「等待你回应」） > streaming（「回复生成中」） > tasks（「有未完成后台任务」） > unread（「有新回复」）
 *
 * 展示顺序对齐顶部 tab：audible 在左，主状态按优先级依次排列。
 */
export const CONVERSATION_STATUS_ORDER = Object.freeze([
  'audible',
  'awaiting_user',
  'streaming',
  'tasks',
  'unread',
]);

export const CONVERSATION_STATUS_META = Object.freeze({
  audible: Object.freeze({
    key: 'audible',
    label: '正在播放声音',
    projectCountLabel: (count) => `${count} 个对话正在播放声音`,
  }),
  awaiting_user: Object.freeze({
    key: 'awaiting_user',
    label: '等待你回应',
    projectCountLabel: (count) => `${count} 个对话等待你回应`,
  }),
  streaming: Object.freeze({
    key: 'streaming',
    label: '回复生成中',
    projectCountLabel: (count) => `${count} 个对话回复生成中`,
  }),
  tasks: Object.freeze({
    key: 'tasks',
    label: '有未完成后台任务',
    projectCountLabel: (count) => `${count} 个对话有未完成后台任务`,
  }),
  unread: Object.freeze({
    key: 'unread',
    label: '有新回复',
    projectCountLabel: (count) => `${count} 个对话有新回复`,
  }),
});

export function reduceAwaitingUserFromInboxEvent(prev, ev) {
  const base = prev && typeof prev === 'object' ? prev : {};
  if (!ev || typeof ev !== 'object') return base;
  if (ev.type === 'inbox_snapshot') {
    // awaiting_user 为 null（服务端不完整快照）或缺失（旧服务端）时保留原态，绝不误清
    if (ev.awaiting_user && typeof ev.awaiting_user === 'object' && !Array.isArray(ev.awaiting_user)) {
      return Object.fromEntries(
        Object.entries(ev.awaiting_user).filter(([, v]) => v === true),
      );
    }
    return base;
  }
  if (ev.type === 'conversation_awaiting_user' && ev.conversation_id != null) {
    const id = normalizeConversationId(ev.conversation_id);
    if (!id) return base;
    if (ev.awaiting) {
      if (base[id] === true) return base;
      return { ...base, [id]: true };
    }
    if (!(id in base)) return base;
    const { [id]: _removed, ...rest } = base;
    return rest;
  }
  return base;
}

export function mergeAwaitingUserFromConversations(prev, list) {
  const base = prev && typeof prev === 'object' ? prev : {};
  if (!Array.isArray(list) || list.length === 0) return base;
  let changed = false;
  const next = { ...base };
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    if (!Object.prototype.hasOwnProperty.call(c, 'chat_v2_awaiting_user')) continue;
    const id = normalizeConversationId(c.id);
    if (!id) continue;
    if (c.chat_v2_awaiting_user) {
      if (next[id] !== true) {
        next[id] = true;
        changed = true;
      }
    } else if (id in next) {
      delete next[id];
      changed = true;
    }
  }
  return changed ? next : base;
}

export function normalizeConversationId(id) {
  if (id == null) return '';
  return String(id).trim();
}

export function hasConversationAudio(audibleConversations, conversationId) {
  const id = normalizeConversationId(conversationId);
  if (!id || !audibleConversations) return false;
  if (typeof audibleConversations.has === 'function') {
    return Boolean(audibleConversations.has(id));
  }
  if (Array.isArray(audibleConversations)) {
    return audibleConversations.some((item) => normalizeConversationId(item) === id);
  }
  if (typeof audibleConversations === 'object') {
    return Boolean(audibleConversations[id]);
  }
  return false;
}

export function hasConversationRunningTasks(panelRunningTasksById, conversationId) {
  const id = normalizeConversationId(conversationId);
  if (!id || !panelRunningTasksById || typeof panelRunningTasksById !== 'object') return false;
  const tasks = panelRunningTasksById[id];
  return Boolean(tasks && typeof tasks === 'object' && Object.keys(tasks).length > 0);
}

/**
 * 解析单条对话的真实顶部 tab 语义状态。
 */
export function resolveConversationStatus(
  conversationId,
  {
    panelAwaitingUserById = null,
    panelStreamingById = null,
    panelRunningTasksById = null,
    panelUnreadById = null,
    manualUnreadHoldById = null,
    audibleConversations = null,
    activeConversationId = '',
  } = {},
) {
  const id = normalizeConversationId(conversationId);
  if (!id) {
    return {
      primaryStatus: null,
      audible: false,
      statusLabel: '',
      ariaDescription: undefined,
    };
  }
  const activeId = normalizeConversationId(activeConversationId);
  // 等待用户回应优先级最高，且打开会话不清除（直到作答/确认/失效）。
  const awaitingUser = Boolean(panelAwaitingUserById?.[id]);
  const streaming = !awaitingUser && Boolean(panelStreamingById?.[id]);
  const hasTasks = !awaitingUser && !streaming && hasConversationRunningTasks(panelRunningTasksById, id);
  const unread = !awaitingUser && shouldShowTabUnread({
    tabId: id,
    activeConversationId: activeId,
    tabStreaming: streaming,
    tabHasTasks: hasTasks,
    unreadById: panelUnreadById,
    holdById: manualUnreadHoldById,
  });
  const primaryStatus = awaitingUser
    ? 'awaiting_user'
    : streaming
      ? 'streaming'
      : hasTasks
        ? 'tasks'
        : unread
          ? 'unread'
          : null;
  const audible = hasConversationAudio(audibleConversations, id);
  const statusLabel = primaryStatus ? CONVERSATION_STATUS_META[primaryStatus].label : '';
  const ariaDescription =
    [statusLabel, audible ? CONVERSATION_STATUS_META.audible.label : '']
      .filter(Boolean)
      .join('，') || undefined;

  return {
    primaryStatus,
    audible,
    statusLabel,
    ariaDescription,
  };
}

/**
 * 汇总折叠项目内所有层级（含文件夹与未分组）的对话状态计数：
 * - 按对话 ID 去重；
 * - 严格沿用顶部 tab 状态语义（streaming > tasks > unread；audible 正交独立计数）；
 * - 若数据未完整加载 / 分页未知（complete === false），绝不伪造局部计数，直接返回空项；
 * - 计数为 0 的状态不输出。
 */
export function summarizeProjectConversationStatuses(
  conversations,
  statusContext = {},
  { complete = true } = {},
) {
  const counts = {
    audible: 0,
    awaiting_user: 0,
    streaming: 0,
    tasks: 0,
    unread: 0,
  };
  if (!complete || !Array.isArray(conversations) || conversations.length === 0) {
    return {
      complete: Boolean(complete),
      counts,
      items: [],
      ariaSummary: '',
    };
  }

  const seenIds = new Set();
  for (const conv of conversations) {
    const id = normalizeConversationId(conv?.id);
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const { primaryStatus, audible } = resolveConversationStatus(id, statusContext);
    if (audible) counts.audible += 1;
    if (primaryStatus) counts[primaryStatus] += 1;
  }

  const items = [];
  for (const key of CONVERSATION_STATUS_ORDER) {
    const count = counts[key];
    if (count > 0) {
      const meta = CONVERSATION_STATUS_META[key];
      items.push({
        key,
        count,
        label: meta.label,
        description: meta.projectCountLabel(count),
      });
    }
  }

  return {
    complete: true,
    counts,
    items,
    ariaSummary: items.map((item) => item.description).join('，'),
  };
}

const VISUAL_PRIMARY_STATUS_ORDER = Object.freeze([
  'awaiting_user',
  'streaming',
  'tasks',
  'unread',
]);

/**
 * 将折叠项目的全量状态汇总收敛为「信息极简」展示模型：
 *   - 音频（audible）正交独立：有声音播放时以轻量喇叭提示；
 *   - 主视觉状态按真实优先级（streaming > tasks > unread）只取最高优 1 项以同款图标呈现，
 *     仅当该主状态计数 > 1 时附安静的同行数字（不出现多列彩色下标）；
 *   - 其余次级活跃状态收敛为 5px 语义微圆点，既保留「还有后台任务 / 未读」的信号，
 *     又避免在单行堆叠多组图标与数字；
 *   - 完整明细继续由 tooltip（title）、aria-label 与点击展开项目树提供可发现路径。
 */
export function buildCollapsedProjectMinimalSummary(statusSummary) {
  if (!statusSummary || statusSummary.complete === false || !Array.isArray(statusSummary.items) || statusSummary.items.length === 0) {
    return {
      hasStatus: false,
      audible: null,
      primary: null,
      secondary: [],
    };
  }

  const byKey = new Map(statusSummary.items.map((item) => [item.key, item]));
  const audibleItem = byKey.get('audible') || null;
  const visualItems = VISUAL_PRIMARY_STATUS_ORDER
    .map((key) => byKey.get(key))
    .filter(Boolean);

  const primaryItem = visualItems[0] || null;
  const secondaryItems = visualItems.slice(1);

  return {
    hasStatus: Boolean(audibleItem || primaryItem),
    audible: audibleItem
      ? {
          ...audibleItem,
          showCount: !primaryItem && audibleItem.count > 1,
        }
      : null,
    primary: primaryItem
      ? {
          ...primaryItem,
          showCount: primaryItem.count > 1,
        }
      : null,
    secondary: secondaryItems,
  };
}

export function buildCollapsedProjectAriaLabel(projectName, totalCount, statusSummary) {
  const name = String(projectName || '(未命名项目)');
  if (statusSummary?.complete === false) return undefined;
  const total = Number.isFinite(Number(totalCount)) ? Number(totalCount) : 0;
  const summary = statusSummary?.ariaSummary || '';
  if (summary) {
    return `${name}，${summary}，共 ${total} 个对话`;
  }
  return `${name}，共 ${total} 个对话`;
}

export function buildProjectRowTooltip(
  projectName,
  totalCount,
  statusSummary,
  { expanded = false } = {},
) {
  const name = String(projectName || '(未命名项目)');
  const complete = statusSummary ? statusSummary.complete !== false : true;
  if (!complete) return name;
  const total = Number.isFinite(Number(totalCount)) ? Number(totalCount) : 0;
  const summary = !expanded ? (statusSummary?.ariaSummary || '') : '';
  if (summary) {
    return `${name} · ${summary} · 共 ${total} 个对话`;
  }
  return `${name} · 共 ${total} 个对话`;
}
