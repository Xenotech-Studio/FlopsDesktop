import { shouldShowTabUnread } from './manualUnreadHold.mjs';

/**
 * 与顶部对话 tab（ChatTab.jsx）完全同源的会话状态解析与折叠项目汇总纯逻辑。
 *
 * 真实状态种类与优先级（与顶部 tab 一致，不臆造任何额外状态）：
 *   1. 正交音频态：audible（「正在播放声音」，来源 window.flopsCore.conversationAudio）
 *   2. 三选一互斥主状态，优先级严格为：
 *      streaming（「回复生成中」） > tasks（「有未完成后台任务」） > unread（「有新回复」）
 *
 * 展示顺序对齐顶部 tab：audible 在左，主状态按优先级依次排列。
 */
export const CONVERSATION_STATUS_ORDER = Object.freeze([
  'audible',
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
  const streaming = Boolean(panelStreamingById?.[id]);
  const hasTasks = !streaming && hasConversationRunningTasks(panelRunningTasksById, id);
  const unread = shouldShowTabUnread({
    tabId: id,
    activeConversationId: activeId,
    tabStreaming: streaming,
    tabHasTasks: hasTasks,
    unreadById: panelUnreadById,
    holdById: manualUnreadHoldById,
  });
  const primaryStatus = streaming ? 'streaming' : hasTasks ? 'tasks' : unread ? 'unread' : null;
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

export function buildCollapsedProjectAriaLabel(projectName, totalCount, statusSummary) {
  const name = String(projectName || '(未命名项目)');
  const summary = statusSummary?.ariaSummary || '';
  if (!summary) return undefined;
  const total = Number.isFinite(Number(totalCount)) ? Number(totalCount) : 0;
  return `${name}，${summary}，共 ${total} 个对话`;
}
