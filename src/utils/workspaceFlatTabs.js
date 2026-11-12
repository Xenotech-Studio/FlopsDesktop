/**
 * 工作区「扁平 tab 列表」——把四个 coxx 模式当作**一个整体有序列表**。
 *
 * 设计对标移动端走马灯（FlopsMobile `src/utils/collabLayout.ts` 的 `collabTabs()`）：
 * 那边把所有模式的打开项按模式顺序摊成一个一维数组，塞进**单个** PagerView。于是
 * 「模式内换 tab」与「跨到下一个模式」根本不是两件事，而是同一个 `index ± 1` ——
 * 移动端整份代码里没有任何 nextMode / 边界交接分支，跨模式是扁平化的结构性副产品。
 * 这里照搬那个模型，让 ⌘⇧← / ⌘⇧→ 在桌面端得到同一套语义。
 *
 * ── 语义（每一条都有对应单测，见 __tests__/workspaceFlatTabs.test.js）────────────
 *  · 顺序：coplanner → cowriter → cocoder → cobrowser（见 WORKSPACE_FLAT_MODES）。
 *  · 只收 activeModes 里的模式（= 面板的 activeLeftPaneModes，「当前有打开项」）。
 *    没打开过的模式压根不在列表里，走不进去 —— 与模式切换器胶囊显示的那几格一致。
 *  · **在 activeModes 里但一项都没有的模式，占一个 placeholder 格**。这是本文件相对
 *    移动端唯一的刻意偏离：移动端空桶模式直接消失（`collabTabs` 里 for 循环 push 0 次），
 *    桌面端不能这么做 —— 「cocoder 开了 root 但零个文件 tab」是真实存在的状态，贡献 0 格
 *    的话那个模式既进不去也出不来。给它留一格，切过去即可，不再选中任何具体项。
 *  · 两端夹死，**不循环**（对标移动端：pager 底层在 0 / count-1 自然夹住，全仓无 wrap 逻辑）。
 *
 * 本文件**零依赖、纯函数**：既是为了可单测（node --test 直接跑），也是为了让模式顺序
 * 这个「单一事实来源」不反向依赖任何组件。sidebarModes.js 反过来按这里的顺序排列。
 *
 * 触发这套导航的**修饰键**判据不在这里，在 utils/navModifiers.js —— 那边要和对话层的判据
 * 摆在一起才看得出两者互斥。本文件只管「列表长什么样、怎么走」。
 */

/**
 * 四个 coxx 模式的规范顺序（左 → 右），整个工作区导航的单一事实来源。
 *
 * 与移动端 `MOBILE_COLLAB_MODES` 逐项一致。移动端注释里记的理由同样适用：coplanner 排最左，
 * 因为项目是「这次协同在做什么」的总纲，文档 / 代码 / 浏览器都是它下面的具体材料，
 * 从左往右正好是从纲到目。
 *
 * ⚠️ 不要和服务端 `LAYOUT_MODES`（cowriter 在前）搞混：那个是落库桶的优先级口径，
 * 与这里的**视觉顺序**是两码事。移动端同样把两份常量刻意分开（collabLayout.ts:22 vs :39），
 * 并在注释里写明不许合并。
 */
export const WORKSPACE_FLAT_MODES = ["coplanner", "cowriter", "cocoder", "cobrowser"];

/** tab 身份 = (mode, id) 压成字符串。对标移动端 `collabTabKey`：`${mode}:${id}`。
 *  placeholder 格的 id 为空串，于是 key 形如 `cocoder:` —— 与移动端占位格写法一致。 */
export function flatTabKey(mode, id) {
  return `${String(mode || "")}:${String(id == null ? "" : id)}`;
}

/** 打开项列表规范化：去空白、去空、去重且**保序**。对标移动端 hydrate 里的 `norm()`。
 *  去重不是洁癖：列表来自若干条独立的落库 / 回填路径，重复 id 会让同一格在导航里出现两次，
 *  ⌘⇧→ 于是「按一下没动」。 */
