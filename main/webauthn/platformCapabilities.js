'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DEFAULT_BUNDLE_ID = 'studio.xenotech.flopsdesktop';
const DEFAULT_TEAM_ID = '9WLTK2DC27';

function parsePlistXmlSimple(xml) {
  const result = {};
  if (typeof xml !== 'string' || !xml.trim()) return result;
  const dictMatch = xml.match(/<dict>([\s\S]*)<\/dict>/i);
  if (!dictMatch) return result;
  const body = dictMatch[1];
  const tokenRe = /<key>([^<]+)<\/key>\s*(<true\s*\/>|<false\s*\/>|<string>([^<]*)<\/string>|<array>([\s\S]*?)<\/array>)/gi;
  let m;
  while ((m = tokenRe.exec(body)) !== null) {
    const key = m[1].trim();
    const valToken = m[2];
    if (/^<true/i.test(valToken)) {
      result[key] = true;
    } else if (/^<false/i.test(valToken)) {
      result[key] = false;
    } else if (/^<string>/i.test(valToken)) {
      result[key] = (m[3] || '').trim();
    } else if (/^<array>/i.test(valToken)) {
      const items = [];
      const itemRe = /<string>([^<]*)<\/string>/gi;
      let im;
      while ((im = itemRe.exec(m[4] || '')) !== null) {
        items.push(im[1].trim());
      }
      result[key] = items;
    }
  }
  return result;
}

function resolveMacAppBundlePath(execPath = process.execPath) {
  if (!execPath || typeof execPath !== 'string') return null;
  const marker = '.app/';
  const idx = execPath.indexOf(marker);
  if (idx === -1) return null;
  return execPath.slice(0, idx + 4);
}

function readMacSigningSnapshot({
  appBundlePath = resolveMacAppBundlePath(),
  execFile = execFileSync,
  existsSync = fs.existsSync,
} = {}) {
  const snapshot = {
    appBundlePath: appBundlePath || null,
    isSigned: false,
    isAdHoc: false,
    teamId: '',
    bundleId: '',
    hasEmbeddedProvisioningProfile: false,
    entitlements: {},
    inspectError: '',
  };
  if (!appBundlePath || !existsSync(appBundlePath)) {
    snapshot.inspectError = 'app_bundle_not_found';
    return snapshot;
  }
  snapshot.hasEmbeddedProvisioningProfile = existsSync(
    path.join(appBundlePath, 'Contents', 'embedded.provisionprofile'),
  );
  try {
    const infoOut = execFile('/usr/bin/codesign', ['-dv', appBundlePath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
    });
    parseCodesignDetails(String(infoOut || ''), snapshot);
  } catch (err) {
    // codesign -dv writes metadata to stderr even on exit 0 or non-zero.
    const combined = `${err?.stdout || ''}\n${err?.stderr || ''}`;
    parseCodesignDetails(combined, snapshot);
  }
  try {
    const entOut = execFile('/usr/bin/codesign', ['-d', '--entitlements', ':-', appBundlePath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
    });
    snapshot.entitlements = parsePlistXmlSimple(String(entOut || ''));
  } catch (err) {
    const combined = `${err?.stdout || ''}\n${err?.stderr || ''}`;
    if (combined.includes('<plist')) {
      snapshot.entitlements = parsePlistXmlSimple(combined);
    } else if (!snapshot.inspectError) {
      snapshot.inspectError = 'entitlements_unreadable';
    }
  }
  return snapshot;
}

function parseCodesignDetails(text, snapshot) {
  if (!text) return;
  const idMatch = text.match(/^Identifier=(.+)$/m);
  if (idMatch) snapshot.bundleId = idMatch[1].trim();
  const teamMatch = text.match(/^TeamIdentifier=(.+)$/m);
  if (teamMatch) {
    const team = teamMatch[1].trim();
    if (team && team !== 'not set') snapshot.teamId = team;
  }
  const sigMatch = text.match(/^Signature=(.+)$/m);
  if (sigMatch && sigMatch[1].trim().toLowerCase() === 'adhoc') {
    snapshot.isAdHoc = true;
  }
  snapshot.isSigned = Boolean(snapshot.teamId) && !snapshot.isAdHoc;
}

