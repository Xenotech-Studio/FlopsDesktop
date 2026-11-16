const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { safeType } = require('../main/cobrowserTyping');

function fixture(html = '<input value="existing" placeholder="hint">', behavior) {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  const { window } = dom;
  const el = window.document.body.firstElementChild;
  let inserts = 0;
  let scripts = 0;
  const run = args => safeType({
    selector: 'document.body.firstElementChild',
    js: async script => { scripts++; return window.eval(script); },
    ready: async () => true,
    insert: async text => {
      inserts++;
      if (behavior) return behavior(el, text);
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? start;
      el.value = el.value.slice(0, start) + text + el.value.slice(end);
      el.dispatchEvent(new window.Event('input', { bubbles: true }));
      return {};
    },
    ...args,
  });
  return { el, window, run, counts: () => ({ inserts, scripts }) };
}

for (const text of ['', undefined, null, 0, false]) {
  test(`reject invalid text ${String(text)} before accessing target`, async () => {
    const f = fixture();
    assert.equal((await f.run({ text })).ok, false);
    assert.equal(f.el.value, 'existing');
    assert.deepEqual(f.counts(), { inserts: 0, scripts: 0 });
  });
}

test('nonempty default replaces without ever exposing an empty value', async () => {
  const f = fixture();
  const observed = [];
  f.el.addEventListener('input', () => observed.push(f.el.value));
  assert.equal((await f.run({ text: 'replacement' })).ok, true);
  assert.equal(f.el.value, 'replacement');
  assert.deepEqual(observed, ['replacement']);
});

test('clear=false preserves insertion behavior', async () => {
  const f = fixture();
  f.el.focus(); f.el.setSelectionRange(8, 8);
  assert.equal((await f.run({ text: '!', clear: false })).ok, true);
  assert.equal(f.el.value, 'existing!');
});

test('only explicit clear empties and sends input/change', async () => {
  const f = fixture();
  const events = [];
  for (const type of ['input', 'change']) f.el.addEventListener(type, () => events.push(type));
  assert.equal((await f.run({ action: 'clear' })).ok, true);
  assert.equal(f.el.value, '');
  assert.deepEqual(events, ['input', 'change']);
  assert.equal(f.counts().inserts, 0);
});

for (const args of [{ action: 'clear', text: 'x' }, { action: 'clear', submit: true },
  { action: 'clear', clear: false }, { text: 'x', clear: 'false' }, { action: 'fill', text: 'x' }]) {
  test(`invalid contract ${JSON.stringify(args)} does not mutate`, async () => {
    const f = fixture();
    assert.equal((await f.run(args)).ok, false);
    assert.equal(f.el.value, 'existing');
    assert.deepEqual(f.counts(), { inserts: 0, scripts: 0 });
  });
}

test('placeholder remains a hint, never a value to clear', async () => {
  const f = fixture('<input placeholder="Please choose">');
  assert.equal((await f.run({ text: '' })).ok, false);
  assert.equal(f.el.value, '');
  assert.equal(f.el.placeholder, 'Please choose');
  assert.equal((await f.run({ text: 'actual' })).ok, true);
  assert.equal(f.el.value, 'actual');
  assert.equal(f.el.placeholder, 'Please choose');
});

test('editable combobox rejects empty text; typing only filters', async () => {
  const f = fixture('<input role="combobox" value="chosen">');
  assert.equal((await f.run({ text: '' })).ok, false);
  assert.equal(f.el.value, 'chosen');
  const result = await f.run({ text: 'filter' });
  assert.equal(result.ok, true);
  assert.equal(result.input_only, true);
  assert.equal(result.selection_completed, false);
});

for (const html of ['<input readonly value="existing">', '<input disabled value="existing">',
  '<input type="number" value="123">', '<input type="checkbox" checked>',
  '<select><option selected>existing</option></select>', '<button>existing</button>',
  '<input role="combobox" readonly value="existing">']) {
  test(`unsupported target cannot be typed or cleared: ${html}`, async () => {
    const f = fixture(html);
    const before = f.el.outerHTML;
    assert.equal((await f.run({ text: 'new' })).ok, false);
    assert.equal((await f.run({ action: 'clear' })).ok, false);
    assert.equal(f.el.outerHTML, before);
    assert.equal(f.counts().inserts, 0);
  });
}

test('sanitization cannot turn newline-only input into an implicit clear', async () => {
  const f = fixture();
  assert.equal((await f.run({ text: '\n' })).error, 'input_text_would_be_sanitized');
  assert.equal(f.el.value, 'existing');
  assert.equal(f.counts().inserts, 0);
});

test('maxlength failure is rejected before selecting/replacing', async () => {
  const f = fixture('<input value="old" maxlength="3">');
  assert.equal((await f.run({ text: 'long' })).error, 'input_exceeds_maxlength');
  assert.equal(f.el.value, 'old');
});

test('failed focus cannot insert into some other active input', async () => {
  const f = fixture();
  f.el.focus = () => {};
  assert.equal((await f.run({ text: 'new' })).error, 'input_focus_failed');
  assert.equal(f.el.value, 'existing');
  assert.equal(f.counts().inserts, 0);
});

test('unsupported selection refuses replacement instead of appending', async () => {
  const f = fixture();
  f.el.select = () => {};
  assert.equal((await f.run({ text: 'new' })).error, 'input_selection_unsupported');
  assert.equal(f.el.value, 'existing');
  assert.equal(f.counts().inserts, 0);
});

for (const failure of ['reject', 'error', 'timeout', 'noop']) {
  test(`CDP ${failure}: preserve old value, no fallback/retry`, async () => {
    const f = fixture(undefined, () => {
      if (failure === 'reject') throw Error('session detached');
      return failure === 'error' ? { __error: 'detached' } : failure === 'timeout' ? { __timeout: true } : {};
    });
    const result = await f.run({ text: 'replacement' });
    assert.equal(result.ok, false);
    assert.equal(result.retry_safe, false);
    assert.equal(f.el.value, 'existing');
    assert.equal(f.counts().inserts, 1);
  });
}

test('CDP timeout after delivery reports unknown without duplicate insertion', async () => {
  const f = fixture(undefined, (el, text) => { el.value = text; return { __timeout: true }; });
  const result = await f.run({ text: 'replacement' });
  assert.equal(result.error, 'input_outcome_unknown');
  assert.equal(f.el.value, 'replacement');
  assert.equal(f.counts().inserts, 1);
});

test('debugger unavailable refuses before any DOM mutation', async () => {
  const f = fixture();
  assert.equal((await f.run({ text: 'new', ready: async () => false })).ok, false);
  assert.equal(f.el.value, 'existing');
  assert.equal(f.counts().scripts, 0);
});

test('site handler rejects input: report unverified, never claim success or restore blindly', async () => {
  const f = fixture();
  f.el.addEventListener('input', () => { f.el.value = ''; });
  const result = await f.run({ text: 'replacement' });
  assert.equal(result.error, 'input_not_verified');
  assert.equal(result.outcome_unknown, true);
  assert.equal(f.counts().inserts, 1);
});
