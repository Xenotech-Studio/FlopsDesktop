import MinimizeWorkspaceButton from "./MinimizeWorkspaceButton.jsx";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, RotateCw, Plus, X, Globe, VenetianMask, Wrench } from 'lucide-react';
import ModeSwitchIcon from './ModeSwitchIcon';
import CobrowserDialog from './CobrowserDialog';
import CobrowserProxyFailures, { failureEntryLabel } from './CobrowserProxyFailures';
import LeftPaneLeadControls from './LeftPaneLeadControls';
import CobrowserNavigationStatus, { hasNavigationStatus, CobrowserNavigationNotice } from './CobrowserNavigationStatus';
import { useNativeViewportPresence } from '../lib/nativeViewportVisibility';
import { useIsBrowserOccluded } from '../lib/browserOcclusionRegistry';
import useBrowserAddress from '../lib/useBrowserAddress';
import useBrowserTabEdgeFade from '../lib/useBrowserTabEdgeFade';

const EMPTY = { selected: false, tabs: [], active: null, permissions: { requests: [], labels: {} } };
export function privateTabTitle(tab) {
  if (!tab.url || tab.url === 'about:blank') return '无痕标签';
  return tab.title && tab.title !== 'about:blank' ? tab.title : tab.url;
}
// No ordinary history, suggestions or search settings are consulted. Searches
// are sent only on explicit submission, using the same provider as normal home.
export function privateInputUrl(value) {
  const text = value.trim();
  if (!text) return null;
  if (/^[a-z][a-z\d+.-]*:/i.test(text)) return text;
  if (!/\s/.test(text) && /^(localhost(?::\d+)?|[^/]+\.[^/]+)(\/.*)?$/.test(text)) return `https://${text}`;
  return `https://www.bing.com/search?q=${encodeURIComponent(text)}`;
}
// Private state never enters allTabs, server reducers, drag payloads, flat workspace
// navigation, reference insertion, telemetry or persistent renderer storage.
export function usePrivateGroup(conversationId, paneActive, reflowSignal) {
  const bridge = window.cobrowserPrivate;
  const cid = String(conversationId || '__global__');
  const [state, setState] = useState(EMPTY), [error, setError] = useState('');
  const [ready, setReady] = useState(() => !bridge);
  const hostRef = useRef(null), viewportRef = useRef(null), binding = useRef(null), sequence = useRef(0), sendLayoutRef = useRef(null);
  const presence = useNativeViewportPresence(hostRef, { active: !!paneActive, refreshKey: `${state.selected}:${reflowSignal}` });
  const occluded = useIsBrowserOccluded();
  useEffect(() => {
    if (!bridge) {
      setReady(true);
      return undefined;
    }
    let alive = true;
    // A new owner per mount/effect, including React StrictMode replays. Retired
    // owners cannot revive a view through an old queued resize / reveal message.
    const lease = { conversationId: cid, owner: crypto.randomUUID() };
    const accept = data => {
      if (alive && data?.conversationId === cid) {
        setReady(true);
        setState(old => (data.revision >= (old.revision || 0) ? data : old));
      }
    };
    setReady(false);
    setState(EMPTY); setError(''); sequence.current = 0;
    const off = bridge.onState(accept);
    lease.ready = bridge.command({ ...lease, action: 'bind' })
      .then(result => {
        if (result?.state) accept(result.state);
        return result;
      })
      .finally(() => {
        if (alive) setReady(true);
      });
    binding.current = lease;
    return () => {
      alive = false; off();
      void bridge.command({ conversationId: cid, owner: lease.owner, action: 'unbind', sequence: ++sequence.current });
      if (binding.current === lease) binding.current = null;
    };
  }, [bridge, cid]);
  const command = useCallback(async (action, args = {}) => {
    const lease = binding.current;
    if (!lease || !bridge) return;
    await lease.ready;
    if (binding.current !== lease) return;
    const result = await bridge.command({ conversationId: lease.conversationId, owner: lease.owner, action, ...args });
    if (!result?.ok) {
      const reason = result?.reason || result?.error || '';
      setError(
        reason === 'proxy_apply_failed_request_blocked'
          ? '代理配置下发与回滚失败，已通过请求拦截阻断未安全生效的流量；请到代理设置恢复。'
          : reason === 'proxy_apply_timeout_request_blocked'
            ? '代理配置下发超时，已通过请求拦截阻断未安全生效的流量；请到代理设置恢复。'
            : reason === 'proxy_apply_failed_fail_closed'
            ? '代理配置下发与回滚失败，已进入阻断保护状态；请到代理设置恢复。'
            : reason === 'proxy_apply_failed_rolled_back'
              ? '代理配置下发失败，已回滚到原规则，请重试。'
              : reason === 'invalid_source'
                ? '所选代理来源已失效，请重新选择。'
                : '操作不可用，请重试'
      );
    } else setError('');
    return result;
  }, [bridge]);
  useLayoutEffect(() => {
    const lease = binding.current;
    if (!lease || !bridge) return;
    const send = () => {
      if (binding.current !== lease) return;
      const rect = viewportRef.current?.getBoundingClientRect();
      void bridge.command({ conversationId: cid, owner: lease.owner, action: 'layout', sequence: ++sequence.current,
        visible: !!paneActive && presence.onScreen, pageVisible: !presence.occluded && !occluded,
        bounds: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null });
    };
    sendLayoutRef.current = send;
    send();
    const observer = new ResizeObserver(send);
    if (viewportRef.current) observer.observe(viewportRef.current);
    window.addEventListener('resize', send); window.addEventListener('scroll', send, true);
    return () => { if (sendLayoutRef.current === send) sendLayoutRef.current = null; observer.disconnect(); window.removeEventListener('resize', send); window.removeEventListener('scroll', send, true); };
  }, [bridge, cid, paneActive, presence.onScreen, presence.occluded, presence.rectKey, occluded, state.selected, state.revision, reflowSignal]);
  const syncLayout = useCallback(() => { sendLayoutRef.current?.(); }, []);
  return { state, ready, error, command, hostRef, viewportRef, syncLayout };
}

