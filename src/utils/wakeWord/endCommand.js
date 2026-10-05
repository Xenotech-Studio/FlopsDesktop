/**
 * 待命唤醒这一轮的「结束词」判定：一段识别定稿文字的**结尾**是结束词 → 触发发送，并把结束词
 * （连同紧邻的标点、语气词、单独成句的「好的 / 那就」之类衔接）从文字里剥掉。
 *
 * 只在结尾匹配：「把这个发送给他」结尾是「他」，不触发。匹配只忽略空白 / 标点 / 大小写，
 * 不做近音或模糊纠错（「发松」不算）——宁可漏触发让用户再说一遍，也不误发。
 */
import {
  WAKE_TURN_END_LEADINS,
  WAKE_TURN_END_PARTICLES,
  WAKE_TURN_END_WORDS,
} from './turnConfig.js';

const isSkippable = (ch) => /[\s\p{P}\p{S}]/u.test(ch);
const trimTail = (s) => s.replace(/[\s\p{P}\p{S}]+$/u, '');

/** s 末尾（忽略其中空白/标点、大小写）是否为 word；是则返回 word 在 s 中的起始下标，否则 -1 */
function matchTail(s, word) {
  const w = word.toLowerCase();
  let j = w.length - 1;
  let i = s.length - 1;
  for (; i >= 0 && j >= 0; i--) {
    const ch = s[i];
    if (isSkippable(ch)) continue;
    if (ch.toLowerCase() !== w[j]) return -1;
    j--;
  }
  return j < 0 ? i + 1 : -1;
}

function stripEndWord(s, words) {
  const t = trimTail(s);
  for (const w of words) {
    const at = matchTail(t, w);
    if (at >= 0) return t.slice(0, at);
  }
  return null;
}

/**
 * @param {string} text  一段识别的定稿文字
 * @returns {{ triggered: boolean, text: string }} triggered=false 时 text 原样返回
 */
export function parseEndCommand(
  text,
  { endWords = WAKE_TURN_END_WORDS, leadIns = WAKE_TURN_END_LEADINS, particles = WAKE_TURN_END_PARTICLES } = {},
) {
  const raw = String(text || '');
  let t = trimTail(raw);
  // 结束词后的语气词（「发送吧」）
  let k = t.length;
  while (k > 0 && particles.includes(t[k - 1])) k--;
  let s = stripEndWord(t.slice(0, k), endWords);
  if (s === null) return { triggered: false, text: raw };

  // 继续往前剥：连说的结束词（「完毕，发送」）、单独成句的衔接（「好的，发送」）
  for (;;) {
    const next = stripEndWord(s, endWords);
    if (next !== null) {
      s = next;
      continue;
    }
    const t2 = trimTail(s);
    const lead = leadIns.find((w) => {
      const at = matchTail(t2, w);
      return at >= 0 && (at === 0 || isSkippable(t2[at - 1]));
    });
    if (!lead) break;
    s = t2.slice(0, matchTail(t2, lead));
  }
  // 剥掉结束词前的逗号/顿号等连接标点与空白，句末的 。？！ 留给正文
  return { triggered: true, text: s.replace(/[\s,，、;；:：]+$/u, '') };
}

/**
 * 唤醒这一轮里一段识别定稿后的处置（startWakeTurn 的 onSegmentEnd 照此执行）：
 *  - noise：没识别出字（提示音/杂音），不算开口；
 *  - continue：没说结束词，commitText 原样累积进输入框，继续听；
 *  - send：结尾是结束词，commitText 为剥掉结束词后的文字；调用方转正后若输入框仍为空则不发、继续听。
 * @returns {{ action: 'noise' | 'continue' | 'send', commitText: string }}
 */
export function decideWakeSegment(finalText, options) {
  const raw = String(finalText || '');
  if (!raw.trim()) return { action: 'noise', commitText: raw };
  const cmd = parseEndCommand(raw, options);
  return cmd.triggered ? { action: 'send', commitText: cmd.text } : { action: 'continue', commitText: raw };
}
