import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const panelSource = readFileSync(
  new URL('../src/components/ChatConversationPanel.jsx', import.meta.url),
  'utf8',
).replace(/\r\n/g, '\n');

const bucketStart = panelSource.indexOf('function leftPaneWidthBucket(');
const bucketEnd = panelSource.indexOf('\n}\n', bucketStart) + 3;
assert(bucketStart >= 0 && bucketEnd > bucketStart, 'production leftPaneWidthBucket must exist');
const bucketSource = panelSource.slice(bucketStart, bucketEnd);

const wideTreeStart = panelSource.indexOf('  const cowriterWideTreeActive = useMemo(() => {');
const wideTreeEnd = panelSource.indexOf('  cowriterWideTreeActiveRef.current = cowriterWideTreeActive;', wideTreeStart);
assert(
  wideTreeStart >= 0 && wideTreeEnd > wideTreeStart,
  'production cowriterWideTreeActive block must exist',
);
const leadSwitcherStart = panelSource.indexOf('  const leftPaneLeadSwitcher =', wideTreeEnd);
const leadSwitcherEnd = panelSource.indexOf('  const cowriterGroupPaddingLeft = useMemo(', leadSwitcherStart);
assert(
  leadSwitcherStart >= 0 && leadSwitcherEnd > leadSwitcherStart,
  'production leftPaneLeadSwitcher block must exist',
);
const decisionBlock =
  panelSource.slice(wideTreeStart, wideTreeEnd) + '\n' + panelSource.slice(leadSwitcherStart, leadSwitcherEnd);

function evaluatePanelSwitcher({
  chatLayoutMode,
  cowriterDocKind = '',
  cowriterDocWide = false,
  cocoderActiveGitTab = false,
  cocoderActiveLensTab = false,
  rowW,
  paneWidth = 520,
  treeWidth = 240,
  chatMainMaxW = 450,
  bootDocSkeletonVisible = false,
  cowriterExternalTreeResizing = false,
  cowriterWideTreeDragLock = null,
}) {
  const cobrowserVisible = chatLayoutMode === 'cobrowser';
  const cocoderVisible = chatLayoutMode === 'cocoder';
  const leftPaneVisible = ['cowriter', 'coplanner', 'cocoder', 'cobrowser'].includes(chatLayoutMode);
  const script = `
    ${bucketSource}
    const leftPaneWidthKind =
      leftPaneWidthBucket({
        chatLayoutMode,
        cowriterDocKind,
        cowriterDocWide,
        cocoderActiveGitTab,
        cocoderActiveLensTab,
      }) || (cocoderVisible ? "" : cowriterDocKind);
    ${decisionBlock}
    ({ leftPaneWidthKind, cowriterWideTreeActive, leftPaneLeadSwitcher });
  `;
  return vm.runInNewContext(script, {
    useMemo: (fn) => fn(),
    chatLayoutMode,
    cowriterDocKind,
    cowriterDocWide,
    cocoderActiveGitTab,
    cocoderActiveLensTab,
    cobrowserVisible,
    cocoderVisible,
    leftPaneVisible,
    bootDocSkeletonVisible,
    cowriterExternalTreeResizing,
    cowriterWideTreeDragLockRef: { current: cowriterWideTreeDragLock },
    cowriterWideTreeActiveRef: { current: false },
    cowriterFullRowWidthPx: rowW,
    cowriterChatMainLayoutOuterPx: chatMainMaxW,
    cowriterExternalTreeWidth: treeWidth,
    cowriterPaneEffectiveWidthPx: paneWidth,
  });
}

test('narrow screen hiding sidebar switches all 4 modes to icon capsule tab bar', () => {
  // Exact threshold: (240 + 12) + 520 + 40 + 450 + 40 = 1302
  const threshold = 240 + 12 + 520 + 40 + 450 + 40;

  const scenarios = [
    { name: 'cowriter normal doc', chatLayoutMode: 'cowriter', cowriterDocKind: 'document' },
    { name: 'cowriter flowbase', chatLayoutMode: 'cowriter', cowriterDocKind: 'flowbase' },
    { name: 'cowriter paper wide', chatLayoutMode: 'cowriter', cowriterDocKind: 'paper', cowriterDocWide: true },
    { name: 'coplanner', chatLayoutMode: 'coplanner' },
    { name: 'cocoder file', chatLayoutMode: 'cocoder' },
    { name: 'cocoder git', chatLayoutMode: 'cocoder', cocoderActiveGitTab: true },
    { name: 'cocoder disk lens', chatLayoutMode: 'cocoder', cocoderActiveLensTab: true },
    { name: 'cobrowser', chatLayoutMode: 'cobrowser' },
  ];

  for (const sc of scenarios) {
    const narrow = evaluatePanelSwitcher({ ...sc, rowW: threshold - 1 });
    assert.equal(narrow.cowriterWideTreeActive, false, `${sc.name}: sidebar must hide below threshold`);
    assert.equal(narrow.leftPaneLeadSwitcher, 'capsule', `${sc.name}: narrow hidden-sidebar must use capsule`);
  }
});

test('wide screen threshold preserves external sidebar for cowriter/coplanner/cocoder and capsule for cobrowser', () => {
  const threshold = 240 + 12 + 520 + 40 + 450 + 40;

  for (const chatLayoutMode of ['cowriter', 'coplanner', 'cocoder']) {
    const justBelow = evaluatePanelSwitcher({ chatLayoutMode, rowW: threshold - 1 });
    const atThreshold = evaluatePanelSwitcher({ chatLayoutMode, rowW: threshold });
    assert.equal(justBelow.cowriterWideTreeActive, false);
    assert.equal(justBelow.leftPaneLeadSwitcher, 'capsule');
    assert.equal(atThreshold.cowriterWideTreeActive, true);
  }

  // Cobrowser never shows an external sidebar and always uses capsule.
  const cobrowserWide = evaluatePanelSwitcher({ chatLayoutMode: 'cobrowser', rowW: threshold + 400 });
  assert.equal(cobrowserWide.cowriterWideTreeActive, false);
  assert.equal(cobrowserWide.leftPaneLeadSwitcher, 'capsule');
});

test('all four pane render paths wire leftPaneLeadSwitcher into LeftPaneLeadControls', () => {
  assert(
    panelSource.includes('leadSwitcher={leftPaneLeadSwitcher}'),
    'Cowriter/Coplanner/Cobrowser panes receive leadSwitcher={leftPaneLeadSwitcher}',
  );
  assert(
    panelSource.includes(
      'LeadControls={leftPaneLeadSwitcher === "capsule" ? LeftPaneLeadControlsCapsule : LeftPaneLeadControls}',
    ),
    'CocoderPane receives capsule LeadControls wrapper when leftPaneLeadSwitcher is capsule',
  );

  const leadSource = readFileSync(
    new URL('../src/components/LeftPaneLeadControls.jsx', import.meta.url),
    'utf8',
  );
  assert(
    leadSource.includes('<SidebarModeSwitcher mode={mode} onSelectMode={onSelectMode} activeModes={activeModes} labels="none" />'),
    'LeftPaneLeadControls renders SidebarModeSwitcher with labels="none" and passes activeModes unchanged',
  );
});
