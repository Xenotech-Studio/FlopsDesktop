'use strict';
// MANUAL ONLY: launches Electron (no windows/network), never run by tests or dev hooks.
// Requires an empty, explicitly selected temporary profile. Never uses real userData.
const fs = require('node:fs');
const path = require('node:path');
const { app, session } = require('electron');
const profile = process.argv[2];
if (!profile || !path.isAbsolute(profile) || !fs.statSync(profile).isDirectory() || fs.readdirSync(profile).length) {
  console.error('Provide an existing EMPTY temporary directory as the only argument.');
  app.exit(1);
} else {
  app.setPath('userData', profile);
  app.setName('FlopsCookieEncryptionProbe');
  app.whenReady().then(async () => {
    const ses = session.fromPartition('persist:cookie-probe');
    await ses.cookies.set({ url: 'https://flops-cookie-probe.invalid/', name: 'encryption_probe', value: 'non-secret-fixture', secure: true, expirationDate: Math.floor(Date.now()/1000)+86400 });
    await ses.cookies.flushStore();
    console.log('Test Cookie flushed. Quit, then inspect SQLite counts only.');
    app.quit();
  }).catch(() => { console.error('Cookie probe failed; no Cookie values logged.'); app.exit(1); });
}
