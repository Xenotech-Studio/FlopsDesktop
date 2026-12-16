const DRAFT_VERSION = 2;
const MAX_TEXT_CHARS = 20000;
const MAX_REFS = 32;
const MAX_ATTACHMENTS = 20;

const SAFE_SOURCE_KEYS = new Set([
  'doc_id', 'conversation_id', 'message_role', 'msg_id', 'run_id', 'encrypted',
  'path', 'device_id', 'line_start', 'line_end', 'item_id', 'project_id', 'url',
]);

function cleanString(value, max = 4096) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function sanitizeSource(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  const out = {};
  for (const key of SAFE_SOURCE_KEYS) {
    const value = source[key];
    if (typeof value === 'string') out[key] = value.slice(0, 4096);
    else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) out[key] = value;
  }
  return out;
}

export function sanitizeDraftRef(ref) {
  if (!ref || typeof ref !== 'object') return null;
  const key = cleanString(ref.key, 512).trim();
  const kind = cleanString(ref.kind, 128).trim();
  if (!key || !kind) return null;
  const source = sanitizeSource(ref.source);
  const encryptedConversation = kind.startsWith('conversation') && source.encrypted === true;
  const title = encryptedConversation ? '加密对话引用' : cleanString(ref.title, 1024);
  const mentionText = encryptedConversation
    ? '@加密对话引用'
    : cleanString(ref.mention_text, 1024) || (title ? `@${title}` : '');
  return {
    key,
    kind,
    title,
    mention_text: mentionText,
    content_md: encryptedConversation ? '' : cleanString(ref.content_md, MAX_TEXT_CHARS),
    char_count: encryptedConversation ? 0 : Math.max(0, Number(ref.char_count) || 0),
    source,
    ...(Number.isFinite(ref.captured_at) ? { captured_at: ref.captured_at } : {}),
  };
}

function sanitizeDocument(document, refsByKey) {
  const paragraphs = [];
  for (const rawParagraph of Array.isArray(document) ? document : []) {
    const children = [];
    for (const node of Array.isArray(rawParagraph?.children) ? rawParagraph.children : []) {
      if (typeof node?.text === 'string' && !node.type) {
        children.push({ text: node.text.slice(0, MAX_TEXT_CHARS) });
      } else if (node?.type === 'ref-pill') {
        const refKey = cleanString(node.refKey, 512).trim();
        const ref = refsByKey.get(refKey);
        if (ref && node.refStatus !== 'pending') {
          children.push({
            type: 'ref-pill', refKey,
            mention: cleanString(ref.mention_text || node.mention, 1024),
            title: cleanString(ref.title || node.title, 1024),
            kind: cleanString(ref.kind || node.kind, 128),
            isPointer: !ref.content_md,
            children: [{ text: '' }],
          });
        } else {
          children.push({ text: cleanString(node.mention || node.title, 1024) });
        }
      } else if (node?.type === 'skill-pill') {
        const slug = cleanString(node.slug, 256).trim();
        if (slug) children.push({ type: 'skill-pill', slug, children: [{ text: '' }] });
      } else if (node?.type === 'direct-subagent-pill') {
        const cmd = cleanString(node.command, 32).trim();
        const agentType = cleanString(node.agent_type, 32).trim();
        const deviceId = cleanString(node.device_id, 256).trim();
        const sessionId = cleanString(node.session_id, 256).trim();
        const startTitle = cleanString(node.session_title || node.title, 256).trim();
        const mode = !deviceId
          ? 'auto_resume'
          : node.mode === 'start' && startTitle
            ? 'start'
            : node.mode === 'continue' && sessionId
              ? 'continue'
              : 'pending_session';
        const hasSession = mode === 'start' || mode === 'continue';
        if (cmd && agentType) {
          children.push({
            type: 'direct-subagent-pill',
            command: cmd,
            agent_type: agentType,
            device_id: deviceId,
            device_name: deviceId ? cleanString(node.device_name || deviceId, 256) : '',
            device_display_label: deviceId ? cleanString(node.device_display_label || node.device_name || deviceId, 256) : '',
            device_shared: deviceId ? Boolean(node.device_shared) : false,
            device_token: deviceId ? cleanString(node.device_token || deviceId, 256) : '',
            mode,
            session_id: mode === 'continue' ? sessionId : '',
            session_title: mode === 'start' ? startTitle : (mode === 'continue' && node.session_title ? cleanString(node.session_title, 256) : null),
            session_label: hasSession ? cleanString(node.session_label || (mode === 'start' ? `@new:${startTitle}` : ''), 256) : '',
            cwd: hasSession ? cleanString(node.cwd, 4096) : '',
            background: Boolean(node.background),
            children: [{ text: '' }],
          });
        }
      }
    }
    paragraphs.push({ type: 'paragraph', children: children.length ? children : [{ text: '' }] });
  }
  return paragraphs.length ? paragraphs : [{ type: 'paragraph', children: [{ text: '' }] }];
}

