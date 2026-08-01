/**
 * 飞书同步 API（Desktop → Flops 代理 → flowdoc-server /api/feishu/*）。
 *
 * 与 FlowDoc 网页版 `src/apis/feishuSync.js` 同契约，两处差异：
 *   1. 网页版走同源相对路径 `/api/feishu/*`；Desktop 没有同源后端，全部挂到
 *      `serverBaseUrl` 上的 Flops 代理（代理把请求原样转给 flowdoc-server，
 *      并按调用方 Authorization 解析 FlowDoc 用户）。
 *   2. OAuth 不能顶层跳转（Electron 里跳走就回不来了）：这里只返回 authorize_url，
 *      由调用方经 shell.openExternal 丢给系统浏览器；`redirect` 字段刻意不传，
 *      让 flowdoc-server 回调后渲染自带的「可关闭本页面返回应用」成功页。
 *
 * 多目标模型：一篇 FlowDoc 可配多个 sync target；每个 target = 用某个飞书凭证推到某篇飞书文档。
 */
import * as Y from 'yjs';
import { yTextToSlateElement } from '@slate-yjs/core';
import { slateNodesToMarkdown } from '../flowdoc-editor-core/markdown.js';
import { lsGetJSON, lsSetJSON } from './localSettings.js';

const _PUSH_TIMEOUT_MS = 180000; // 推送最长等 3 分钟；超时则中止，让 UI 恢复
// 压缩上传耗时更长（每个视频十几~几十秒），单独放宽超时到 10 分钟。
const _PUSH_TIMEOUT_COMPRESS_MS = 600000;

async function _json(resp) {
  try {
    return await resp.json();
  } catch {
    return null;
  }
}

// ── 最近用过的知识库父文档（本地偏好缓存，仅便捷选择用）──────────────────────────
// 走 localSettings（Electron 渲染端的本地偏好门面）而非 localStorage：网页版那份直接用
// localStorage，Desktop 里读不到/写不进，最近列表会永远是空的。
const _RECENT_WIKI_KEY = 'flowdoc.feishu.recentWikiParents';
const _RECENT_WIKI_MAX = 10;

/** 读最近验证通过的 wiki 父文档，返回 [{url, title}]（最新在前）；异常/无数据返回 []。 */
export function getRecentWikiParents() {
  try {
    const arr = lsGetJSON(_RECENT_WIKI_KEY, []);
    return Array.isArray(arr)
      ? arr
          .filter((x) => x && typeof x.url === 'string' && x.url)
          .map((x) => ({ url: x.url, title: x.title || '' }))
      : [];
  } catch {
    return [];
  }
}

/** 追加一条到最前，按 url 去重，保留最近 N 条，写回本地偏好。返回最新列表。 */
export function addRecentWikiParent(url, title) {
  const u = String(url || '').trim();
  if (!u) return getRecentWikiParents();
  try {
    const list = getRecentWikiParents().filter((x) => x.url !== u);
    list.unshift({ url: u, title: title || '' });
    const trimmed = list.slice(0, _RECENT_WIKI_MAX);
    lsSetJSON(_RECENT_WIKI_KEY, trimmed);
    return trimmed;
  } catch {
    return getRecentWikiParents();
  }
}

/**
 * 从飞书 wiki 链接里抠 node_token（与 flowdoc-server `_WIKI_URL_RE` 同规则）。
 * 用于把「用户粘贴的链接」与「按 node_token 拼出来的链接」归一到同一把去重键——
 * 同一节点的链接域名/query 各异（xxx.feishu.cn/wiki/T?from=…），裸字符串比不出重复。
 */
export function wikiNodeTokenFromUrl(url) {
  const m = /\/wiki\/([A-Za-z0-9]+)/.exec(String(url || ''));
  return m ? m[1] : '';
}

/** 由 node_token 拼出可被 verify-wiki-parent 识别的 wiki 链接（同 sync.feishu_docx_url 的域名惯例）。 */
export function wikiUrlFromNodeToken(nodeToken) {
  const t = String(nodeToken || '').trim();
  return t ? `https://feishu.cn/wiki/${t}` : '';
}

/**
 * 归一化 /sync/{docId}/wiki-parents 的候选：服务端按 external_ref 反查飞书知识库实时算出来，
 * 不依赖建目标时有没有留档，所以**存量目标同样有效**（这是主路径）。
 * 每条含 kind：'child'=父文档自己的节点（新文档建在父文档下）／'sibling'=父文档的上级节点
 * （与父文档同级）。返回形状与 wikiParentsFromTargets 一致，多一个 kind。
 */