export function PrivateGroupToggle({ available, selected, command }) {
  if (!available) return null;
  const label = selected ? '当前：无痕浏览；切换到普通浏览' : '当前：普通浏览；切换到无痕浏览';
  return <button type="button" className="browser-nav-btn cobrowser-group-toggle" title={label} aria-label={label}
    aria-pressed={selected} onClick={() => void command('select', { selected: !selected })}>
    <ModeSwitchIcon Icon={selected ? VenetianMask : Globe} size={15} />
  </button>;
}

function isPrivateActiveTabToggleClick(e) {
  if (!e || e.defaultPrevented) return false;
  if (typeof e.button === 'number' && e.button !== 0) return false;
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
  const rawTarget = e.target;
  const el = rawTarget && rawTarget.nodeType === 3 ? rawTarget.parentElement : rawTarget;
  const interactive = el && typeof el.closest === 'function'
    ? el.closest('button, a, input, select, textarea, [data-no-tab-toggle]')
    : null;
  return !(interactive && interactive !== e.currentTarget);
}

function isPrivateTabActivationKey(e) {
  if (!e || e.defaultPrevented || e.repeat || e.isComposing) return false;
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
  if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return false;
  const rawTarget = e.target;
  const el = rawTarget && rawTarget.nodeType === 3 ? rawTarget.parentElement : rawTarget;
  if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || ''))) return false;
  const interactive = el && typeof el.closest === 'function'
    ? el.closest('button, a, input, select, textarea, [data-no-tab-toggle]')
    : null;
  return !(interactive && interactive !== e.currentTarget);
}