function validRemoteUrl(value) {
  return typeof value === 'string' && /^https?:\/\/[^\s]+$/i.test(value.trim());
}

export function sanitizeDraftAttachment(att, restoring = false) {
  if (!att || typeof att !== 'object') return null;
  const id = cleanString(att.id, 256).trim();
  const name = cleanString(att.name || 'attachment', 1024);
  if (!id) return null;
  const kind = att.kind === 'image' ? 'image' : 'file';
  const cosUrl = validRemoteUrl(att.cosUrl) ? att.cosUrl.trim() : null;
  let status = att.status === 'ready' ? (cosUrl ? 'ready' : 'error') : att.status === 'error' ? 'error' : 'uploading';
  let error = cleanString(att.error, 1024) || null;
  if (att.status === 'ready' && !cosUrl) error = '附件地址已失效，请移除后重新选择文件';
  if (restoring && status === 'uploading') {
    status = 'error';
    error = '上传因应用退出而中断，请移除后重新选择文件';
  }
  return {
    id, name, kind, mimeType: cleanString(att.mimeType, 256),
    size: Number.isFinite(att.size) && att.size >= 0 ? att.size : undefined,
    cosUrl, status, error,
    previewUrl: kind === 'image' && cosUrl ? cosUrl : null,
  };
}

export function createComposerDraft({ document, refs, attachments }) {
  const cleanRefs = [];
  for (const ref of Array.isArray(refs) ? refs : []) {
    const clean = sanitizeDraftRef(ref);
    if (clean && !cleanRefs.some(existing => existing.key === clean.key)) cleanRefs.push(clean);
    if (cleanRefs.length >= MAX_REFS) break;
  }
  const refsByKey = new Map(cleanRefs.map(ref => [ref.key, ref]));
  const cleanAttachments = [];
  for (const att of Array.isArray(attachments) ? attachments : []) {
    const clean = sanitizeDraftAttachment(att, false);
    if (clean) cleanAttachments.push(clean);
    if (cleanAttachments.length >= MAX_ATTACHMENTS) break;
  }
  const cleanDocument = sanitizeDocument(document, refsByKey);
  const usedRefKeys = new Set(cleanDocument.flatMap(p => p.children || []).filter(n => n?.type === 'ref-pill').map(n => n.refKey));
  return {
    version: DRAFT_VERSION,
    document: cleanDocument,
    refs: cleanRefs.filter(ref => usedRefKeys.has(ref.key)),
    attachments: cleanAttachments,
  };
}

export function restoreComposerDraft(raw) {
  if (typeof raw === 'string') {
    const lines = raw ? raw.split('\n') : [''];
    return { version: DRAFT_VERSION, document: lines.map(text => ({ type: 'paragraph', children: [{ text }] })), refs: [], attachments: [] };
  }
  if (!raw || typeof raw !== 'object' || raw.version !== DRAFT_VERSION) return null;
  const draft = createComposerDraft(raw);
  draft.attachments = draft.attachments.map(att => sanitizeDraftAttachment(att, true)).filter(Boolean);
  return draft;
}

export function isComposerDraftEmpty(draft) {
  if (!draft) return true;
  if (draft.attachments?.length || draft.refs?.length) return false;
  return !(draft.document || []).some(p => (p.children || []).some(n => typeof n.text === 'string' && n.text.length > 0 || n.type === 'skill-pill' || n.type === 'direct-subagent-pill'));
}