export function wikiParentsFromServer(parents) {
  const seen = new Set();
  const out = [];
  for (const p of Array.isArray(parents) ? parents : []) {
    if (!p || typeof p !== 'object') continue;
    const nodeToken = String(p.node_token || '').trim();
    const spaceId = String(p.space_id || '').trim();
    if (!nodeToken || !spaceId || seen.has(nodeToken)) continue;
    seen.add(nodeToken);
    out.push({
      url: String(p.url || '').trim() || wikiUrlFromNodeToken(nodeToken),
      title: String(p.title || '').trim(),
      node_token: nodeToken,
      space_id: spaceId,
      credential_id: String(p.credential_id || '').trim(),
      kind: p.kind === 'child' ? 'child' : 'sibling',
    });
  }
  return out;
}

/**
 * 【回落路径】从一篇文档的同步目标里挑出「建在知识库下」的那些，还原其 wiki 父节点。
 * 返回 [{url, title, node_token, space_id, credential_id, kind:'sibling'}]，按 node_token 去重。
 *
 * 字段由 flowdoc-server 的 `_public_target` 给：wiki_space_id / wiki_parent_node_token /
 * wiki_parent_url（建目标时落库，仅「在知识库节点下新建」那条路有值）。链接优先用服务端拼好的
 * wiki_parent_url，缺了才本地拼——两边同一格式，且都能被 /oauth/verify-wiki-parent 解回去。
 * 存量目标（补列之前建的）两列为 NULL，这里跳过 —— 所以只在服务端还没上 /wiki-parents 端点
 * （404）时才用它兜底，正常走 wikiParentsFromServer。
 */
export function wikiParentsFromTargets(targets) {
  const seen = new Set();
  const out = [];
  for (const t of Array.isArray(targets) ? targets : []) {
    if (!t || typeof t !== 'object') continue;
    const nodeToken = String(t.wiki_parent_node_token || '').trim();
    const spaceId = String(t.wiki_space_id || t.space_id || '').trim();
    if (!nodeToken || !spaceId) continue;
    if (seen.has(nodeToken)) continue;
    seen.add(nodeToken);
    out.push({
      url: String(t.wiki_parent_url || '').trim() || wikiUrlFromNodeToken(nodeToken),
      title: String(t.wiki_parent_title || '').trim(),
      node_token: nodeToken,
      space_id: spaceId,
      credential_id: String(t.credential_id || '').trim(),
      kind: 'sibling',
    });
  }
  return out;
}

/**
 * 扫描 markdown 里「20MB<size≤100MB 的视频/音频附件」——这些超过飞书 20MB 上限、但可尝试压缩后上传。
 * 附件形态：[name](url "flopsfile:display:mime:size")，size 为字节（第 3 段）。返回 [{filename, sizeMB}]。
 */
export function scanCompressibleVideos(markdown) {
  const md = typeof markdown === 'string' ? markdown : '';
  const re = /\[([^\]]*)\]\(([^ )]+)\s+"flopsfile:([^"]*)"\)/g;
  const out = [];
  let m;
  while ((m = re.exec(md)) !== null) {
    const parts = (m[3] || '').split(':'); // display:mime:size
    const mime = parts[1] || '';
    const size = parseInt(parts[2] || '', 10);
    if (!(mime.startsWith('video/') || mime.startsWith('audio/'))) continue;
    if (!Number.isFinite(size)) continue;
    if (size > 20 * 1024 * 1024 && size <= 100 * 1024 * 1024) {
      out.push({ filename: m[1] || 'video', sizeMB: +(size / 1024 / 1024).toFixed(1) });
    }
  }
  return out;
}

/**
 * 向已挂载的编辑器要当前 Slate 内容（Editor.jsx 的 getSlateDocData/slateDocDataResponse 桥）。
 * 该文档没挂载（Cowriter 懒挂载：没被切到过的 tab 不挂）时 800ms 内无人应答 → null。
 */
function requestSlateNodes(docId) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const handler = (ev) => {
      if (ev.detail && ev.detail.docId === docId && !done) {
        done = true;
        if (timer) clearTimeout(timer);
        window.removeEventListener('slateDocDataResponse', handler, true);
        resolve(ev.detail.docData);
      }
    };
    timer = setTimeout(() => {
      if (!done) {
        done = true;
        window.removeEventListener('slateDocDataResponse', handler, true);
        resolve(null);
      }
    }, 800);
    window.addEventListener('slateDocDataResponse', handler, true);
    window.dispatchEvent(new CustomEvent('getSlateDocData', { detail: { docId }, bubbles: true }));
  });
}

