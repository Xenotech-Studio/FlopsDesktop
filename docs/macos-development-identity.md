# macOS development application identity

`yarn dev` builds a private `FlopsDesktop.app` under
`node_modules/.flops-dev-apps/run-*/`, then executes that exact bundle with the
repository as its app argument. Name, Bundle ID and icon come from `package.json`
release configuration. No installed application or original Electron distribution
is edited. Each run uses a new copy so an older running copy is never rewritten.
Old copies consume disk space; remove them manually only after their processes exit.

The Electron executable name and default-app bootstrap remain intact, so
`app.isPackaged` stays false, webpack serves the UI, and Python source remains the
runtime target. The main bundle is branded; upstream helper executable names remain
Electron helper names. macOS signing is ad-hoc, with the cookie encryption fuse
on and a strict deep signature verification before launch. This is not a release
build, Developer ID signature, notarization, or permission migration.

## Existing instances and data

On macOS, Ctrl+C in the `yarn dev` terminal closes Electron, including its tray,
and stops this run's webpack server. The detached Core keeps running. The next
`yarn dev` reuses a healthy `desktop-dev` Core without prompting when the listener,
lock file and `/health` agree on its identity. Restart Core to load Python changes.

For an existing Desktop, this project's webpack server or a conflicting Core
(including `desktop-packaged`), the launcher lists the processes and asks for
confirmation. Enter `y` to stop the listed processes and continue. This may
interrupt background tasks. The launcher sends SIGTERM first and may force
termination after a timeout. Enter `n` or press Return to cancel. The same rules
apply to `dev:force`. Unknown listeners and processes owned by another user
require manual resolution. The launcher checks again before starting Electron.

The normal product userData and Core storage behavior is retained. These are not
isolated dev profiles, and dev can change persistent production data when launched.
A startup process/port scan is not an atomic system-wide exclusion mechanism: a
concurrent external launch, renamed process, other user, or alternate Core endpoint
can escape it. Do not run release and development against the same data together.
The existing Electron single-instance lock is not a promise of safe coexistence.

Use the logged absolute executable path, PID and `--flops-development-instance`
marker to distinguish development. Both apps intentionally have the same name,
icon and Bundle ID: Dock, Finder, Launch Services and `open -b` cannot be relied on
to select the intended copy. The launcher never uses Bundle ID lookup to launch.

## Safe identity verification

Run `node --test scripts/test-dev-app.cjs scripts/test-fuse-dev.cjs`.
`node scripts/dev-app.cjs --prepare-only` prints the prepared executable without
starting the product. Execute that exact path with
`scripts/probe-dev-identity.cjs --flops-identity-probe --user-data-dir=/tmp/flops-probe-<unique-id>`.
The probe loads no product modules, starts no Core, requests no privacy permissions,
uses temporary Chromium data, checks NSRunningApplication's Bundle ID, localized
name and bundle path, asserts `app.isPackaged === false`, and exits itself.
Compare its Resources/flops.icns to assets/icon.icns and use
`codesign --verify --deep --strict` on that bundle.

This proves the real launched bundle identity, not end-to-end product startup,
permission equivalence, Keychain compatibility, or Screen Time accounting.
Same Bundle ID does not mean the same designated code requirement:
https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements
Ad-hoc builds may request permissions again; do not reset TCC or test Keychain
access using live user credentials as part of this probe. Permission grants,
Launch Services routing and Screen Time grouping/limits require an isolated macOS
user or test machine for further verification. Screen Time behavior is unverified;
no claim is made that it will merge or separate these apps correctly.
