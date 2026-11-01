// Arrow navigation includes collapsed tabs and clamps at either end.
export function adjacentConversation(conversations, activeId, delta) {
  const index = conversations.findIndex(c => c.id === activeId);
  if (index < 0) return undefined;
  return conversations[index + (delta < 0 ? -1 : 1)];
}

export function conversationTabBadges(conversations, activeId, getBinding) {
  const badges = new Map();
  conversations.filter(c => !c.collapsed).slice(0, 9).forEach((c, i) => {
    if (getBinding(`chat.tab.select.${i + 1}`) === `Nav+${i + 1}`) {
      badges.set(c.id, { number: i + 1 });
    }
  });
  for (const [delta, action, direction, key] of [
    [-1, 'previous', 'left', 'ArrowLeft'], [1, 'next', 'right', 'ArrowRight'],
  ]) {
    const target = adjacentConversation(conversations, activeId, delta);
    if (target && getBinding(`chat.tab.${action}`) === `Nav+${key}`) {
      badges.set(target.id, { ...badges.get(target.id), direction });
    }
  }
  return badges;
}
