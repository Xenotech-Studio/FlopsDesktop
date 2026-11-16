// Fixed-shape input operation. Never delete before CDP has inserted replacement text.
const { randomUUID } = require('node:crypto');

function validateTyping(text, clear, action = 'type', submit = false) {
  if (!['type', 'clear'].includes(action)) return 'invalid_input_action';
  if (clear !== undefined && typeof clear !== 'boolean') return 'invalid_clear';
  if (action === 'clear') {
    if ((text !== undefined && text !== '') || clear === false || submit) return 'invalid_explicit_clear';
  } else if (typeof text !== 'string' || text.length === 0) {
    return 'nonempty_text_required; use action="clear" only for intentional clearing';
  }
  return null;
}

// Runs in the isolated world; placeholder is deliberately never read as a value.
function prepareTyping(el, token, replace, explicitClear, text) {
  if (!el || !el.isConnected) return { ok: false, error: 'input_target_missing' };
  const tag = el.tagName;
  const plain = tag === 'TEXTAREA' || (tag === 'INPUT' &&
    ['text', 'search', 'email', 'url', 'tel', 'password'].includes(el.type));
  if ((!plain && !el.isContentEditable) || el.disabled || el.readOnly ||
      el.matches(':disabled') || el.closest('[inert], [aria-disabled="true"], [aria-readonly="true"]')) {
    return { ok: false, error: 'target_not_editable' };
  }
  if (!explicitClear && plain && el.maxLength >= 0 &&
      (replace ? text.length : el.value.length + text.length) > el.maxLength) {
    return { ok: false, error: 'input_exceeds_maxlength' };
  }
  if (!explicitClear && plain) {
    const probe = el.cloneNode(false);
    const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(probe, text);
    if (probe.value !== text) return { ok: false, error: 'input_text_would_be_sanitized' };
  }
  const before = plain ? el.value : el.textContent;
  el.focus();
  if (document.activeElement !== el) return { ok: false, error: 'input_focus_failed' };
  globalThis.__flopsTypingTargets ||= new Map();
  globalThis.__flopsTypingTargets.set(token, { el, plain, before, expected: explicitClear ? '' : replace ? text : null });
  if (explicitClear) {
    if (plain) {
      const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, '');
    } else el.textContent = '';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (replace) {
    if (plain) {
      // Chromium email inputs expose selected text but not selectionStart/End.
      try { el.select(); } catch (_) { return { ok: false, error: 'input_selection_failed' }; }
      const selectedRange = el.selectionStart === 0 && el.selectionEnd === before.length;
      const selectedEmail = el.type === 'email' && window.getSelection()?.toString() === before;
      if (!selectedRange && !selectedEmail) {
        return { ok: false, error: 'input_selection_unsupported' };
      }
    } else {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }
  return { ok: true, selection_completed: false,
    input_only: el.getAttribute('role') === 'combobox' || !!el.closest('[role="combobox"]') };
}

function inspectTyping(token, remove) {
  const entry = globalThis.__flopsTypingTargets?.get(token);
  if (remove) globalThis.__flopsTypingTargets?.delete(token);
  if (!entry || !entry.el.isConnected) return { ok: false, error: 'input_target_changed' };
  const value = entry.plain ? entry.el.value : entry.el.textContent;
  return { ok: true, verified: entry.expected !== null && value === entry.expected,
    changed: value !== entry.before };
}

async function safeType({ text, clear, action = 'type', submit = false, selector, js, ready, insert }) {
  const error = validateTyping(text, clear, action, submit);
  if (error) return { ok: false, error };
  if (action === 'type' && !await ready()) return { ok: false, error: 'input_debugger_unavailable' };
  const token = randomUUID();
  const inspect = remove => js(`(${inspectTyping})(${JSON.stringify(token)}, ${remove})`);
  try {
    const prepared = await js(`(${prepareTyping})(${selector}, ${JSON.stringify(token)}, ${clear !== false}, ${action === 'clear'}, ${JSON.stringify(text ?? '')})`);
    if (!prepared?.ok) return prepared || { ok: false, error: 'input_prepare_failed' };
    if (action === 'type') {
      let result;
      try { result = await insert(text); }
      catch (e) { result = { __error: String(e.message || e) }; }
      if (!result || result.__error || result.__timeout) {
        return { ok: false, error: result?.__timeout ? 'input_outcome_unknown' : 'input_dispatch_failed',
          outcome_unknown: true, retry_safe: false, selection_completed: false };
      }
    }
    const state = await inspect(false);
    if (!state?.ok || (clear !== false && !state.verified) || (clear === false && !state.changed)) {
      return { ok: false, error: 'input_not_verified', outcome_unknown: true, retry_safe: false, selection_completed: false };
    }
    return { ok: true, via: action === 'clear' ? 'js_clear' : 'cdp', verified: true,
      input_only: prepared.input_only, selection_completed: false };
  } catch (_) {
    return { ok: false, error: 'input_outcome_unknown', outcome_unknown: true, retry_safe: false };
  } finally {
    // Best effort only: a blocked renderer cannot provide atomic rollback.
    await inspect(true).catch(() => {});
  }
}

module.exports = { validateTyping, safeType };
