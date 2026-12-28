#!/usr/bin/env node
'use strict';

// Read-only inspector for macOS WebAuthn / Apple Passwords signing & entitlement readiness.
// Never modifies entitlements, provisioning profiles, keychains, or signatures.

const fs = require('node:fs');
const path = require('node:path');
const {
  readMacSigningSnapshot,
  inspectWebAuthnCapabilities,
  parsePlistXmlSimple,
  appleEntitlementPrerequisites,
} = require('../main/webauthn/platformCapabilities');

function main() {
  const args = process.argv.slice(2);
  const targetApp = args.find((a) => !a.startsWith('--')) || null;
  const jsonMode = args.includes('--json');

  const plistPath = path.resolve(__dirname, '../secrets/entitlements.mac.plist');
  let repoPlist = {};
  if (fs.existsSync(plistPath)) {
    repoPlist = parsePlistXmlSimple(fs.readFileSync(plistPath, 'utf8'));
  }

  const macSigning = targetApp
    ? readMacSigningSnapshot({ appBundlePath: path.resolve(targetApp) })
    : readMacSigningSnapshot();

  const report = {
    checkedAt: new Date().toISOString(),
    targetApp: macSigning.appBundlePath,
    repoEntitlementsFile: path.relative(path.resolve(__dirname, '..'), plistPath),
    repoEntitlementKeys: Object.keys(repoPlist),
    macSigning,
    capabilities: inspectWebAuthnCapabilities({
      platform: 'darwin',
      electronVersion: require('../package.json').devDependencies?.electron || '45.0.0',
      macSigning,
    }),
    prerequisites: appleEntitlementPrerequisites(),
  };

  if (jsonMode) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }

  console.log('=== FlopsDesktop macOS WebAuthn / Apple Passwords Readiness (Read-Only) ===');
  console.log('Repo entitlements.mac.plist keys:', report.repoEntitlementKeys.join(', ') || '(none)');
  console.log('Inspected bundle:', report.targetApp || '(none)');
  console.log('Signed (non-adhoc):', report.macSigning.isSigned, '| Team:', report.macSigning.teamId || '(none)');
  console.log('Embedded provisioning profile:', report.macSigning.hasEmbeddedProvisioningProfile);
  console.log(
    'com.apple.developer.web-browser.public-key-credential:',
    Boolean(report.macSigning.entitlements?.['com.apple.developer.web-browser.public-key-credential']),
  );
  console.log('keychain-access-groups:', JSON.stringify(report.macSigning.entitlements?.['keychain-access-groups'] || []));
  console.log('\nAuthenticator availability:');
  for (const [key, info] of Object.entries(report.capabilities.authenticators)) {
    console.log(`  - ${key}: [${info.status}] ${info.reason}`);
  }
  console.log('\nPrerequisites for Apple Passwords on third-party sites (e.g. npm):');
  for (const [i, step] of report.prerequisites.steps.entries()) {
    console.log(`  ${i + 1}. ${step}`);
  }
}

if (require.main === module) {
  main();
}
