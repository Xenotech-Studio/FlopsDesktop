// Render the complete production SettingsTab with React SSR. Unrelated leaf panels are inert.
// The external-store adapter supplies the SSR snapshot; modal seeds exercise existing UI states.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babel = require('@babel/core');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const root = path.resolve(__dirname, '../..');
const compiled = new Map();
function renderSettings(props, modal = null) {
  let stateIndex = 0;
  const react = { ...React,
    useSyncExternalStore: (subscribe, snapshot) => React.useSyncExternalStore(subscribe, snapshot, snapshot),
    useState(initial) {
      const index = stateIndex++;
      if (modal && index === 1) initial = modal.step;
      if (modal && index === 2) initial = modal.provider || '';
      return React.useState(initial);
    },
  };
  const modules = new Map();
  const real = new Set(['src/components/SettingsTab.jsx', 'src/components/ModelCapabilityIcons.jsx', 'src/components/ModelTooltip.jsx',
    'src/hooks/useAgentMemory.js', 'src/utils/models.js', 'src/utils/modelContextWindow.mjs',
    'src/constants/pricingDisplay.js', 'src/utils/backdropDismiss.js']);
  function load(file) {
    const relative = path.relative(root, file);
    if (!real.has(relative)) {
      if (relative === 'src/lib/localSettings.js') return { CLEARABLE_NAMESPACES: [] };
      return { __esModule: true, default: () => null };
    }
    if (modules.has(file)) return modules.get(file).exports;
    if (!compiled.has(file)) compiled.set(file, babel.transformSync(fs.readFileSync(file, 'utf8'), {
      filename: file, babelrc: false, configFile: false,
      presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }], ['@babel/preset-react', { runtime: 'classic' }]],
    }).code);
    const module = { exports: {} };
    modules.set(file, module);
    vm.runInNewContext(compiled.get(file), { module, exports: module.exports, console,
      require(name) {
        if (name === 'react') return react;
        if (!name.startsWith('.')) return require(name);
        return load(path.resolve(path.dirname(file), name));
      }, window: {},
    }, { filename: file });
    return module.exports;
  }
  const Settings = load(path.join(root, 'src/components/SettingsTab.jsx')).default;
  let tree;
  const defaults = { activeSection: 'models', coreApi: {},
    runtimeInfoStore: { subscribe: () => () => {}, getSnapshot: () => null },
    allowlistSelectedIds: [], allowlistProviderKeys: [], allowlistProvidersExpanded: {},
  };
  function Probe() { tree = Settings({ ...defaults, ...props }); return tree; }
  const html = renderToStaticMarkup(React.createElement(Probe));
  return { tree, html };
}
function elements(tree, predicate) {
  const result = [];
  function visit(node) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    if (predicate(node)) result.push(node);
    visit(node.props?.children);
  }
  visit(tree);
  return result;
}
module.exports = { renderSettings, elements };
