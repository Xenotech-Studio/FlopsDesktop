/**
 * 「同步管理」模态框（通用同步子系统，多目标；目前平台为飞书云文档）——从 FlowDoc 网页版移植。
 *   - 列出本文档的所有同步目标（飞书文档链接 / 凭证 / 创建者 / 状态 / 漂移），逐个"推送"/"拉取"/"删除"
 *   - "推送到全部"
 *   - "添加同步目标"引导流程：选飞书账号(凭证/新授权) → 选目标文档(新建/绑定已有) → 创建
 *   - 拉取暂为占位（敬请期待）
 * 单向 FlowDoc → 飞书；内容用 slateNodesToMarkdown 导出。
 *
 * 与网页版的两处差异（详见 lib/flowdocFeishuApi.js）：
 *   1. 所有请求经 `api` 注入（Desktop 无同源后端，需带 serverBaseUrl + Flops token）；
 *   2. OAuth 不顶层跳转，而是把 authorize_url 交给系统浏览器（onOpenExternal），
 *      用户在浏览器里授权完回到应用点「我已完成授权」刷新账号列表。
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';

import { useEscClaim } from '../lib/escClaimRegistry.js';
import {
  getRecentWikiParents,
  addRecentWikiParent,
  scanCompressibleVideos,
  wikiNodeTokenFromUrl,
  wikiParentsFromTargets,
} from '../lib/flowdocFeishuApi.js';
import { lsGet, lsSet } from '../lib/localSettings.js';
import './FeishuSyncModal.css';

const _COMPRESS_PREF_KEY = 'flowdoc.feishu.compressPref'; // '' 每次问 | 'always' | 'never'

// 用户自定义飞书应用需配置的回调地址（填进应用「安全设置 → 重定向 URL」）
const FEISHU_REDIRECT_URI = 'https://doc.xenotech.studio/api/feishu/oauth/callback';

function fmtTime(ts) {
  if (!ts) return '—';
  try {
    return new Date(ts * 1000).toLocaleString();
  } catch {
    return String(ts);
  }
}
const STATUS_LABEL = { ok: '已同步', syncing: '同步中', error: '失败', never: '未同步' };

export default function FeishuSyncModal({
  isOpen,
  onClose,
  docId,
  parentDocId = null,
  api,
  onOpenExternal,
  onChanged,
}) {
  const [loading, setLoading] = useState(false);
  const [targets, setTargets] = useState([]);
  const [credentials, setCredentials] = useState([]);
  const [docName, setDocName] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null); // {type, text}
  const [view, setView] = useState('list'); // list | add | auth
  // 视频压缩确认弹窗：{candidates:[{filename,sizeMB}], resolve}；resolve(true/false) 继续推送
  const [compressPrompt, setCompressPrompt] = useState(null);
  // 授权飞书账号：用用户自己的飞书应用（app_id + app_secret）
  const [appId, setAppId] = useState('');
  const [appSecret, setAppSecret] = useState('');
  // 授权页已丢给系统浏览器：显示「我已完成授权」回来刷新
  const [awaitingOAuth, setAwaitingOAuth] = useState(false);
  // 添加流程
  const [addStep, setAddStep] = useState('cred'); // cred | doc
  const [selCred, setSelCred] = useState(null);
  const [docMode, setDocMode] = useState('new'); // new | existing
  const [newTitle, setNewTitle] = useState('');
  // 新建：创建为知识库子文档
  const [wikiSub, setWikiSub] = useState(false);
  const [wikiLink, setWikiLink] = useState('');
  const [wikiParent, setWikiParent] = useState(null); // 验证通过：{space_id, node_token, title}
  const [recentWiki, setRecentWiki] = useState([]); // 最近用过的 wiki 父文档 [{url,title}]
  // 父文档（宿主 / 上级）自己用的 wiki 父节点，勾选「知识库子文档」后按 parentDocId 现拉
  const [parentWiki, setParentWiki] = useState([]);
  const [wikiDropOpen, setWikiDropOpen] = useState(false);
  // 绑定已有：粘贴链接 → 验证
  const [linkInput, setLinkInput] = useState('');
  const [verifiedDoc, setVerifiedDoc] = useState(null); // 验证通过：{document_id, title, url}

  const refresh = useCallback(async () => {
    if (!docId || !api) return;
    setLoading(true);
    setMsg(null);
    try {
      const [t, c, name] = await Promise.all([
        api.listTargets(docId),
        api.listCredentials(),
        api.fetchDocName(docId),
      ]);
      setTargets(t.targets || []);
      setCredentials(c.credentials || []);
      setDocName(name || '');
    } catch (e) {
      setMsg({
        type: 'err',
        text: e.status === 401 ? '未登录或登录已过期。' : '加载失败：' + e.message,
      });
    } finally {
      setLoading(false);
    }
  }, [docId, api]);

  useEffect(() => {
    if (isOpen && docId) {
      setView('list');
      setAwaitingOAuth(false);
      void refresh();
    }
  }, [isOpen, docId, refresh]);

  /**
   * Esc 关闭。认领必须走注册表而非只靠 aria-modal：本弹窗在 keydown 上自关，
   * 同一次按键走到 ChatTab 的 window gate 时 DOM 里已没有 aria-modal 节点（React
   * 在两个监听之间就地 flush 卸载），只有 useEscClaim 的「release 推迟一个宏任务」
   * 能兜住，否则这一下 Esc 关完弹窗还会顺手把侧边栏打开。
   */
  useEscClaim(isOpen);
  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (ev) => {
      if (ev.key !== 'Escape') return;
      if (compressPrompt) return; // 压缩确认叠在上层时先不接管
      onClose?.();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, compressPrompt, onClose]);

  const openExternal = useCallback(
    (url) => {
      if (typeof onOpenExternal === 'function') onOpenExternal(url);
      else window.open(url, '_blank', 'noopener,noreferrer');
    },
    [onOpenExternal],
  );

  // ── 视频压缩确认 ──────────────────────────────────────────────────────────
  // 扫描 md 里 20~100MB 的视频；无候选直接不压；按 localStorage 偏好 always/never 直接决定，
  // 否则弹窗问用户，返回 Promise<boolean>（是否压缩）。
  const resolveCompress = useCallback((md) => {
    const candidates = scanCompressibleVideos(md);
    if (!candidates.length) return Promise.resolve(false);
    const pref = String(lsGet(_COMPRESS_PREF_KEY, '') || '');
    if (pref === 'always') return Promise.resolve(true);
    if (pref === 'never') return Promise.resolve(false);
    return new Promise((resolve) => setCompressPrompt({ candidates, resolve }));
  }, []);

  const answerCompress = useCallback((compress, remember) => {
    if (remember) lsSet(_COMPRESS_PREF_KEY, compress ? 'always' : 'never');
    setCompressPrompt((p) => {
      if (p) p.resolve(compress);
      return null;
    });
  }, []);

  // ── 推送 ────────────────────────────────────────────────────────────────
  const doPushTarget = useCallback(
    async (targetId, force = false, compressVideos = null) => {
      if (busy && compressVideos === null) return; // 漂移重试(compressVideos 已定)允许重入
      setBusy(true);
      setMsg(null);
      try {
        const md = await api.getDocMarkdown(docId);
        const cv = compressVideos === null ? await resolveCompress(md) : compressVideos;
        if (cv) setMsg({ type: 'ok', text: '正在压缩视频并同步，请耐心等待（每个视频约十几~几十秒）…' });
        const { ok, body } = await api.pushTarget(targetId, {
          content: md,
          title: docName,
          force,
          compressVideos: cv,
        });
        if (ok) {
          const s = body.diff_summary || {};
          setMsg({
            type: 'ok',
            text:
              s.mode === 'incremental'
                ? `增量同步成功：改 ${s.updated}、增 ${s.added}、删 ${s.deleted}，未变 ${s.unchanged}。`
                : `全量同步成功：写入 ${body.blocks_written} 块，图片 ${body.images_uploaded} 张。`,
          });
          await refresh();
          onChanged && onChanged();
        } else if (body?.error === 'feishu_auth_required') {
          setMsg({ type: 'err', text: '凭证失效，请重新授权该飞书账号。' });
          setView('auth');
        } else if (body?.error === 'feishu_drift') {
          if (
            window.confirm(
              `飞书端被改过（版本 ${body.last_revision}→${body.current_revision}），覆盖将丢失其改动，是否继续？`,
            )
          ) {
            return doPushTarget(targetId, true, cv);
          }
          setMsg({ type: 'err', text: '已取消（飞书端有改动）。' });
        } else {
          setMsg({ type: 'err', text: `推送失败：${body?.detail || ''}` });
        }
      } catch (e) {
        setMsg({
          type: 'err',
          text:
            e.name === 'AbortError'
              ? '推送耗时过长已中止，服务器可能仍在同步，请稍后刷新查看状态。'
              : '推送异常：' + e.message,
        });
      } finally {
        setBusy(false);
      }
    },
    [busy, api, docId, docName, refresh, onChanged, resolveCompress],
  );

  const doPushAll = useCallback(
    async (force = false, compressVideos = null) => {
      if (busy && compressVideos === null) return;
      setBusy(true);
      setMsg(null);
      try {
        const md = await api.getDocMarkdown(docId);
        const cv = compressVideos === null ? await resolveCompress(md) : compressVideos;
        if (cv) setMsg({ type: 'ok', text: '正在压缩视频并同步，请耐心等待（每个视频约十几~几十秒）…' });
        const { ok, body } = await api.pushAll(docId, {
          content: md,
          title: docName,
          force,
          compressVideos: cv,
        });
        if (ok && body) {
          const drift = (body.results || []).some((r) => !r.ok && r.error === 'feishu_drift');
          if (drift && !force && window.confirm('部分目标的飞书端被改过，覆盖将丢失其改动，是否对全部强制覆盖？')) {
            return doPushAll(true, cv);
          }
          setMsg({
            type: body.failed ? 'err' : 'ok',
            text: `推送到全部：${body.succeeded} 成功 / ${body.total}${body.failed ? `，${body.failed} 失败` : ''}。`,
          });
          await refresh();
          onChanged && onChanged();
        } else {
          setMsg({ type: 'err', text: `推送失败：${body?.detail || ''}` });
        }
      } catch (e) {
        setMsg({
          type: 'err',
          text:
            e.name === 'AbortError'
              ? '推送耗时过长已中止，服务器可能仍在同步，请稍后刷新查看状态。'
              : '推送异常：' + e.message,
        });
      } finally {
        setBusy(false);
      }
    },
    [busy, api, docId, docName, refresh, onChanged, resolveCompress],
  );

  const doPull = useCallback(() => {
    setMsg({ type: 'err', text: '从飞书拉取到 FlowDoc 的功能敬请期待 🚧' });
  }, []);

  const doDelete = useCallback(
    async (targetId) => {
      if (busy || !window.confirm('确定删除这个同步目标？（不会删除飞书里的文档）')) return;
      setBusy(true);
      try {
        await api.deleteTarget(targetId);
        await refresh();
        onChanged && onChanged();
      } finally {
        setBusy(false);
      }
    },
    [busy, api, refresh, onChanged],
  );

  // ── 授权飞书账号（用用户自己的飞书应用）────────────────────────────────────
  const openAuth = useCallback(() => {
    setView('auth');
    setAppId('');
    setAppSecret('');
    setAwaitingOAuth(false);
    setMsg(null);
  }, []);

  const doStartOAuth = useCallback(async () => {
    if (busy) return;
    if (!(appId.trim() && appSecret.trim())) {
      setMsg({ type: 'err', text: '请填写 App ID 和 App Secret。' });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const url = await api.startFeishuOAuth({ appId: appId.trim(), appSecret: appSecret.trim() });
      openExternal(url);
      setAwaitingOAuth(true);
      setMsg({ type: 'ok', text: '已在系统浏览器中打开飞书授权页。授权完成后回到这里点「我已完成授权」。' });
    } catch (e) {
      setMsg({ type: 'err', text: '发起授权失败：' + e.message });
    } finally {
      setBusy(false);
    }
  }, [busy, api, appId, appSecret, openExternal]);

  const doReauth = useCallback(
    async (c) => {
      if (busy) return;
      setBusy(true);
      setMsg(null);
      try {
        const url = await api.startReauth(c.credential_id);
        openExternal(url);
        setAwaitingOAuth(true);
        setMsg({ type: 'ok', text: '已在系统浏览器中打开飞书授权页。授权完成后回到这里点「我已完成授权」。' });
      } catch (e) {
        setMsg({ type: 'err', text: '重新授权失败：' + e.message });
      } finally {
        setBusy(false);
      }
    },
    [busy, api, openExternal],
  );

  /** 浏览器里授权完回来：重新拉凭证列表（凭证已落在服务端） */
  const doFinishOAuth = useCallback(async () => {
    if (busy) return;
    setAwaitingOAuth(false);
    setBusy(true);
    try {
      const c = await api.listCredentials();
      const list = c.credentials || [];
      setCredentials(list);
      setView(list.length ? 'add' : 'auth');
      if (list.length) {
        setAddStep('cred');
        setSelCred((prev) => prev || list[0]?.credential_id || null);
        setMsg({ type: 'ok', text: `已授权 ${list.length} 个飞书账号。` });
      } else {
        setMsg({ type: 'err', text: '还没有查到新凭证。请确认浏览器里的授权已完成，然后再试一次。' });
      }
    } catch (e) {
      setMsg({ type: 'err', text: '刷新失败：' + e.message });
    } finally {
      setBusy(false);
    }
  }, [busy, api]);

  const doDeleteCredential = useCallback(
    async (c) => {
      if (busy) return;
      const name = c.label || c.feishu_name || c.credential_id.slice(0, 8);
      if (
        !window.confirm(
          `删除飞书账号「${name}」？\n\n` +
            `· 只想更新令牌 / 权限的话，用「重新授权」即可，不必删除。\n` +
            `· 删除只移除该账号，用它同步的目标不会被删，但会变成「凭证失效」，可单独删除或重新添加账号后重绑。`,
        )
      )
        return;
      setBusy(true);
      setMsg(null);
      try {
        await api.deleteCredential(c.credential_id);
        if (selCred === c.credential_id) setSelCred(null);
        await refresh();
        onChanged && onChanged();
        setMsg({ type: 'ok', text: `已删除飞书账号「${name}」。` });
      } catch (e) {
        setMsg({ type: 'err', text: '删除失败：' + e.message });
      } finally {
        setBusy(false);
      }
    },
    [busy, api, selCred, refresh, onChanged],
  );

  // ── 添加流程 ──────────────────────────────────────────────────────────────
  const openAdd = useCallback(() => {
    setView('add');
    setAddStep('cred');
    setSelCred(credentials[0]?.credential_id || null);
    setDocMode('new');
    setNewTitle(docName || '');
    setWikiSub(false);
    setWikiLink('');
    setWikiParent(null);
    setRecentWiki(getRecentWikiParents());
    setWikiDropOpen(false);
    setLinkInput('');
    setVerifiedDoc(null);
    setMsg(null);
  }, [credentials, docName]);

  const gotoDocStep = useCallback(() => {
    if (!selCred) return;
    setAddStep('doc');
  }, [selCred]);

  const switchDocMode = useCallback((mode) => {
    setDocMode(mode);
    setLinkInput('');
    setVerifiedDoc(null);
    setMsg(null);
    setWikiSub(false);
    setWikiLink('');
    setWikiParent(null);
    setWikiDropOpen(false);
  }, []);

  /**
   * 勾上「创建为知识库子文档」后，去父文档的同步目标里找它自己挂在哪个 wiki 节点下——
   * 子文档十有八九要跟父文档放同一个知识库分支，省得用户再回飞书复制一遍链接。
   * 只在勾选后才发这一次请求（弹窗打开时不预取）；失败/无父文档/父文档没配知识库都静默跳过，
   * 下拉里照旧只剩本地最近用过的那几条。
   */
  useEffect(() => {
    const pid = String(parentDocId || '').trim();
    if (!isOpen || !wikiSub || !api || !pid || pid === docId || !credentials.length) {
      setParentWiki([]);
      return undefined;
    }
    let cancelled = false;
    (async () => {
      try {
        const r = await api.listTargets(pid);
        if (!cancelled) setParentWiki(wikiParentsFromTargets(r && r.targets));
      } catch {
        if (!cancelled) setParentWiki([]); // 父文档拉不到就当没有，不打扰用户
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, wikiSub, api, parentDocId, docId, credentials.length]);

  /**
   * 下拉候选 = 本地最近用过的 + 父文档的知识库父节点（后者带「父文档」标记）。
   * 去重键取 wiki node_token 而非裸 url：同一节点的链接可能是 xxx.feishu.cn/wiki/T?from=…，
   * 与这里按 token 拼出的 https://feishu.cn/wiki/T 字面不同但指向同一处。
   * 父文档那侧还要按当前选中的凭证过滤——别的账号的知识库节点，用这个账号验证必然失败。
   */
  const wikiOptions = useMemo(() => {
    const seen = new Set();
    const keyOf = (u) => wikiNodeTokenFromUrl(u) || String(u || '').trim();
    const out = [];
    for (const it of recentWiki) {
      const k = keyOf(it.url);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push({ url: it.url, title: it.title, fromParent: false });
    }
    for (const it of parentWiki) {
      if (selCred && it.credential_id && it.credential_id !== selCred) continue;
      const k = keyOf(it.url);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push({ url: it.url, title: it.title, fromParent: true });
    }
    return out;
  }, [recentWiki, parentWiki, selCred]);

  const hasParentWikiOption = useMemo(() => wikiOptions.some((x) => x.fromParent), [wikiOptions]);

  const doVerifyWikiParent = useCallback(
    async (explicitUrl) => {
      if (busy || !selCred) return;
      const url = (typeof explicitUrl === 'string' ? explicitUrl : wikiLink).trim();
      if (!url) {
        setMsg({ type: 'err', text: '请粘贴知识库(/wiki/…)链接。' });
        return;
      }
      setWikiDropOpen(false);
      setBusy(true);
      setMsg(null);
      setWikiParent(null);
      try {
        const { ok, body } = await api.verifyWikiParent(selCred, url);
        if (ok && body?.ok) {
          setWikiParent({ space_id: body.space_id, node_token: body.node_token, title: body.title });
          setRecentWiki(addRecentWikiParent(url, body.title)); // 验证通过才入缓存
        } else if (body?.error === 'feishu_auth_required' || body?.error === 'wiki_scope_required') {
          setMsg({ type: 'err', text: body?.detail || '需要重新授权该飞书账号。' });
          setView('auth');
        } else {
          setMsg({ type: 'err', text: body?.detail || '验证失败，请检查知识库链接。' });
        }
      } catch (e) {
        setMsg({ type: 'err', text: '验证异常：' + e.message });
      } finally {
        setBusy(false);
      }
    },
    [busy, api, selCred, wikiLink],
  );

  const pickRecentWiki = useCallback(
    (item) => {
      setWikiLink(item.url);
      setWikiDropOpen(false);
      doVerifyWikiParent(item.url); // 选后自动验证并填入
    },
    [doVerifyWikiParent],
  );

  const doVerifyDoc = useCallback(async () => {
    if (busy || !selCred) return;
    const url = linkInput.trim();
    if (!url) {
      setMsg({ type: 'err', text: '请粘贴飞书文档链接。' });
      return;
    }
    setBusy(true);
    setMsg(null);
    setVerifiedDoc(null);
    try {
      const { ok, body } = await api.verifyFeishuDocument(selCred, url);
      if (ok && body?.ok) {
        setVerifiedDoc({ document_id: body.document_id, title: body.title, url: body.url });
      } else if (body?.error === 'feishu_auth_required' || body?.error === 'wiki_scope_required') {
        // 凭证失效 / 缺知识库权限 → 引导重新授权（会更新 scope）
        setMsg({ type: 'err', text: body?.detail || '需要重新授权该飞书账号。' });
        setView('auth');
      } else {
        setMsg({ type: 'err', text: body?.detail || '验证失败，请检查链接。' });
      }
    } catch (e) {
      setMsg({ type: 'err', text: '验证异常：' + e.message });
    } finally {
      setBusy(false);
    }
  }, [busy, api, selCred, linkInput]);

  const doCreateTarget = useCallback(async () => {
    if (busy || !selCred) return;
    if (docMode === 'existing' && !verifiedDoc) {
      setMsg({ type: 'err', text: '请先粘贴链接并点「验证」。' });
      return;
    }
    if (docMode === 'new' && wikiSub && !wikiParent) {
      setMsg({ type: 'err', text: '请先验证知识库父节点链接。' });
      return;
    }
    let payload;
    if (docMode === 'new') {
      payload = { credential_id: selCred, create_new: true, title: newTitle || docName || '未命名文档' };
      if (wikiSub && wikiParent) {
        payload.wiki_space_id = wikiParent.space_id;
        payload.wiki_parent_node_token = wikiParent.node_token;
      }
    } else {
      payload = { credential_id: selCred, external_ref: verifiedDoc.document_id, external_url: verifiedDoc.url };
    }
    setBusy(true);
    setMsg(null);
    try {
      const { ok, body } = await api.createTarget(docId, payload);
      if (ok) {
        setView('list');
        await refresh();
        onChanged && onChanged();
        setMsg({ type: 'ok', text: '已添加同步目标，可点"推送"同步内容。' });
      } else if (body?.error === 'duplicate_target')
        setMsg({ type: 'err', text: '该飞书文档已被绑定，请勿重复添加。' });
      else if (body?.error === 'feishu_auth_required') {
        setMsg({ type: 'err', text: '凭证失效，请重新授权该飞书账号。' });
        setView('auth');
      } else setMsg({ type: 'err', text: '创建失败：' + (body?.detail || '') });
    } catch (e) {
      setMsg({ type: 'err', text: '创建异常：' + e.message });
    } finally {
      setBusy(false);
    }
  }, [
    busy,
    api,
    selCred,
    docMode,
    newTitle,
    docName,
    verifiedDoc,
    wikiSub,
    wikiParent,
    docId,
    refresh,
    onChanged,
  ]);

  if (!isOpen) return null;

  return (
    <>
      <div
        className="feishu-sync-overlay"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
        onContextMenu={(e) => e.stopPropagation()}
      >
        <div className="feishu-sync-modal" role="dialog" aria-modal="true">
          <div className="feishu-sync-modal__header">
            <span className="feishu-sync-modal__title">
              {view === 'add' ? '添加同步目标' : view === 'auth' ? '授权飞书账号' : '同步管理'}
            </span>
            <button className="feishu-sync-modal__close" onClick={onClose} aria-label="关闭">
              ×
            </button>
          </div>

          <div className="feishu-sync-modal__body">
            {loading ? <div className="feishu-sync-modal__loading">加载中…</div> : null}

            {/* ───── 列表视图 ───── */}
            {!loading && view === 'list' && (
              <>
                {targets.length === 0 ? (
                  <p className="feishu-sync-modal__hint">
                    还没有同步目标。点下方"添加同步目标"，把这篇文档推送到一篇飞书云文档（可绑多个）。
                  </p>
                ) : (
                  targets.map((t) => (
                    <div key={t.target_id} className="feishu-sync-target">
                      <div className="feishu-sync-target__main">
                        <span className={`feishu-sync-pill feishu-sync-pill--${t.last_status}`}>
                          {STATUS_LABEL[t.last_status] || t.last_status}
                        </span>
                        <button
                          type="button"
                          className="feishu-sync-row__link"
                          onClick={() => openExternal(t.external_url)}
                        >
                          飞书文档 ↗
                        </button>
                        {t.drifted ? (
                          <span className="feishu-sync-drift-tag" title="飞书端在上次同步后被改过">
                            ⚠ 有外部改动
                          </span>
                        ) : null}
                      </div>
                      <div className="feishu-sync-target__meta">
                        账号：{t.credential_label || t.credential_feishu_name || '—'} · 上次：
                        {fmtTime(t.last_synced_at)}
                        {t.last_status === 'error' && t.last_error ? (
                          <span className="feishu-sync-target__err"> · {t.last_error}</span>
                        ) : null}
                      </div>
                      <div className="feishu-sync-target__actions">
                        <button
                          className="feishu-sync-btn feishu-sync-btn--sm feishu-sync-btn--primary"
                          disabled={busy}
                          onClick={() => doPushTarget(t.target_id)}
                        >
                          推送
                        </button>
                        <button
                          className="feishu-sync-btn feishu-sync-btn--sm feishu-sync-btn--ghost"
                          disabled={busy}
                          onClick={doPull}
                          title="飞书 → FlowDoc（敬请期待）"
                        >
                          拉取
                        </button>
                        <button
                          className="feishu-sync-btn feishu-sync-btn--sm feishu-sync-btn--danger"
                          disabled={busy}
                          onClick={() => doDelete(t.target_id)}
                        >
                          删除
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </>
            )}

            {/* ───── 授权飞书账号：用用户自己的飞书应用 ───── */}
            {!loading && view === 'auth' && (
              <>
                <p className="feishu-sync-modal__hint">
                  用你自己的飞书应用来授权。按下面五步在飞书开放平台创建应用，把 App ID / App Secret 填进来：
                </p>
                <div className="feishu-sync-guide">
                  <div className="feishu-sync-guide__title">配置指引（在你的飞书企业里操作）</div>
                  <ol className="feishu-sync-guide__steps">
                    <li>
                      📋 前往{' '}
                      <button
                        type="button"
                        className="feishu-sync-linkbtn feishu-sync-linkbtn--inline"
                        onClick={() => openExternal('https://open.feishu.cn/')}
                      >
                        飞书开放平台
                      </button>{' '}
                      → 创建「企业自建应用」。
                    </li>
                    <li>
                      🔑 在应用「凭证与基础信息」页复制 <b>App ID</b> 和 <b>App Secret</b>，填入下方。
                    </li>
                    <li>
                      🔗 在「安全设置 → 重定向 URL」添加：
                      <br />
                      <code className="feishu-sync-code">{FEISHU_REDIRECT_URI}</code>
                    </li>
                    <li>
                      ✅ 在「权限管理」开通权限：<code>offline_access</code>（长效刷新令牌）、
                      <code>drive:drive</code>（云空间）、<code>docx:document</code>（读写云文档）、
                      <code>wiki:wiki</code>（同步知识库文档，可选）。
                    </li>
                    <li>📢 在「版本管理与发布」创建版本并发布，可用范围包含你自己。</li>
                  </ol>
                  <input
                    className="feishu-sync-input"
                    placeholder="App ID（形如 cli_xxxxxxxxxxxx）"
                    value={appId}
                    onChange={(e) => setAppId(e.target.value)}
                    autoComplete="off"
                  />
                  <input
                    className="feishu-sync-input"
                    placeholder="App Secret"
                    value={appSecret}
                    onChange={(e) => setAppSecret(e.target.value)}
                    type="password"
                    autoComplete="off"
                  />
                  <div className="feishu-sync-guide__note">
                    App Secret 仅用于代你向飞书换取令牌，保存在服务端、不会展示给他人。
                  </div>
                </div>
              </>
            )}

            {/* ───── 添加：步骤 1 选凭证 ───── */}
            {!loading && view === 'add' && addStep === 'cred' && (
              <>
                <p className="feishu-sync-modal__hint">第一步：选择用哪个飞书账号来同步。</p>
                {credentials.length === 0 ? (
                  <div className="feishu-sync-empty">
                    你还没有授权任何飞书账号。
                    <button className="feishu-sync-btn feishu-sync-btn--primary" onClick={openAuth}>
                      去授权飞书账号
                    </button>
                  </div>
                ) : (
                  <>
                    {credentials.map((c) => (
                      <div key={c.credential_id} className="feishu-sync-cred-row">
                        <label className="feishu-sync-cred">
                          <input
                            type="radio"
                            name="cred"
                            checked={selCred === c.credential_id}
                            onChange={() => setSelCred(c.credential_id)}
                          />
                          <span>
                            {c.label || c.feishu_name || c.credential_id.slice(0, 8)}
                            <span className="feishu-sync-cred__app">
                              {c.app_id ? `应用 · ${c.app_id}` : '应用未绑定'}
                            </span>
                          </span>
                        </label>
                        <button
                          className="feishu-sync-btn feishu-sync-btn--sm feishu-sync-btn--primary"
                          disabled={busy}
                          onClick={() => doReauth(c)}
                          title="换新令牌 / 更新权限，不影响同步目标"
                        >
                          重新授权
                        </button>
                        <button
                          className="feishu-sync-linkbtn feishu-sync-cred-del"
                          disabled={busy}
                          onClick={() => doDeleteCredential(c)}
                          title="移除该账号（同步目标不会被删）"
                        >
                          删除
                        </button>
                      </div>
                    ))}
                    <button className="feishu-sync-linkbtn" onClick={openAuth}>
                      + 添加新的飞书账号
                    </button>
                  </>
                )}
              </>
            )}

            {/* ───── 添加：步骤 2 选目标文档 ───── */}
            {!loading && view === 'add' && addStep === 'doc' && (
              <>
                <p className="feishu-sync-modal__hint">第二步：选择同步到哪篇飞书文档。</p>
                <div className="feishu-sync-tabs">
                  <button
                    className={`feishu-sync-tab${docMode === 'new' ? ' feishu-sync-tab--on' : ''}`}
                    onClick={() => switchDocMode('new')}
                  >
                    新建文档
                  </button>
                  <button
                    className={`feishu-sync-tab${docMode === 'existing' ? ' feishu-sync-tab--on' : ''}`}
                    onClick={() => switchDocMode('existing')}
                  >
                    绑定已有
                  </button>
                </div>
                {docMode === 'new' ? (
                  <>
                    <input
                      className="feishu-sync-input"
                      placeholder="新飞书文档标题"
                      value={newTitle}
                      onChange={(e) => setNewTitle(e.target.value)}
                    />
                    <label className="feishu-sync-auto">
                      <input
                        type="checkbox"
                        checked={wikiSub}
                        onChange={(e) => {
                          setWikiSub(e.target.checked);
                          setWikiParent(null);
                          setMsg(null);
                          if (e.target.checked) setRecentWiki(getRecentWikiParents());
                        }}
                      />
                      创建为知识库子文档
                    </label>
                    {wikiSub && (
                      <>
                        <div className="feishu-sync-verify">
                          <div className="feishu-sync-wikiwrap">
                            <input
                              className="feishu-sync-input"
                              placeholder="粘贴作为父节点的知识库链接（/wiki/…）"
                              value={wikiLink}
                              onChange={(e) => {
                                setWikiLink(e.target.value);
                                setWikiParent(null);
                                setWikiDropOpen(false);
                              }}
                              onFocus={() => {
                                if (wikiOptions.length) setWikiDropOpen(true);
                              }}
                              onBlur={() => setTimeout(() => setWikiDropOpen(false), 150)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.nativeEvent.isComposing) doVerifyWikiParent();
                                if (e.key === 'Escape') setWikiDropOpen(false);
                              }}
                            />
                            {wikiDropOpen && wikiOptions.length > 0 && (
                              <div className="feishu-sync-wikidrop">
                                {wikiOptions.map((it) => (
                                  <button
                                    key={it.url}
                                    type="button"
                                    className="feishu-sync-wikidrop__item"
                                    onMouseDown={(e) => {
                                      e.preventDefault();
                                      pickRecentWiki(it);
                                    }}
                                    title={
                                      it.fromParent ? `父文档所在的知识库节点\n${it.url}` : it.url
                                    }
                                  >
                                    <span className="feishu-sync-wikidrop__row">
                                      <span className="feishu-sync-wikidrop__title">
                                        {it.title || '（无标题节点）'}
                                      </span>
                                      {it.fromParent ? (
                                        <span className="feishu-sync-wikidrop__tag">父文档</span>
                                      ) : null}
                                    </span>
                                    <span className="feishu-sync-wikidrop__url">{it.url}</span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                          <button
                            className="feishu-sync-btn feishu-sync-btn--ghost"
                            disabled={busy || !wikiLink.trim()}
                            onClick={() => doVerifyWikiParent()}
                          >
                            验证
                          </button>
                        </div>
                        {wikiParent ? (
                          <div className="feishu-sync-verify-ok">
                            ✓ 父节点：<b>{wikiParent.title || '（无标题节点）'}</b>，新文档将建在其下
                          </div>
                        ) : (
                          <div className="feishu-sync-guide__note">
                            粘贴知识库页面链接作为父节点并「验证」，新文档会创建到该节点下（需账号具备知识库权限）。
                            {hasParentWikiOption
                              ? '父文档已建在知识库里，点上方输入框可直接选用它的父节点。'
                              : ''}
                          </div>
                        )}
                      </>
                    )}
                  </>
                ) : (
                  <>
                    <div className="feishu-sync-verify">
                      <input
                        className="feishu-sync-input"
                        placeholder="粘贴飞书文档 / 知识库链接（/docx/… 或 /wiki/…）"
                        value={linkInput}
                        onChange={(e) => {
                          setLinkInput(e.target.value);
                          setVerifiedDoc(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing) doVerifyDoc();
                        }}
                      />
                      <button
                        className="feishu-sync-btn feishu-sync-btn--ghost"
                        disabled={busy || !linkInput.trim()}
                        onClick={doVerifyDoc}
                      >
                        验证
                      </button>
                    </div>
                    {verifiedDoc ? (
                      <div className="feishu-sync-verify-ok">
                        ✓ 已验证：<b>{verifiedDoc.title || '（无标题文档）'}</b>
                        <button
                          type="button"
                          className="feishu-sync-row__link"
                          onClick={() => openExternal(verifiedDoc.url)}
                        >
                          打开 ↗
                        </button>
                      </div>
                    ) : (
                      <div className="feishu-sync-guide__note">
                        粘贴文档(/docx/)或知识库(/wiki/)链接后点「验证」，确认存在且该账号可访问，再绑定。知识库链接需账号具备知识库权限。
                      </div>
                    )}
                  </>
                )}
              </>
            )}

            {msg ? (
              <div className={`feishu-sync-msg feishu-sync-msg--${msg.type === 'ok' ? 'ok' : 'err'}`}>
                {msg.text}
              </div>
            ) : null}
          </div>

          <div className="feishu-sync-modal__footer">
            {view === 'list' ? (
              <>
                <div className="feishu-sync-modal__footer-left">
                  <button
                    className="feishu-sync-btn feishu-sync-btn--ghost"
                    onClick={openAdd}
                    disabled={busy || loading}
                  >
                    + 添加同步目标
                  </button>
                </div>
                <div className="feishu-sync-modal__footer-right">
                  {targets.length > 1 ? (
                    <button
                      className="feishu-sync-btn feishu-sync-btn--ghost"
                      disabled={busy}
                      onClick={() => doPushAll(false)}
                    >
                      推送到全部
                    </button>
                  ) : null}
                  <button className="feishu-sync-btn feishu-sync-btn--ghost" onClick={onClose} disabled={busy}>
                    关闭
                  </button>
                </div>
              </>
            ) : view === 'auth' ? (
              <>
                <button
                  className="feishu-sync-btn feishu-sync-btn--ghost"
                  onClick={() => {
                    setView('list');
                    setMsg(null);
                    setAwaitingOAuth(false);
                  }}
                  disabled={busy}
                >
                  返回
                </button>
                <div className="feishu-sync-modal__footer-right">
                  {awaitingOAuth ? (
                    <button
                      className="feishu-sync-btn feishu-sync-btn--primary"
                      disabled={busy}
                      onClick={doFinishOAuth}
                    >
                      我已完成授权
                    </button>
                  ) : null}
                  <button
                    className={`feishu-sync-btn feishu-sync-btn--${awaitingOAuth ? 'ghost' : 'primary'}`}
                    disabled={busy}
                    onClick={doStartOAuth}
                  >
                    {busy ? '处理中…' : awaitingOAuth ? '重新打开授权页' : '前往授权'}
                  </button>
                </div>
              </>
            ) : (
              <>
                <button
                  className="feishu-sync-btn feishu-sync-btn--ghost"
                  onClick={() => (addStep === 'doc' ? setAddStep('cred') : setView('list'))}
                  disabled={busy}
                >
                  返回
                </button>
                <div className="feishu-sync-modal__footer-right">
                  {awaitingOAuth && addStep === 'cred' ? (
                    <button
                      className="feishu-sync-btn feishu-sync-btn--ghost"
                      disabled={busy}
                      onClick={doFinishOAuth}
                    >
                      我已完成授权
                    </button>
                  ) : null}
                  {addStep === 'cred' ? (
                    <button
                      className="feishu-sync-btn feishu-sync-btn--primary"
                      disabled={busy || !selCred}
                      onClick={gotoDocStep}
                    >
                      下一步
                    </button>
                  ) : (
                    <button
                      className="feishu-sync-btn feishu-sync-btn--primary"
                      disabled={
                        busy ||
                        (docMode === 'existing' && !verifiedDoc) ||
                        (docMode === 'new' && wikiSub && !wikiParent)
                      }
                      onClick={doCreateTarget}
                    >
                      创建目标
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {compressPrompt ? (
        <div className="feishu-sync-overlay feishu-sync-overlay--top">
          <div className="feishu-sync-modal feishu-sync-compress" role="dialog" aria-modal="true">
            <div className="feishu-sync-modal__header">
              <span className="feishu-sync-modal__title">压缩超大视频？</span>
            </div>
            <div className="feishu-sync-modal__body">
              <p className="feishu-sync-modal__hint">
                检测到 {compressPrompt.candidates.length} 个视频超过飞书 20MB 上限。默认会降级为可点链接；
                也可尝试压缩后作为可直接播放的视频上传（每个约十几~几十秒，压不动的仍自动降级为链接）。
              </p>
              <ul className="feishu-sync-compress__list">
                {compressPrompt.candidates.map((c, i) => (
                  <li key={i}>
                    🎬 {c.filename} · {c.sizeMB} MB
                  </li>
                ))}
              </ul>
            </div>
            <div className="feishu-sync-modal__footer">
              <label className="feishu-sync-auto">
                <input type="checkbox" id="feishu-compress-remember" />
                记住选择（本设备）
              </label>
              <div className="feishu-sync-modal__footer-right">
                <button
                  className="feishu-sync-btn feishu-sync-btn--ghost"
                  onClick={() =>
                    answerCompress(false, document.getElementById('feishu-compress-remember')?.checked)
                  }
                >
                  跳过，用链接
                </button>
                <button
                  className="feishu-sync-btn feishu-sync-btn--primary"
                  onClick={() =>
                    answerCompress(true, document.getElementById('feishu-compress-remember')?.checked)
                  }
                >
                  压缩上传
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