export function createFeishuSyncApi({ serverBaseUrl = '', getAuthHeaders = null } = {}) {
  const root = String(serverBaseUrl || '')
    .trim()
    .replace(/\/$/, '');
  const feishuBase = root ? `${root}/api/feishu` : '/api/feishu';
  const flowdocBase = root ? `${root}/api/flowdoc` : '/api/flowdoc';

  const authHeaders = (includeContentType) => {
    const h = typeof getAuthHeaders === 'function' ? { ...(getAuthHeaders() || {}) } : {};
    if (includeContentType) h['Content-Type'] = 'application/json';
    return h;
  };

  async function _get(path) {
    const resp = await fetch(`${feishuBase}${path}`, { headers: authHeaders(false) });
    const body = await _json(resp);
    if (!resp.ok) {
      const e = new Error((body && body.detail) || `HTTP ${resp.status}`);
      e.status = resp.status;
      e.body = body;
      throw e;
    }
    return body;
  }

  async function _send(method, path, payload, timeoutMs) {
    // 可选客户端超时（AbortController）：即使连接卡住，UI 也能退出"同步中"，不会永远转圈。
    const ctrl = timeoutMs ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const resp = await fetch(`${feishuBase}${path}`, {
        method,
        headers: authHeaders(true),
        body: payload === undefined ? undefined : JSON.stringify(payload),
        signal: ctrl ? ctrl.signal : undefined,
      });
      return { ok: resp.ok, status: resp.status, body: await _json(resp) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * 从服务端 head 快照解码出 markdown —— 不依赖该文档是否挂载在编辑器里。复用
   * markdownToYDocSnapshot.js 同款 yjs + @slate-yjs/core：拉快照字节 → 套进 Y.Doc →
   * content(XmlText) → yTextToSlateElement → slateNodesToMarkdown。
   * 拉不到（网络/权限）时抛错，由调用方中止推送——绝不能用空内容把飞书文档清空。
   */
  async function getDocMarkdownFromSnapshot(docId) {
    const resp = await fetch(`${flowdocBase}/doc/${encodeURIComponent(docId)}/snapshot`, {
      headers: authHeaders(false),
    });
    if (!resp.ok) throw new Error(`取文档快照失败（HTTP ${resp.status}）`);
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (!buf.length) return ''; // 空文档（还没写过任何内容）
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, buf);
    const shared = ydoc.get('content', Y.XmlText);
    const root_ = yTextToSlateElement(shared);
    const nodes = (root_ && root_.children) || [];
    return slateNodesToMarkdown(Array.isArray(nodes) ? nodes : []);
  }

  /**
   * 取文档 markdown：优先问已挂载的编辑器（含未落盘的实时编辑），没挂载则回落到服务端快照。
   * 两条路都拿不到就抛错，不返回空串——空串推上去等于清空飞书文档。
   */
  async function getDocMarkdown(docId) {
    const nodes = await requestSlateNodes(docId);
    if (Array.isArray(nodes)) return slateNodesToMarkdown(nodes);
    return getDocMarkdownFromSnapshot(docId);
  }

  /** 文档标题：走 Flops 已有的 /api/flowdoc/tree/item 代理（返回 {success, id, name}）。 */
  async function fetchDocName(docId) {
    try {
      const r = await fetch(`${flowdocBase}/tree/item/${encodeURIComponent(docId)}`, {
        headers: authHeaders(false),
      });
      if (!r.ok) return '';
      const data = await r.json();
      return (data && typeof data.name === 'string' ? data.name : '') || '';
    } catch {
      return '';
    }
  }

  function _pushBody({
    content,
    title,
    snapshotSid = null,
    force = false,
    incremental = true,
    compressVideos = false,
  }) {
    return {
      format: 'markdown',
      content,
      title: title || '',
      flowdoc_snapshot_sid: snapshotSid,
      force,
      incremental,
      compress_videos: !!compressVideos,
    };
  }
  const _pushTimeout = (opts) =>
    opts && opts.compressVideos ? _PUSH_TIMEOUT_COMPRESS_MS : _PUSH_TIMEOUT_MS;

  return {
    // ── 内容 / 元信息 ───────────────────────────────────────────────────────
    getDocMarkdown,
    getDocMarkdownFromSnapshot,
    fetchDocName,

    // ── 凭证 ────────────────────────────────────────────────────────────────
    listCredentials: () => _get('/oauth/credentials'),
    deleteCredential: (id) => _send('DELETE', `/oauth/credentials/${encodeURIComponent(id)}`),
    updateCredentialLabel: (id, label) =>
      _send('PUT', `/oauth/credentials/${encodeURIComponent(id)}`, { label }),

    // ── 浏览某凭证下可访问的飞书文档 ──────────────────────────────────────────
    listFeishuDocuments: (credentialId, folderToken = null) => {
      const q = new URLSearchParams({ credential_id: credentialId, only_docx: 'true' });
      if (folderToken) q.set('folder_token', folderToken);
      return _get(`/oauth/documents?${q.toString()}`);
    },

    // 校验粘贴的飞书文档链接：后端解析 docx id 并用该凭证读取，确认存在且账号可访问。
    // 统一 200 + { ok, document_id?, title?, url?, error?, detail? }。
    verifyFeishuDocument: (credentialId, url) =>
      _send('POST', '/oauth/verify-document', { credential_id: credentialId, url }),

    // 校验作为「知识库父节点」的 wiki 链接：解析出 space_id + node_token（供在其下新建 docx）。
    verifyWikiParent: (credentialId, url) =>
      _send('POST', '/oauth/verify-wiki-parent', { credential_id: credentialId, url }),

    // ── 目标 ────────────────────────────────────────────────────────────────
    listTargets: (docId) => _get(`/sync/${encodeURIComponent(docId)}/targets`),
    // 该文档的同步目标在飞书知识库里的位置（供「新建子文档」推荐父节点）。服务端按
    // external_ref 反查飞书，存量目标没留档 wiki 列也能还原；老服务端没这个端点 → 404，
    // 调用方回落到只认留档字段的 wikiParentsFromTargets。
    listWikiParents: (docId) => _get(`/sync/${encodeURIComponent(docId)}/wiki-parents`),
    createTarget: (docId, payload) =>
      _send('POST', `/sync/${encodeURIComponent(docId)}/targets`, payload),
    deleteTarget: (targetId) => _send('DELETE', `/sync/targets/${encodeURIComponent(targetId)}`),

    // ── 推送 / 拉取 ──────────────────────────────────────────────────────────
    pushTarget: (targetId, opts) =>
      _send(
        'POST',
        `/sync/targets/${encodeURIComponent(targetId)}/push`,
        _pushBody(opts),
        _pushTimeout(opts),
      ),
    pushAll: (docId, opts) =>
      _send(
        'POST',
        `/sync/${encodeURIComponent(docId)}/push-all`,
        _pushBody(opts),
        _pushTimeout(opts),
      ),
    pullTarget: (targetId) => _send('POST', `/sync/targets/${encodeURIComponent(targetId)}/pull`),

    // ── OAuth 引导 ───────────────────────────────────────────────────────────
    /**
     * 发起授权：返回 authorize_url（调用方用系统浏览器打开）。
     * 每条凭证都用用户自己的飞书应用：app_id + app_secret 必填（无"默认应用"）。
     * 不传 access_token / redirect：后端从 Authorization 头解析用户（Flops 代理透传本机 token），
     * 回调后渲染 flowdoc-server 自带的成功页，提示用户关掉浏览器标签回到应用。
     */
    async startFeishuOAuth({ appId, appSecret } = {}) {
      const payload = {
        app_id: String(appId || '').trim(),
        app_secret: String(appSecret || '').trim(),
      };
      const { ok, status, body } = await _send('POST', '/oauth/login', payload);
      if (!ok || !body || !body.authorize_url) {
        const err = new Error((body && body.detail) || `发起授权失败（HTTP ${status}）`);
        err.status = status;
        throw err;
      }
      return body.authorize_url;
    },

    /**
     * 对已有凭证重新授权：复用其绑定的飞书应用，换新 token + 更新 scope（如新增的 wiki:wiki）。
     * 后端按同一 (用户, open_id) upsert 覆盖同一条凭证，credential_id 不变，故 target 不受影响。
     */
    async startReauth(credentialId) {
      const { ok, status, body } = await _send(
        'POST',
        `/oauth/credentials/${encodeURIComponent(credentialId)}/reauth`,
        {},
      );
      if (!ok || !body || !body.authorize_url) {
        const err = new Error((body && body.detail) || `发起重新授权失败（HTTP ${status}）`);
        err.status = status;
        throw err;
      }
      return body.authorize_url;
    },
  };
}