function parseWindowsBuild(releaseStr = os.release()) {
  const parts = String(releaseStr || '').split('.').map(n => Number.parseInt(n, 10));
  if (parts.length < 3 || parts.some(Number.isNaN)) return { major: 0, minor: 0, build: 0 };
  return { major: parts[0], minor: parts[1], build: parts[2] };
}

function appleEntitlementPrerequisites({ bundleId = DEFAULT_BUNDLE_ID, teamId = DEFAULT_TEAM_ID } = {}) {
  const appIdentifier = `${teamId}.${bundleId}`;
  const touchIdGroup = `${appIdentifier}.webauthn`;
  return {
    bundleId,
    teamId,
    appIdentifier,
    touchIdAccessGroup: touchIdGroup,
    requiredManagedEntitlement: 'com.apple.developer.web-browser.public-key-credential',
    steps: [
      '使用 Apple Developer 组织账号的 Account Holder 身份提交「Web Browser Public Key Credential Requests」受管权限申请，绑定显式 App ID（' + bundleId + '）。',
      '确保 Info.plist 声明 http/https URL schemes 且应用具备浏览器导航栏与网页渲染能力，满足 Apple 浏览器评审条件。',
      '在 Apple Developer Portal 为 App ID 启用 Keychain Sharing（' + touchIdGroup + '）及已获批的 Web Browser Public Key Credential 能力，生成并下载对应的 Developer ID Provisioning Profile。',
      '打包时将 Provisioning Profile 嵌入 Contents/embedded.provisionprofile，并在签名 entitlements 中加入 com.apple.application-identifier、keychain-access-groups 与 com.apple.developer.web-browser.public-key-credential（未获批前勿改动默认签名配置）。',
      '第三方站点 Apple 密码/iCloud 钥匙串还需 Electron/Chromium 接线 device::fido::mac::icloud_keychain（Electron 45 内置 platformPasskeys 仅支持 associated-domains + AASA，无法覆盖 npmjs.com）。',
    ],
  };
}

