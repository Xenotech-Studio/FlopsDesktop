function integer(value) {
  return Number.isInteger(value) ? value : null;
}

/** Load older raw-message pages until the active summary boundary is present. */
export async function loadRawMessagesThroughIndex({
  targetIndex,
  initialMessages,
  initialWindow,
  pageSize,
  fetchPage,
  shouldContinue = () => true,
}) {
  const target = integer(targetIndex);
  let before = integer(initialWindow?.viewStart);
  const total = integer(initialWindow?.total);
  if (target == null || target < 0 || before == null || before < 0 || total == null || total < 0) return null;
  let messages = Array.isArray(initialMessages) ? initialMessages : [];
  let window = { ...initialWindow };
  if (target >= before && target < before + messages.length) return { messages, window };
  if (target >= before || typeof fetchPage !== "function") return null;

  for (let page = 0; before > target && page < 100; page += 1) {
    if (!shouldContinue()) return null;
    const data = await fetchPage({ before_index: before, limit: pageSize });
    if (!shouldContinue()) return null;
    const older = Array.isArray(data?.messages) ? data.messages : [];
    const remote = data?.window;
    const nextStart = integer(remote?.returned_start);
    if (integer(remote?.total) !== total || nextStart == null || nextStart >= before || older.length === 0) return null;
    messages = [...older, ...messages];
    before = nextStart;
    window = {
      total,
      viewStart: nextStart,
      hasOlder: !!remote.has_older,
      userCountBefore: integer(remote.user_count_before) ?? 0,
    };
  }
  if (before > target || target >= before + messages.length) return null;
  return { messages, window };
}