function normIds(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const x of raw) {
    const s = String(x == null ? "" : x).trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/**
 * 摊平成一维 tab 列表。
 *
 * @param {object} state
 *   - `activeModes`: string[]，**当集合用**（顺序无关，顺序一律以 WORKSPACE_FLAT_MODES 为准，
 *      与 SidebarModeSwitcher 的 `SIDEBAR_MODES.filter(...)` 口径相同）
 *   - `mode`: string，当前可见模式（chatLayoutMode）
 *   - `[modeKey]`: `{ ids: string[], activeId: string|null }`，每个模式的**顶部 tab 条**列表
 *
 * 刻意不认识任何一种 tab 的**类型**：cocoder 那一格传进来的就是顶部 tab 条的 key 列表
 * （当前是文件 + Git Graph），日后顶部条加了别的类型，只要它进了那个列表就自动被遍历到，
 * 这里一行都不用改。
 *
 * @returns {{mode: string, id: string, key: string, placeholder: boolean}[]}
 */
export function workspaceFlatTabs(state) {
  const active = new Set(Array.isArray(state?.activeModes) ? state.activeModes.map((m) => String(m || "")) : []);
  // **当前可见的 mode 一定是成员**，哪怕它不在 activeModes 里。
  //
  // 「可见」与「在 activeModes 里」并不等价，这是两套判据：coplanner / cobrowser 只要 mode
  // 命中就可见（cobrowserVisible 压根不看 cobrowserOpen），但它们要进 activeLeftPaneModes
  // 还得有打开项。两者一旦错开，当前 mode 就整个不在列表里 → activeFlatTabKey 解析不出锚点
  // → planFlatTabStep 判 handled:false → **快捷键完全失灵**，表现就是「从 cobrowser 按
  // ⌘⇧←→ 切不回来」，而且是静默的（连吞键都不吞）。
  //
  // 补在这里而不是去改 activeLeftPaneModes：那个是给模式切换器胶囊用的「有打开项才显示」，
  // 语义正确，不该为导航让步。导航要的是另一件事——你现在站着的那一格必须在地图上。
  const curMode = String(state?.mode || "").trim();
  if (curMode && WORKSPACE_FLAT_MODES.includes(curMode)) active.add(curMode);
  const out = [];
  for (const mode of WORKSPACE_FLAT_MODES) {
    if (!active.has(mode)) continue;
    const ids = normIds(state?.[mode]?.ids);
    if (ids.length === 0) {
      out.push({ mode, id: "", key: flatTabKey(mode, ""), placeholder: true });
      continue;
    }
    for (const id of ids) out.push({ mode, id, key: flatTabKey(mode, id), placeholder: false });
  }
  return out;
}

/**
 * 当前落点在扁平列表里的 key；不在列表里时返回 null。
 *
 * 对标移动端 `activeCollabTabKey()`，但**不做跨模式兜底**：移动端那份在 active 模式桶为空时
 * 会回落到别的模式（因为走马灯必须始终停在某一页上，没有「无选中」这个状态）；桌面端的左区
 * 允许 chatLayoutMode = "default"（左区整个不显示），此时返回 null 让导航安静地不动，
 * 比擅自把用户弹进某个模式要克制。
 *
 * 模式在列表里、但 activeId 对不上任何一格时（刚关掉当前项、落库回填慢了一拍），
 * 回落到该模式的第一格 —— 保证只要模式可见就一定有锚点，⌘⇧→ 不会因为对不上而失灵。
 */
export function activeFlatTabKey(state) {
  const tabs = workspaceFlatTabs(state);
  if (tabs.length === 0) return null;
  const mode = String(state?.mode || "").trim();
  if (!mode) return null;
  const inMode = tabs.filter((t) => t.mode === mode);
  if (inMode.length === 0) return null;
  const activeId = String(state?.[mode]?.activeId == null ? "" : state[mode].activeId).trim();
  const hit = activeId ? inMode.find((t) => t.id === activeId) : null;
  return (hit || inMode[0]).key;
}

/** ⌘⇧+数字 只到 9，第 10 格起没有快捷键、也就不出角标（与对话 tab 的 Cmd+数字 同一口径）。 */
export const FLAT_TAB_BADGE_MAX = 9;

/**
 * 某个 mode 的第一格在扁平列表里的 0-based 下标；该 mode 不在列表里则 -1。
 *
 * 三处 tab 条（cowriter 文档 / cocoder 文件 / cobrowser 标签）各自拿这个基数给自己的第 i 格
 * 现算角标 `base + i + 1`。于是**角标上的数字 = ⌘⇧←→ 要走的步数 = ⌘⇧+N 的落点**，三套语义
 * 同一个来源，不会各算各的然后漂移。
 *
 * coxx 模式互斥，同一时刻只有一个 mode 可见，所以实际效果是「当前可见模式的 tab 按它在整个
 * 扁平列表里的绝对序号显示」：cowriter 有 2 篇 → 显示 1、2；切到 cocoder 的 3 个文件 → 显示
 * 3、4、5。按 ⌘⇧+4 就直接跳到 cocoder 的第 2 个文件（先切模式再选中）。
 */
export function flatTabBaseIndex(state, mode) {
  const m = String(mode || "").trim();
  if (!m) return -1;
  return workspaceFlatTabs(state).findIndex((t) => t.mode === m);
}

/** 某个 tab 条第 index 格该显示的角标数字；没有基数（mode 不在列表里）或超过 9 → null。
 *  「base + i + 1、封顶 9」这条规则只写在这里，三处 tab 条都调它，不各写一份。 */
export function flatTabBadgeNumber(base, index) {
  const b = Math.floor(Number(base));
  const i = Math.floor(Number(index));
  if (!Number.isFinite(b) || b < 0 || !Number.isFinite(i) || i < 0) return null;
  const n = b + i + 1;
  return n <= FLAT_TAB_BADGE_MAX ? n : null;
}

/**
 * 规划一次 ⌘⇧+N（N = 角标上的数字，1-based）。
 *
 * 与 planFlatTabStep 共用同一份扁平列表，所以「角标写着 4」和「按 ⌘⇧+4 落到哪」必然一致。
 *
 * @returns {{handled: boolean, tab: object|null}} 语义同 planFlatTabStep：
 *   列表非空时 handled 恒为 true（越界就原地不动，但仍吞掉按键，理由同 planFlatTabStep）。
 */
export function planFlatTabJump(state, n) {
  const tabs = workspaceFlatTabs(state);
  if (tabs.length === 0) return { handled: false, tab: null };
  const i = Math.floor(Number(n));
  if (!Number.isFinite(i) || i < 1 || i > FLAT_TAB_BADGE_MAX) return { handled: false, tab: null };
  const tab = tabs[i - 1];
  if (!tab) return { handled: true, tab: null };
  // 已经站在这一格上：不重复派发（省掉一次落库 + 一次无意义的 mode 切换）。
  if (tab.key === activeFlatTabKey(state)) return { handled: true, tab: null };
  return { handled: true, tab };
}

/**
 * 规划一次 ⌘⇧← / ⌘⇧→。
 *
 * @param {object} state 同 workspaceFlatTabs
 * @param {number} delta 负数 = 向左，正数 = 向右
 * @returns {{handled: boolean, tab: object|null}}
 *   - `handled`：这次按键**属于工作区导航**，调用方应当 preventDefault。
 *     注意它在「已经到头、动不了」时**依然为 true** —— 到头了就该原地不动，
 *     而不是把按键漏给下层（漏下去会变成编辑器的「选到行首」，同一个键时灵时不灵最难用）。
 *     只有在压根没有工作区可导航（列表空 / 当前模式不在列表里，如 default 态）时才 false，
 *     那种情况下这个键不归我们管，原样放行。
 *   - `tab`：要落到的那一格；已到两端则为 null（夹死，不循环）。
 */
export function planFlatTabStep(state, delta) {
  const tabs = workspaceFlatTabs(state);
  if (tabs.length === 0) return { handled: false, tab: null };
  const key = activeFlatTabKey(state);
  if (!key) return { handled: false, tab: null };
  const idx = tabs.findIndex((t) => t.key === key);
  if (idx < 0) return { handled: false, tab: null };
  const next = idx + (delta < 0 ? -1 : 1);
  if (next < 0 || next >= tabs.length) return { handled: true, tab: null };
  return { handled: true, tab: tabs[next] };
}

/** 数字与箭头共用导航列表及当前锚点，避免跨模式时提示与实际落点漂移。
 *  number 超过 9 恒为 null（见 flatTabBadgeNumber）；direction 不受数字角标上限约束，
 *  相邻格哪怕序号超过 9 也照样给箭头。 */
export function workspaceFlatTabBadges(state) {
  const tabs = workspaceFlatTabs(state);
  const key = activeFlatTabKey(state);
  const active = tabs.findIndex(tab => tab.key === key);
  return tabs.map((tab, index) => ({
    ...tab,
    number: flatTabBadgeNumber(0, index),
    direction: active < 0 ? null : index === active - 1 ? 'left' : index === active + 1 ? 'right' : null,
  }));
}

/** Step between opened modes, restoring the persisted activeId or the first tab.
 * Empty modes retain a placeholder; unopened modes are skipped; endpoints clamp.
 */
export function planWorkspaceModeStep(state, delta) {
  const tabs = workspaceFlatTabs(state);
  const modes = WORKSPACE_FLAT_MODES.filter(mode => tabs.some(tab => tab.mode === mode));
  const index = modes.indexOf(state?.mode);
  if (index < 0) return { handled: false, tab: null };
  const mode = modes[index + (delta < 0 ? -1 : 1)];
  if (!mode) return { handled: true, tab: null };
  const candidates = tabs.filter(tab => tab.mode === mode);
  const remembered = String(state?.[mode]?.activeId ?? '').trim();
  return { handled: true, tab: candidates.find(tab => tab.id === remembered) || candidates[0] };
}

/** Only the current mode's previous/next reachable destinations (at most two).
 * Never return the current or non-adjacent modes; endpoints do not wrap.
 * Use the navigation planner so skipped/empty modes follow the same rules.
 */
export function workspaceModeBadges(state) {
  return [[-1, 'up'], [1, 'down']].flatMap(([delta, direction]) => {
    const { tab } = planWorkspaceModeStep(state, delta);
    return tab ? [{ mode: tab.mode, direction }] : [];
  });
}

/** Project cross-mode horizontal destinations onto their visible mode buttons.
 * Up/down still restore mode memory; left/right enter the boundary tab instead.
 * A mode hint may advertise both keys without claiming their tab IDs are equal.
 */
export function workspaceModeShortcutBadges(state) {
  const crossings = [-1, 1].map(delta => ({ delta, tab: planFlatTabStep(state, delta).tab }));
  return workspaceModeBadges(state).map(hint => {
    const crossing = crossings.find(({ tab }) => tab?.mode === hint.mode);
    return { ...hint, tabDirection: crossing ? (crossing.delta < 0 ? 'left' : 'right') : null };
  });
}