function inspectWebAuthnCapabilities({
  platform = process.platform,
  electronVersion = process.versions?.electron || '',
  app = null,
  systemPreferences = null,
  safeStorage = null,
  macSigning = null,
  windowsRelease = null,
  existsSync = fs.existsSync,
  env = process.env,
} = {}) {
  const hasConfigureApi = typeof app?.configureWebAuthn === 'function';
  const safeStorageAvailable = (() => {
    if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function') return false;
    try {
      if (!safeStorage.isEncryptionAvailable()) return false;
      if (platform === 'linux') {
        const backend = typeof safeStorage.getSelectedStorageBackend === 'function'
          ? safeStorage.getSelectedStorageBackend()
          : 'unknown';
        if (backend === 'basic_text' || backend === 'unknown') return false;
      }
      return true;
    } catch {
      return false;
    }
  })();

  const base = {
    platform,
    electronVersion,
    hasConfigureWebAuthnApi: hasConfigureApi,
    nativeDefaultFlowPreserved: true,
    configureWebAuthnOptions: null,
    prerequisites: appleEntitlementPrerequisites(),
    authenticators: {
      applePasswordsThirdParty: {
        id: 'applePasswordsThirdParty',
        label: 'Apple 密码 / iCloud 钥匙串（第三方站点）',
        available: false,
        status: 'unsupported_platform',
        reason: '仅在 macOS 上适用。',
      },
      macosTouchID: {
        id: 'macosTouchID',
        label: '本机 Touch ID（此 Mac，不跨设备同步）',
        available: false,
        status: 'unsupported_platform',
        reason: '仅在 macOS 上适用。',
      },
      macosAssociatedDomainPasskeys: {
        id: 'macosAssociatedDomainPasskeys',
        label: 'Apple 关联域名通行密钥（仅限配置 AASA 的站点）',
        available: false,
        status: 'unsupported_platform',
        reason: '仅在 macOS 上适用，且不能覆盖 npm 等第三方站点。',
      },
      windowsHello: {
        id: 'windowsHello',
        label: 'Windows Hello / 系统原生 WebAuthn（含手机与安全密钥）',
        available: false,
        status: 'unsupported_platform',
        reason: '仅在 Windows 上适用。',
      },
      externalSecurityKey: {
        id: 'externalSecurityKey',
        label: '外置安全密钥（USB / FIDO2）',
        available: true,
        status: 'available',
        reason: '通过 Chromium 原生 FIDO2 传输支持外置安全密钥。',
      },
      hybridPhoneQr: {
        id: 'hybridPhoneQr',
        label: '附近手机扫码通行密钥（FIDO Hybrid / caBLEv2）',
        available: false,
        status: 'unsupported_platform',
        reason: '当前平台未启用桌面端自绘 hybrid 二维码路径。',
      },
      flopsPasskeys: {
        id: 'flopsPasskeys',
        label: 'Flops 通行密钥（端到端加密跨设备同步）',
        available: false,
        vaultAvailable: safeStorageAvailable,
        browserWebAuthnBridgeAvailable: false,
        status: safeStorageAvailable ? 'vault_ready_bridge_disabled' : 'safe_storage_unavailable',
        reason: safeStorageAvailable
          ? '端到端加密库、设备信任审批与标准 WebAuthn 签名引擎已就绪；因 Electron 45 未开放自定义认证器提供方接口且禁止篡改网页 navigator.credentials 或使用虚拟认证器，网页直连桥默认关闭。'
          : '系统安全存储不可用，无法解锁或同步 Flops 通行密钥库。',
      },
    },
  };

  if (platform === 'darwin') {
    const signing = macSigning || readMacSigningSnapshot({ existsSync });
    const ent = signing.entitlements || {};
    const bundleId = signing.bundleId && signing.bundleId !== 'Electron' ? signing.bundleId : DEFAULT_BUNDLE_ID;
    const teamId = signing.teamId || DEFAULT_TEAM_ID;
    const expectedTouchIdGroup = `${teamId}.${bundleId}.webauthn`;
    const keychainGroups = Array.isArray(ent['keychain-access-groups']) ? ent['keychain-access-groups'] : [];
    const matchedTouchIdGroup = keychainGroups.find(
      g => g === expectedTouchIdGroup || g.endsWith(`.${bundleId}.webauthn`),
    ) || null;
    const associatedDomains = Array.isArray(ent['com.apple.developer.associated-domains'])
      ? ent['com.apple.developer.associated-domains'].filter(d => String(d).startsWith('webcredentials:'))
      : [];
    const hasAppId = Boolean(ent['com.apple.application-identifier']);
    const hasBrowserPasskeyEntitlement = ent['com.apple.developer.web-browser.public-key-credential'] === true;
    const canPromptTouchID = (() => {
      try {
        return typeof systemPreferences?.canPromptTouchID === 'function' ? Boolean(systemPreferences.canPromptTouchID()) : false;
      } catch {
        return false;
      }
    })();

    base.macSigning = {
      isSigned: signing.isSigned,
      isAdHoc: signing.isAdHoc,
      teamId: signing.teamId,
      bundleId: signing.bundleId,
      hasEmbeddedProvisioningProfile: signing.hasEmbeddedProvisioningProfile,
      hasApplicationIdentifier: hasAppId,
      hasWebBrowserPublicKeyCredential: hasBrowserPasskeyEntitlement,
      hasTouchIdAccessGroup: Boolean(matchedTouchIdGroup),
      associatedWebCredentialsDomains: associatedDomains,
      canPromptTouchID,
    };
    base.prerequisites = appleEntitlementPrerequisites({ bundleId, teamId });

    // 1. Third-party Apple Passwords / iCloud Keychain (e.g. npmjs.com)
    if (!signing.isSigned || !signing.hasEmbeddedProvisioningProfile || !hasAppId || !hasBrowserPasskeyEntitlement) {
      const missing = [];
      if (!signing.isSigned) missing.push('Apple Developer 正式签名（当前为未签名/开发运行态）');
      if (!signing.hasEmbeddedProvisioningProfile) missing.push('Contents/embedded.provisionprofile');
      if (!hasAppId) missing.push('com.apple.application-identifier');
      if (!hasBrowserPasskeyEntitlement) missing.push('com.apple.developer.web-browser.public-key-credential 受管权限');
      base.authenticators.applePasswordsThirdParty = {
        id: 'applePasswordsThirdParty',
        label: 'Apple 密码 / iCloud 钥匙串（第三方站点）',
        available: false,
        status: 'needs_apple_entitlement',
        missing,
        reason: `尚未具备第三方站点 Apple 密码浏览器授权，缺少：${missing.join('、')}。普通 associated-domains 无法覆盖 npm 等第三方站点。`,
      };
    } else {
      // Even with the managed entitlement signed, stock Electron 45's `platformPasskeys`
      // uses ASAuthorizationController (associated domains) rather than Chromium's iCloudKeychain browser path.
      base.authenticators.applePasswordsThirdParty = {
        id: 'applePasswordsThirdParty',
        label: 'Apple 密码 / iCloud 钥匙串（第三方站点）',
        available: false,
        status: 'needs_electron_browser_bridge',
        missing: ['Electron Chromium iCloudKeychain 浏览器委托接线'],
        reason: '已检测到 com.apple.developer.web-browser.public-key-credential 权限，但当前标准 Electron 45 的 platformPasskeys 仅走 ASAuthorizationController（需关联域名），仍需 Electron/Chromium 原生 iCloudKeychain 浏览器委托接线。',
      };
    }

    // 2. macOS Touch ID device-bound platform authenticator (covers arbitrary third-party RPs including npm!)
    const touchIdMissing = [];
    if (!hasConfigureApi) touchIdMissing.push('Electron 45 app.configureWebAuthn API');
    if (!canPromptTouchID) touchIdMissing.push('本机 Touch ID / Secure Enclave');
    if (!signing.isSigned) touchIdMissing.push('Apple Developer 正式签名');
    if (!signing.hasEmbeddedProvisioningProfile) touchIdMissing.push('Contents/embedded.provisionprofile');
    if (!matchedTouchIdGroup) touchIdMissing.push(`keychain-access-groups (${expectedTouchIdGroup})`);

    if (touchIdMissing.length === 0) {
      base.authenticators.macosTouchID = {
        id: 'macosTouchID',
        label: '本机 Touch ID（此 Mac，不跨设备同步）',
        available: true,
        status: 'available',
        keychainAccessGroup: matchedTouchIdGroup,
        reason: '可用于任意第三方站点（含 npm）创建仅绑定此 Mac Secure Enclave 的本机通行密钥（不会同步到 iCloud 钥匙串）。',
      };
    } else {
      base.authenticators.macosTouchID = {
        id: 'macosTouchID',
        label: '本机 Touch ID（此 Mac，不跨设备同步）',
        available: false,
        status: 'needs_signing_entitlement',
        missing: touchIdMissing,
        reason: `当前运行环境未启用本机 Touch ID WebAuthn，缺少：${touchIdMissing.join('、')}。`,
      };
    }

    // 3. Electron platformPasskeys (Associated Domains only — explicitly NOT third-party sites like npm)
    const assocReady = hasConfigureApi && signing.isSigned && signing.hasEmbeddedProvisioningProfile && hasAppId && associatedDomains.length > 0;
    base.authenticators.macosAssociatedDomainPasskeys = {
      id: 'macosAssociatedDomainPasskeys',
      label: 'Apple 关联域名通行密钥（仅限关联域名）',
      available: assocReady,
      status: assocReady ? 'available_associated_only' : 'unavailable',
      domains: associatedDomains,
      reason: assocReady
        ? `仅对已配置 AASA 的关联域名生效（${associatedDomains.join(', ')}），无法覆盖 npm 等第三方站点。`
        : '未配置 com.apple.developer.associated-domains 与内嵌描述文件；即使配置也仅覆盖自有 AASA 域名，无法覆盖 npm 等第三方站点。',
    };

    // 4. External security keys on macOS
    base.authenticators.externalSecurityKey = {
      id: 'externalSecurityKey',
      label: '外置安全密钥（USB / FIDO2）',
      available: true,
      status: 'available_with_pin_caveat',
      reason: '支持免 PIN 的 USB/HID FIDO2 安全密钥；当前 Electron 45 尚未支持 FIDO2 PIN 输入框（electron#24573），需 PIN 的安全密钥会被 Electron 取消。',
    };

    // 5. macOS Hybrid Phone QR (official Electron 45 has no native QR UI; isolated experiment is default OFF)
    const expHybridQrOn = env?.FLOPS_EXPERIMENTAL_WEBAUTHN_HYBRID_QR === '1';
    base.authenticators.hybridPhoneQr = {
      id: 'hybridPhoneQr',
      label: '附近 iPhone / 手机扫码通行密钥（FIDO Hybrid）',
      available: false,
      status: expHybridQrOn ? 'experimental_adapter_opt_in' : 'experimental_disabled_by_default',
      reason: expHybridQrOn
        ? '已显式开启实验适配层，需搭配已应用隔离补丁并编译的实验版 Electron 才可触发；运行官方 Electron 时自动静默停用，不影响其他认证器或后续升级。'
        : '官方 Electron 45 macOS 暂未提供原生 hybrid 手机扫码 UI；实验性隔离适配默认关闭，保持官方 Electron 正常升级路径不受影响。',
    };

    // Build safe app.configureWebAuthn options ONLY for genuinely entitled authenticators.
    const cfg = {};
    if (base.authenticators.macosTouchID.available) {
      cfg.touchID = {
        keychainAccessGroup: base.authenticators.macosTouchID.keychainAccessGroup,
        promptReason: 'verify your identity on $1',
      };
    }
    if (base.authenticators.macosAssociatedDomainPasskeys.available) {
      cfg.platformPasskeys = true;
    }
    if (Object.keys(cfg).length > 0) {
      base.configureWebAuthnOptions = cfg;
    }
  } else if (platform === 'win32') {
    const ver = parseWindowsBuild(windowsRelease || os.release());
    const sysRoot = env.SystemRoot || 'C:\\Windows';
    const dllPath = path.join(sysRoot, 'System32', 'webauthn.dll');
    const hasWebAuthnDll = existsSync(dllPath);
    const modernWin = ver.major > 10 || (ver.major === 10 && ver.build >= 18362);
    const available = hasWebAuthnDll && modernWin;
    base.windowsWebAuthn = {
      osRelease: windowsRelease || os.release(),
      build: ver.build,
      hasWebAuthnDll,
      nativeDialogActive: available,
    };
    base.authenticators.windowsHello = {
      id: 'windowsHello',
      label: 'Windows Hello / 系统原生 WebAuthn（含手机与安全密钥）',
      available,
      status: available ? 'available' : 'unavailable',
      reason: available
        ? '保留 Windows 原生 webauthn.dll 流程：站点触发 WebAuthn 时直接由 Windows 安全弹窗提供 Windows Hello、外置安全密钥（含 PIN）与手机扫码通行密钥。'
        : '当前 Windows 版本缺少 webauthn.dll（需 Windows 10 1903+ 或 Windows 11）。',
    };
    base.authenticators.externalSecurityKey = {
      id: 'externalSecurityKey',
      label: '外置安全密钥 / 手机通行密钥（Windows 原生）',
      available,
      status: available ? 'available' : 'unavailable',
      reason: available
        ? '由 Windows 原生 WebAuthn 弹窗统一支持 USB/NFC 安全密钥（含 PIN）及手机混合通行密钥。'
        : '需要 Windows 原生 webauthn.dll 支持。',
    };
    base.authenticators.hybridPhoneQr = {
      id: 'hybridPhoneQr',
      label: '附近手机扫码通行密钥（Windows 原生）',
      available,
      status: available ? 'available_via_os_dialog' : 'unavailable',
      reason: available
        ? '由 Windows 原生 webauthn.dll 弹窗直接提供手机二维码扫码支持。'
        : '需要 Windows 原生 webauthn.dll 支持。',
    };
  } else {
    base.authenticators.externalSecurityKey = {
      id: 'externalSecurityKey',
      label: '外置安全密钥（USB / FIDO2）',
      available: true,
      status: 'available_with_pin_caveat',
      reason: 'Linux 保留 Chromium 原生 USB/HID FIDO2 流程；不含系统平台生物识别通行密钥，且 Electron 45 不支持 FIDO2 PIN 输入框。',
    };
  }

  return base;
}

module.exports = {
  DEFAULT_BUNDLE_ID,
  DEFAULT_TEAM_ID,
  parsePlistXmlSimple,
  resolveMacAppBundlePath,
  readMacSigningSnapshot,
  appleEntitlementPrerequisites,
  inspectWebAuthnCapabilities,
};
