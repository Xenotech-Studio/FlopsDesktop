// All destinations use the shared uncollapsed list; neither end wraps.
// A collapsed selection keeps its position in the full order as the anchor.
// With fewer than two visible tabs, arrows are disabled even for that anchor.
export function adjacentConversation(conversations, activeId, delta, orderedConversations = conversations) {
  if (conversations.length < 2) return undefined;
  const index = conversations.findIndex(c => c.id === activeId);
  if (index >= 0) return conversations[index + (delta < 0 ? -1 : 1)];
  const anchor = orderedConversations.findIndex(c => c.id === activeId);
  if (anchor < 0) return undefined;
  const visibleIds = new Set(conversations.map(c => c.id));
  const step = delta < 0 ? -1 : 1;
  for (let i = anchor + step; i >= 0 && i < orderedConversations.length; i += step) {
    if (visibleIds.has(orderedConversations[i].id)) return orderedConversations[i];
  }
  return undefined;
}

export function conversationTabBadges(conversations, activeId, getBinding, orderedConversations = conversations) {
  const badges = new Map();
  conversations.slice(0, 9).forEach((c, i) => {
    if (getBinding(`chat.tab.select.${i + 1}`) === `Nav+${i + 1}`) {
      badges.set(c.id, { number: i + 1 });
    }
  });
  for (const [delta, action, direction, key] of [
    [-1, 'previous', 'left', 'ArrowLeft'], [1, 'next', 'right', 'ArrowRight'],
  ]) {
    const target = adjacentConversation(conversations, activeId, delta, orderedConversations);
    if (target && getBinding(`chat.tab.${action}`) === `Nav+${key}`) {
      badges.set(target.id, { ...badges.get(target.id), direction });
    }
  }
  return badges;
}