export default function CobrowserPrivatePane({ group, paneProps, toggle }) {
  const { state, command, error, viewportRef, syncLayout } = group;
  const active = state.tabs.find(t => t.id === state.active);
  const addressInput = useBrowserAddress(JSON.stringify([state.conversationId, active?.id]),
    active ? { ...active, url: active.url === 'about:blank' ? '' : active.url } : null);
  const address = addressInput.value;
  const [addressBarHidden, setAddressBarHidden] = useState(false);
  const addressBlurRef = useRef(null);
  addressBlurRef.current = addressInput.blur;
  const toggleAddressBar = useCallback(() => {
    setAddressBarHidden(prev => !prev);
  }, []);
  useEffect(() => {
    if (addressBarHidden) {
      addressBlurRef.current?.();
    }
  }, [addressBarHidden]);
  const showAddressBar = !addressBarHidden || state.tabs.length === 0;
  useLayoutEffect(() => {
    syncLayout?.();
    const rafId = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => syncLayout?.()) : 0;
    return () => { if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId); };
  }, [showAddressBar, syncLayout]);
  const requests = state.permissions.requests;
  const tabsScrollRef = useRef(null), tabsTrackRef = useRef(null);
  const [tabsOverflowing, setTabsOverflowing] = useState(false);
  useBrowserTabEdgeFade(tabsScrollRef, tabsOverflowing);
  useLayoutEffect(() => {
    const scroll = tabsScrollRef.current, track = tabsTrackRef.current;
    if (!scroll || !track) return undefined;
    // Only the tab viewport clips; both end controls live outside it.
    const measure = () => setTabsOverflowing(scroll.scrollWidth > scroll.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroll); observer.observe(track);
    return () => observer.disconnect();
  }, [state.tabs, state.selected, paneProps.hideModeSwitcher, paneProps.leadSwitcher]);
  return <aside className="cowriter-doc-pane left-pane-placeholder left-pane-placeholder--cobrowser cobrowser-private-pane" data-addressbar-hidden={showAddressBar ? 'false' : 'true'} aria-label="本对话无痕浏览">
    <div className="cowriter-doc-floating-bar cobrowser-bar"><div className="cowriter-doc-tabs" role="tablist" aria-label="无痕标签页">
      <div className="cobrowser-tab-rail">
        <div className="cobrowser-lead-controls">
          {!paneProps.hideModeSwitcher && <LeftPaneLeadControls mode={paneProps.layoutMode} onSelectMode={paneProps.onSelectLayoutMode}
            activeModes={paneProps.activeLayoutModes} catalogMode="menu" switcher={paneProps.leadSwitcher || 'menu'} />}
          {toggle}
        </div>
        <div ref={tabsScrollRef} className={`cowriter-doc-tabs-scroll${tabsOverflowing ? ' cowriter-doc-tabs-scroll--overflowing' : ''}`}><div ref={tabsTrackRef} className="cowriter-doc-tabs-track cobrowser-tabs-track">
        {state.tabs.map(t => {
          const isSelected = state.active === t.id;
          return <div key={t.id} role="tab" aria-selected={isSelected} tabIndex={0}
            className={`browser-tab${isSelected ? ' active is-active' : ''}`}
            onClick={e => {
              if (isSelected) {
                if (isPrivateActiveTabToggleClick(e)) toggleAddressBar();
                return;
              }
              if (e && typeof e.button === 'number' && e.button !== 0) return;
              void command('activate', { id: t.id });
            }}
            onKeyDown={e => {
              if (!isPrivateTabActivationKey(e)) return;
              e.preventDefault();
              if (isSelected) {
                toggleAddressBar();
                return;
              }
              void command('activate', { id: t.id });
            }}>
            <VenetianMask size={14} /><span className="browser-tab-label">{privateTabTitle(t)}</span>
            <button type="button" className="browser-tab-close" aria-label={`关闭 ${privateTabTitle(t)}`} onClick={e => { e.stopPropagation(); void command('close', { id: t.id }); }}><X size={12} /></button>
          </div>;
        })}
      </div></div>
        <button type="button" className="browser-tab-new" title="新建无痕标签" aria-label="新建无痕标签" onClick={() => void command('new')}><Plus size={15} /></button>
      </div>
    </div><div className="cowriter-doc-close-slot cobrowser-actions"><MinimizeWorkspaceButton onClick={paneProps.onMinimizePane} /></div></div>
    {showAddressBar && <div className="browser-addressbar cobrowser-addressbar">
      <button className="browser-nav-btn" aria-label="后退" disabled={!active?.canGoBack} onClick={() => void command('back')}><ArrowLeft size={16} /></button>
      <button className="browser-nav-btn" aria-label="前进" disabled={!active?.canGoForward} onClick={() => void command('forward')}><ArrowRight size={16} /></button>
      <button className="browser-nav-btn" aria-label="刷新" onClick={() => void command('reload')}><RotateCw size={16} /></button>
      <button type="button" className="browser-nav-btn" title="停止加载" aria-label="停止加载" disabled={!active?.navigation?.loading}
        onClick={() => void command('stop', { id: active?.id })}><X size={16} /></button>
      <form className="browser-address-form" onSubmit={e => { e.preventDefault(); const url = privateInputUrl(address); if (url) { addressInput.submit(); void command('navigate', { url }); } }}>
        <input className="browser-address-input" value={address} onFocus={() => addressInput.edit(address)} onBlur={addressInput.blur} onChange={e => addressInput.edit(e.target.value)} placeholder="输入网址或搜索" aria-label="无痕网址或搜索" autoComplete="off" spellCheck={false} />
      </form>
      <button className="browser-nav-btn" title="开发者工具" aria-label="开发者工具" onClick={() => void command('devtools')}><Wrench size={16} /></button>
    </div>}
    <CobrowserNavigationNotice navigation={active?.navigation} onStop={() => void command('stop', { id: active?.id })} />
    <div className="cobrowser-private-notice" role="note">无痕浏览 · 仅本对话本机可见，不记录历史；关闭最后一个无痕标签后丢弃数据。
      <span> 不隐藏网络身份；暂不支持下载、屏幕共享、密码填充和 Web API。</span>
      {!!active?.failures?.length && (
        <button
          type="button"
          className="cobrowser-private-failures-btn"
          onClick={() => void command('proxyFailuresPanel', { open: !state.proxyFailuresOpen })}
        >
          {failureEntryLabel(active.failures)}
        </button>
      )}
    </div>
    {(error || state.error) && <div className="cobrowser-private-notice" role="status">{error || state.error}</div>}
    <div className="cobrowser-viewport-wrap" ref={viewportRef}>
      {(!active?.url || active.url === 'about:blank') && !hasNavigationStatus(active?.navigation) && <div className="cobrowser-private-start" role="status">
        <VenetianMask size={32} aria-hidden="true" /><p>无痕浏览</p>
        <p>在上方地址栏输入网址开始浏览。本页不展示普通浏览的收藏、历史或建议。</p>
      </div>}
      <CobrowserNavigationStatus navigation={active?.navigation} device="本机 · 无痕"
        onRetry={() => void command('reload', { id: active?.id })} onStop={() => void command('stop', { id: active?.id })}
        onBack={() => void command('back', { id: active?.id })} canGoBack={active?.canGoBack} />
      {active?.pendingDialog && <CobrowserDialog key={active.pendingDialog.requestId} dialog={active.pendingDialog}
        active={paneProps.paneActive !== false} blocked={requests.length > 0}
        onAnswer={(accept, promptText, requestId) => command('dialog', { id: active.id, accept, promptText, requestId })} />}
      {state.proxyFailuresOpen && active && <div className="cobrowser-jsdialog">
        <CobrowserProxyFailures
          key={`private:${active.id}:${state.proxyFailuresOpenRevision || 0}`}
          proxy={{
            ...(state.proxy || { mode: 'direct', failClosed: false, sources: [], effectiveAuto: { kind: 'online_active', readonly: false, sources: [] } }),
            ephemeral: true,
            failures: active.failures || [],
            failureTabId: active.id,
          }}
          bridge={{
            addProxyConditions: async ({ domains, action }) =>
              (await command('applyProxyFailures', { id: active.id, domains, target: action })) || { ok: false },
            openTab: async ({ kind, subpage } = {}) =>
              kind === 'settings' && subpage === 'proxy'
                ? ((await command('openProxySettings')) || { ok: false })
                : { ok: false },
          }}
          dismiss={() => void command('proxyFailuresPanel', { open: false })}
        />
      </div>}
      {requests.map(r => <div className="cobrowser-jsdialog" key={r.id} role="dialog" aria-label="无痕网站权限">
        <div className="cobrowser-jsdialog-card"><div className="cobrowser-jsdialog-title">请求使用{r.types.map(t => state.permissions.labels[t]).join('、')}</div>
          <p>{r.origin}</p><p className="cobrowser-jsdialog-hint">顶层站点：{r.topSite}；授权仅保留在本次无痕会话。</p>
          <div className="cobrowser-jsdialog-actions">{[['cancel','拒绝本次'],['once','仅此文档'],['session','本会话允许']].map(([decision, label]) =>
            <button className="cobrowser-jsdialog-btn" key={decision} onClick={() => void command('permission', { id: r.id, decision })}>{label}</button>)}</div>
        </div>
      </div>)}
    </div>
  </aside>;
}
