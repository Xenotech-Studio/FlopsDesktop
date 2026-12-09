/** Durable input identity survives encryption, multimodal content and replay. */
export function injectionKeys(value) {
  const keys = [];
  const client = value?.client_msg_id || value?.metadata?.client_msg_id || value?.id;
  const message = value?._msg_id;
  if (client) keys.push(`input:${client}`);
  if (message) keys.push(`message:${message}`);
  return keys;
}

export function sameInjection(a, b) {
  const keys = new Set(injectionKeys(a));
  return injectionKeys(b).some(key => keys.has(key));
}

function richText(content) {
  if (Array.isArray(content)) return content.map(richText).filter(Boolean).join('\n');
  if (!content || typeof content !== 'object') return '';
  if (typeof content.text === 'string' && content.text.trim()) return content.text;
  if (content.type === 'ref-pill') return String(content.mention || content.mention_text || content.title || '');
  return Array.isArray(content.children) ? content.children.map(richText).join('') : '';
}

export function injectionText(value) {
  const content = value?.content ?? value?.text;
  const text = typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('') : '';
  if (text.trim()) return text;
  const nestedText = richText(content);
  if (nestedText.trim()) return nestedText;
  if (Array.isArray(content) && content.some(p => p?.type === 'image_url' || p?.type === 'image')) return '图片消息';
  if (Array.isArray(content) && content.some(p => p?.type === 'flops_attachment')) return '附件消息';
  if (value?.metadata?.flops_attachments?.length) return '附件消息';
  if (value?.metadata?.flops_refs?.length) return '引用消息';
  if (value?.content_ciphertext || value?.decrypt_error || value?.metadata?.decrypt_error ||
      value?.metadata?.flops_refs_ciphertext || value?.metadata?.flops_refs_decryption_error) return '消息暂时无法解密，请解锁会话后重试';
  // Unknown structured payloads are not proof of an empty shell. Keep them
  // visible until a renderer understands their format, and retain the payload.
  if (content && typeof content === 'object' &&
      (!Array.isArray(content) || content.some(p => p &&
        (p.type !== 'text' || typeof p.text !== 'string' || p.text.trim())))) return '富内容消息';
  return '';
}

export function injectionBlock(value) {
  return { ...value, type: 'user_injection', arrival: 'injection',
    client_msg_id: value?.client_msg_id || value?.metadata?.client_msg_id || value?.id,
    _msg_id: value?._msg_id };
}

export function upsertInjection(blocks, value) {
  const block = injectionBlock(value);
  if (!injectionText(block)) return blocks;
  const index = blocks.findIndex(b => b?.type === 'user_injection' && sameInjection(b, block));
  if (index < 0) return [...blocks, block];
  return blocks.map((b, i) => i === index ? { ...b, ...block } : b);
}

export function injectionBlocks(messages) {
  return messages.flatMap(message => {
    if (message?.role === 'user' && message.arrival === 'injection') return [message];
    return Array.isArray(message?.blocks) ? message.blocks.filter(b => b?.type === 'user_injection') : [];
  });
}

export function reconcileInjections(pending, blocks) {
  const next = pending.filter(item => !blocks.some(block => injectionText(block) && sameInjection(item, block)));
  return next.length === pending.length ? pending : next;
}

function addTaskEventKeys(target, value) {
  if (!value || typeof value !== 'object') return;
  const ev = value.task_event && typeof value.task_event === 'object' ? value.task_event : value;
  const msgId = typeof value._msg_id === 'string' && value._msg_id.trim() ? value._msg_id.trim() : '';
  if (msgId) target.add(`te-msg:${msgId}`);
  const notifId = typeof ev.notification_id === 'string' && ev.notification_id.trim() ? ev.notification_id.trim() : '';
  if (notifId) {
    target.add(`te-notif:${notifId}`);
    target.add(`te-msg:task-event-${notifId}`);
  }
  const kind = typeof ev.kind === 'string' ? ev.kind.trim() : '';
  if (kind === 'external_wait') {
    const waitId = typeof ev.wait_id === 'string' && ev.wait_id.trim() ? ev.wait_id.trim() : '';
    const phase = typeof ev.phase === 'string' && ev.phase.trim() ? ev.phase.trim() : '';
    if (waitId && phase) {
      target.add(`te-xwait:${waitId}:${phase}`);
      target.add(`te-notif:xwait:${waitId}:${phase}`);
      target.add(`te-msg:task-event-xwait:${waitId}:${phase}`);
    }
  } else if (!msgId && !notifId) {
    const taskId = typeof ev.task_id === 'string' && ev.task_id.trim() ? ev.task_id.trim() : '';
    const phase = typeof ev.phase === 'string' && ev.phase.trim() ? ev.phase.trim() : '';
    if (taskId) target.add(`te-task:${kind}:${taskId}:${phase}`);
  }
}

