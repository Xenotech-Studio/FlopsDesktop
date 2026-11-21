import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('..', import.meta.url);
const source = (name) => readFileSync(new URL(name, root), 'utf8');

test('document/code layout and shared browser selection use the same inbox dispatcher', () => {
  const app = source('src/index.js');
  const layout = app.indexOf('ev.type === "cowriter_layout"');
  const browser = app.indexOf('ev.type === "cobrowser_shared_selection"');
  assert.ok(layout >= 0 && browser > layout);
  assert.match(app, /flopsInboxCowriterLayout/);
  assert.match(app, /flopsInboxCobrowserSharedSelection/);
});

test('shared browser selection has inbox reconnect reconciliation, not a polling loop', () => {
  const pane = source('src/components/CobrowserPane.jsx');
  assert.match(pane, /flopsInboxReconnected/);
  assert.match(pane, /flopsInboxCobrowserSharedSelection/);
  assert.doesNotMatch(pane, /setInterval\(\(\) => void fetchSharedTabs/);
});
