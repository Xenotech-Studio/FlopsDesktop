// Execute the production entry's complete early bootstrap, not a copied UA rule.
// Stop before product imports: a test must not start core/update/bridge services.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
module.exports = function bootstrap(root) {
  const file = path.join(root, 'main.js');
  const source = fs.readFileSync(file, 'utf8');
  const end = source.indexOf('const { spawnSync }');
  assert(end > 0, 'review production bootstrap boundary after entry changes');
  const prefix = source.slice(0, end);
  assert(prefix.includes('app.userAgentFallback ='), 'UA must initialize before other modules');
  vm.runInNewContext(prefix, { require(name) {
    assert.equal(name, 'electron', 'no product/session modules before UA bootstrap');
    return require('electron');
  } }, { filename: file });
  return source;
};