export function taskEventKeys(value) {
  const keys = new Set();
  addTaskEventKeys(keys, value);
  return [...keys];
}

export function sameTaskEvent(a, b) {
  const keysA = new Set();
  addTaskEventKeys(keysA, a);
  if (keysA.size === 0) return false;
  const keysB = new Set();
  addTaskEventKeys(keysB, b);
  for (const key of keysB) {
    if (keysA.has(key)) return true;
  }
  return false;
}

function mergeTaskEventObject(prevEv, nextEv) {
  if (!prevEv || typeof prevEv !== 'object') return nextEv;
  if (!nextEv || typeof nextEv !== 'object') return prevEv;
  if (!nextEv.core_projection && prevEv.core_projection) {
    return { ...nextEv, core_projection: prevEv.core_projection };
  }
  return nextEv;
}

export function upsertTaskEventBlock(blocks, eventPayload) {
  if (!eventPayload || !eventPayload.task_event) return blocks;
  const stableId =
    eventPayload._msg_id ||
    (eventPayload.task_event?.notification_id
      ? `task-event-${eventPayload.task_event.notification_id}`
      : null);
  const nextBlock = {
    _msg_id: stableId,
    type: 'task_event',
    task_event: eventPayload.task_event,
    content: eventPayload.content,
    arrival: eventPayload.arrival || 'injection',
  };
  const existingIdx = blocks.findIndex(b => b?.type === 'task_event' && sameTaskEvent(b, nextBlock));
  if (existingIdx < 0) return [...blocks, nextBlock];
  return blocks.map((b, idx) =>
    idx === existingIdx
      ? {
          ...b,
          ...nextBlock,
          _msg_id: nextBlock._msg_id || b._msg_id || null,
          task_event: mergeTaskEventObject(b.task_event, nextBlock.task_event),
        }
      : b,
  );
}

export function upsertTriggerTaskEventMessage(messages, eventPayload) {
  if (!eventPayload || !eventPayload.task_event) return messages;
  const stableId =
    eventPayload._msg_id ||
    (eventPayload.task_event?.notification_id
      ? `task-event-${eventPayload.task_event.notification_id}`
      : null);
  const localCard = {
    _msg_id: stableId,
    role: 'task_event',
    content: typeof eventPayload.content === 'string' ? eventPayload.content : '',
    task_event: eventPayload.task_event,
    arrival: 'trigger',
  };
  if (!Array.isArray(messages)) return [localCard];
  const idx = messages.findIndex(m => m?.role === 'task_event' && sameTaskEvent(m, localCard));
  if (idx >= 0) {
    return messages.map((m, i) =>
      i === idx
        ? {
            ...m,
            ...localCard,
            _msg_id: localCard._msg_id || m._msg_id || null,
            task_event: mergeTaskEventObject(m.task_event, localCard.task_event),
          }
        : m,
    );
  }
  return [...messages, localCard];
}

export function withoutPersistedInjections(blocks, messages) {
  if (!Array.isArray(blocks) || blocks.length === 0) return blocks;
  let hasCandidate = false;
  for (let i = 0; i < blocks.length; i++) {
    const t = blocks[i]?.type;
    if (t === 'user_injection' || t === 'task_event') {
      hasCandidate = true;
      break;
    }
  }
  if (!hasCandidate) return blocks;
  const persisted = injectionBlocks(messages);
  const persistedTaskKeys = new Set();
  if (Array.isArray(messages)) {
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg || typeof msg !== 'object') continue;
      if (msg.role === 'task_event') {
        addTaskEventKeys(persistedTaskKeys, msg);
      } else if (Array.isArray(msg.blocks)) {
        for (let j = 0; j < msg.blocks.length; j++) {
          if (msg.blocks[j]?.type === 'task_event') {
            addTaskEventKeys(persistedTaskKeys, msg.blocks[j]);
          }
        }
      }
    }
  }
  const next = blocks.filter(block => {
    if (block?.type === 'user_injection') {
      return !persisted.some(saved => injectionText(saved) && sameInjection(block, saved));
    }
    if (block?.type === 'task_event' && persistedTaskKeys.size > 0) {
      const bKeys = taskEventKeys(block);
      return !bKeys.some(k => persistedTaskKeys.has(k));
    }
    return true;
  });
  return next.length === blocks.length ? blocks : next;
}
