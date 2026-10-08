/** Desktop admission gate; keep asynchronous metadata lookup outside the atomic pill insertion. */
export async function insertExternalReferenceIntoComposer(ref, { isCurrent, getConversation, composer, records, insertRef }) {
  if (!isCurrent() || !composer.current) return { success: false, reason: 'cancelled' };
  try {
    const meta = await getConversation();
    if (!meta?.conversation) return { success: false, reason: 'unavailable' };
    // Core explicitly reports null only after resolving K_conv. Fail closed with older Core versions.
    if (meta.conversation.encrypted && meta.conversation.locked_reason !== null) return { success: false, reason: 'encrypted_unavailable' };
    if (meta.conversation.locked_reason) return { success: false, reason: 'unavailable' };
    if (!isCurrent() || !composer.current) return { success: false, reason: 'cancelled' };
    if (composer.current.getRefKeys().includes(ref.key) && records.current.has(ref.key)) return { success: true, outcome: 'already_present' };
    const mentions = new Set([...records.current.values()].map(r => r.mention_text));
    let mention = ref.mention_text;
    for (let n = 2; mentions.has(mention); n++) mention = `${ref.mention_text} (${n})`;
    return insertRef({ ...ref, mention_text: mention }) === true ? { success: true, outcome: 'inserted' } : { success: false, reason: 'unavailable' };
  } catch (_) { return { success: false, reason: 'unavailable' }; }
}
