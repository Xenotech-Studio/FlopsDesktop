import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('..', import.meta.url);
const source = (name) => readFileSync(new URL(name, root), 'utf8');
const main = source('main/browserView.js');
const pane = source('src/components/CobrowserPane.jsx');
const chat = source('src/components/ChatConversationPanel.jsx');

test('conversation links enter the shared foreground-open contract instead of the legacy migration path', () => {
  const begin = chat.indexOf('const openUrlInCobrowser = useCallback(');
  const end = chat.indexOf('// 只有活跃的那个面板接外链', begin);
  const open = chat.slice(begin, end);
  assert.ok(begin >= 0 && end > begin);
  assert.match(open, /conversationLinkOpenRequest\(/);
  assert.match(open, /fetch\(`\$\{base\}\$\{request\.endpoint\}`/);
  assert.doesNotMatch(open, /fetch\(`\$\{base\}\/api\/cobrowser\/windows\/open`/);
});

test('a v2 shared home page navigates its existing entity instead of minting a legacy replacement', () => {
  const begin = main.indexOf('function openFromNewtab(');
  const end = main.indexOf('/** 对某窗口发一次导航', begin);
  const replacement = main.slice(begin, end);
  assert.match(replacement, /if \(win\?\.sharedTabId\) \{/);
  assert.match(replacement, /void requestNavigation\(win, url\)/);
  assert.match(main, /isDefaultPageWindow\(win\) && !win\.sharedTabId && normalizeUrl\(url\)/);
  assert.match(main, /if \(!isDefaultPageWindow\(win\) \|\| win\.sharedTabId\) \{/);
  assert.match(main, /isDefaultPageWindow\(win\) && !win\.sharedTabId && a\.url/);
});

test('bookmark IPC still enters the common replacement decision and publishes one explicit shared navigation', () => {
  const begin = main.indexOf('wc.ipc.handle("browser:homeBookmarks"');
  const end = main.indexOf('wc.ipc.on("browser:pageIcons"', begin);
  const bookmark = main.slice(begin, end);
  assert.match(bookmark, /const child = openFromNewtab\(win, url\)/);
  assert.match(bookmark, /browser:bookmark-opened/);
  const beginReplacement = main.indexOf('function openFromNewtab(');
  const replacement = main.slice(beginReplacement, main.indexOf('/** 对某窗口发一次导航', beginReplacement));
  assert.match(replacement, /win\._sharedGestureBudget = true/);
  // The privileged flops:// home IPC is not a browser click.  Its load may
  // bypass Chromium's will-navigate notification, so the production handoff
  // must submit the canonical mutation before asking the local view to load.
  const publishAt = replacement.indexOf('void publishSharedCanonicalFromGesture(win, url)');
  const loadAt = replacement.indexOf('void requestNavigation(win, url)');
  assert.ok(publishAt >= 0 && publishAt < loadAt, 'bookmark handoff publishes before local navigation');
});

test('a v2 local entity is only rendered by the shared rail, with its live title overlay', () => {
  assert.match(pane, /if \(t\.sharedTabId\) continue/);
  assert.match(pane, /const localTab = tabs\.find\(\(tab\) => tab\?\.sharedTabId === shared\.shared_tab_id\)/);
  assert.match(pane, /const sharedLabel = localTab\?\.title \|\| shared\.title \|\| shared\.canonical_url \|\| UNTITLED_LABEL/);
  assert.match(pane, /const localAudioTab = targetDeviceId === localDeviceId \? localTab : null/);
  assert.match(pane, /localAudioTab\?\.audible/);
  assert.match(pane, /localAudioTab\?\.dictationMuted/);
  assert.match(pane, /localTab \? <CobrowserTabIcon local/);
});

test('shared drag order is server-authoritative and not device-history ordering', () => {
  assert.match(pane, /api\/cobrowser\/shared_tabs\/reorder/);
  assert.match(pane, /base_revision: sharedOrderRevision/);
  assert.match(pane, /draggable=\{!shared\.optimistic\}/);
  assert.doesNotMatch(pane, /previousRailKeysRef|stablePresentationKeys/);
});

test('a durable local instance lost on restart is restored, while a remote-only selected identity shows preview-choice without auto-opening', () => {
  assert.match(pane, /selection\.kind === "restore"/);
  assert.match(pane, /void openSharedTabHere\(shared\)/);
  assert.match(pane, /\/api\/cobrowser\/shared_tabs\/instances\/open/);
  assert.match(pane, /Explicit opt-in only/);
  assert.match(pane, /neutralOnly: true/);
  assert.match(pane, /selectedSharedTab\.canonical_url/);
  assert.match(pane, /shared\.canonical_revision/);
  const chooseStart = pane.indexOf('Explicit opt-in only');
  const chooseEnd = pane.indexOf('}, [sharedTabs, sharedSelection.shared_tab_id', chooseStart);
  assert.doesNotMatch(pane.slice(chooseStart, chooseEnd), /openSharedTabHere/);
});

test('selected shared content never falls through to the true-empty state while executor capability hydrates', () => {
  assert.match(pane, /localCanHostSharedTabs \? "ready" : "waiting"/);
  assert.match(pane, /if \(localCanHostSharedTabs\) void openSharedTabHere\(shared\)/);
  assert.match(pane, /selectedSharedTab && !selectedSharedLocalTab/);
  assert.match(pane, /正在恢复上次选中的标签页/);
  assert.match(pane, /上次选中的标签页正在等待本机浏览器执行端/);
  assert.match(pane, /tabs\.length === 0 && sharedTabsFetchedFor === conversationId && sharedTabs\.length === 0/);
  assert.match(pane, /tabs\.length === 0 && sharedTabs\.length > 0/);
});

test('cobrowser product status surfaces use application theme variables', () => {
  const css = source('src/app.css');
  const start = css.indexOf('.cobrowser-remote-empty {');
  const end = css.indexOf('.cobrowser-remote-empty p', start);
  const rule = css.slice(start, end);
  assert.match(rule, /background: var\(--color-bg, #fff\)/);
  assert.match(rule, /color: var\(--color-text-muted, #6b7280\)/);
  assert.doesNotMatch(rule, /--bg-primary/);
});

test('device-neutral shared newtab never calls the legacy newtab publisher', () => {
  const begin = main.indexOf('case "sharedtab.default"');
  const body = main.slice(begin, main.indexOf('case "sharedtab.reap"', begin));
  assert.match(body, /createWindow\(\{ ownerConvId: gkey, url: HOME_URL/);
  assert.doesNotMatch(body, /const win = await createDefaultSession\(/);
  assert.doesNotMatch(body, /\bpublishLocalNewtab\(win\)/);
});

test('window.open guests are isolated from legacy sync until their shared identity is claimed', () => {
  assert.match(main, /_awaitingSharedClaim/);
  assert.match(main, /suppressLegacySync: true/);
  assert.match(main, /void claimSharedPopup\(child, \{ foreground: active \}\)/);
  assert.match(main, /void claimSharedPopup\(child, \{ foreground: true \}\)/);
  assert.match(main, /select: !!foreground/);
  assert.match(main, /win\._sharedClaimMutationId \|\|= crypto\.randomUUID\(\)/);
  assert.match(main, /popup claim retry scheduled/);
  assert.match(main, /awaitingSharedClaim: !!win\._awaitingSharedClaim/);
  assert.match(pane, /activePendingSharedClaim/);
  assert.match(pane, /t\.awaitingSharedClaim\s*\? t\.isCurrentDevice && t\.localId === activeId/);
});

test('a physical popup gesture overrides the agent timing heuristic for Cmd-click background tabs', () => {
  assert.match(main, /win\._humanPopupGestureAt = nowMs\(\)/);
  assert.match(main, /key === 'Enter' \|\| key === 'Meta'/);
  assert.match(main, /const physicalGesture = nowMs\(\) - Number\(win\._humanPopupGestureAt \|\| 0\) < HUMAN_POPUP_GESTURE_GRACE_MS/);
  assert.match(main, /const background = details\.disposition === "background-tab"/);
  assert.match(main, /const origin = background \|\| physicalGesture \? "user" : agentJustActed/);
  assert.match(main, /const active = origin === "agent" \|\| !background/);
  assert.match(main, /child\._popupOrigin = origin/);
  assert.match(main, /child\._backgroundPopup = background/);
  assert.match(main, /ignoredBackgroundClaimActivation: true/);
  assert.match(main, /win\?\._popupOrigin === 'agent' && !win\?\._backgroundPopup/);
  assert.match(main, /background-popup-lifecycle/);
  assert.match(main, /claimBackgroundPopupAfterGesture\(child, win\)/);
  assert.match(main, /_humanMetaDown/);
  assert.match(main, /_humanPointerDown/);
});

test('in-site SPA routing publishes under the fresh gesture budget and never broadcasts sensitive callbacks', () => {
  assert.match(main, /wc\.on\("did-navigate-in-page", \(_e, navUrl, isMainFrame\) => \{\s*onNav\(\);\s*if \(isMainFrame\) void publishSharedCanonicalFromGesture\(win, navUrl\);/);
  assert.match(main, /isSensitiveCallbackUrl\(cleanUrl\)/);
  assert.match(main, /isFreshGestureBudget\(win\._sharedGestureBudget, win\._sharedGestureAt/);
  assert.match(main, /publicPageUrl\(existing\.view\.webContents\.getURL\(\) \|\| ""\)/);
});

test('cross-document history publishes before clearing its gesture and rejects stale canonical fanout', () => {
  const commitStart = main.indexOf('wc.on("did-navigate", (_e, navUrl) => {');
  const commit = main.slice(commitStart, main.indexOf('wc.on("did-navigate-in-page"', commitStart));
  assert.ok(commitStart >= 0);
  assert.ok(commit.indexOf('publishSharedCanonicalFromGesture(win, navUrl)') < commit.indexOf('clearSharedGestureBudget(win)'));
  assert.match(main, /canonicalRevision && canonicalRevision < Number\(existing\.sharedCanonicalRevision \|\| 0\)/);
  assert.match(main, /win\.sharedCanonicalRevision = Math\.max\(Number\(win\.sharedCanonicalRevision \|\| 0\), revision\)/);
});

test('shared titles publish with canonical document identity without opening remote pages', () => {
  assert.match(main, /api\/cobrowser\/shared_tabs\/title/);
  assert.match(main, /canonical_revision: revision, url, title/);
  assert.match(main, /scheduleSharedTitlePublish\(win\)/);
});

test('local-only close guards both renderer and main against late pre-close events', () => {
  assert.match(main, /locallyClosedSharedTabs\.set\(tabId, generation\)/);
  assert.match(main, /acceptSharedOpenAfterLocalClose\(tabId, generation/);
  assert.match(pane, /locallyClosedSharedTabsRef\.current\.set\(tabId, generation\)/);
  assert.match(pane, /locallyClosedSharedTabsRef\.current\.delete\(shared\.shared_tab_id\)/);
});

test('shared tab x-button deletes directly without confirmation while context menu keeps confirmation', () => {
  const chipStart = pane.indexOf('className={`browser-tab browser-tab--shared');
  const chipEnd = pane.indexOf('</div>;', chipStart);
  const chip = pane.slice(chipStart, chipEnd);
  assert.match(chip, /className="browser-tab-close" onClick=\{\(e\) => \{ e\.stopPropagation\(\); void deleteSharedTabs\(\[shared\], \{ presentProgress: false \}\); \}\}/);
  assert.doesNotMatch(chip, /setSharedDeleteConfirm/);
  assert.match(pane, /if \(presentProgress\) setSharedDeleteJob/);
  // Context-menu close/batch actions and per-device instance close remain untouched.
  assert.match(pane, /setTabMenu\(null\);\s*requestSharedTabClose\(targets\);/);
  assert.match(pane, /setTabMenu\(null\);\s*requestSharedTabClose\(\[shared\]\);/);
  assert.match(pane, /aria-label=\{`关闭 \$\{label\} 的网页实体`\}/);
  assert.match(pane, /closeSharedInstance\(tabMenu\.shared, row\.device_id\)/);
});

test('shared-choice preview fills backdrop with cover + gaussian blur and centers status text above borderless actions', () => {
  const css = source('src/app.css');
  const start = css.indexOf('.cobrowser-shared-choice {');
  const end = css.indexOf('.cobrowser-shared-confirm', start);
  const block = css.slice(start, end);
  assert.match(block, /\.cobrowser-shared-choice__preview[\s\S]*object-fit:\s*cover;/);
  assert.match(block, /\.cobrowser-shared-choice__preview[\s\S]*filter:\s*blur\(/);
  assert.match(block, /\.cobrowser-shared-choice__preview[\s\S]*inset:\s*-\d+px;/);
  assert.match(block, /\.cobrowser-shared-choice__backdrop[\s\S]*overflow:\s*hidden;/);
  assert.match(block, /\.cobrowser-shared-choice__content[\s\S]*z-index:\s*1;[\s\S]*background:\s*transparent;[\s\S]*border:\s*none;/);
  assert.doesNotMatch(block, /backdrop-filter|box-shadow/);
  assert.match(block, /\.cobrowser-shared-choice__actions button[\s\S]*background:\s*transparent;[\s\S]*border:\s*none;/);
  assert.match(block, /\.cobrowser-shared-choice__actions button:focus-visible/);
  const choiceStart = pane.indexOf('role="region" aria-label="共享标签设备选择"');
  const choiceEnd = pane.indexOf(': isCross ?', choiceStart);
  const choice = pane.slice(choiceStart, choiceEnd);
  assert.match(choice, /<p>此共享标签尚未在本机打开<\/p>/);
  assert.match(choice, /网页实体位于：/);
  assert.match(choice, /目前没有任何设备网页实体。/);
  assert.match(choice, />本机打开</);
  assert.match(choice, />远程查看</);
  assert.ok(choice.indexOf('此共享标签尚未在本机打开') < choice.indexOf('cobrowser-shared-choice__actions'));
  assert.doesNotMatch(choice, /删除共享标签|<Globe|<h[1-6]/);
});

test('live remote canvas routes both VP9 and JPEG through containedFrameRect, redraws on resize, and maps input via canvasPointToPage', () => {
  const css = source('src/app.css');
  const canvasCss = css.slice(css.indexOf('.cobrowser-remote-canvas {'), css.indexOf('.cobrowser-shared-choice {'));
  assert.match(canvasCss, /position:\s*absolute;[\s\S]*inset:\s*0;/);
  const videoIdx = pane.indexOf('const video = createRelayVideoDecoder(');
  const videoBlock = pane.slice(videoIdx, pane.indexOf('});', videoIdx) + 3);
  assert.match(videoBlock, /presentRemoteFrame\(/);
  assert.doesNotMatch(videoBlock, /canvas\.width\s*!==\s*frame\.displayWidth/);
  const jpegIdx = pane.indexOf('img.onload = () => {');
  const jpegBlock = pane.slice(jpegIdx, pane.indexOf('img.src =', jpegIdx));
  assert.match(jpegBlock, /presentRemoteFrame\(/);
  assert.match(pane, /const renderRemoteFrame = useCallback\([\s\S]*containedFrameRect\(rect\.width,\s*rect\.height,\s*f\.imgW,\s*f\.imgH\)/);
  assert.match(pane, /new ResizeObserver\(\(\)\s*=>\s*\{\s*renderRemoteFrame\(\);/);
  const mapIdx = pane.indexOf('const canvasToPage = useCallback(');
  const mapBlock = pane.slice(mapIdx, pane.indexOf('const onCanvasClick =', mapIdx));
  assert.match(mapBlock, /canvasPointToPage\(/);
});
