# CoBrowser presentation diagnostics

This is a local, opt-in trace for diagnosing a mismatch between the selected
tab and the native `WebContentsView` that is actually presented. It is off by
default and does not enable remote debugging, take screenshots, or change tab
selection, navigation, visibility, or view ordering.

## Enable for one `yarn dev` reproduction

1. Fully quit FlopsDesktop.
2. From the `FlopsDesktop` checkout on macOS, start development with the
   one-command, process-local environment variable:

   ```sh
   FLOPS_COBROWSER_PRESENTATION_DIAGNOSTICS=1 yarn dev
   ```

   On Windows PowerShell, the equivalent is:

   ```powershell
   $env:FLOPS_COBROWSER_PRESENTATION_DIAGNOSTICS='1'; try { yarn dev } finally { Remove-Item Env:FLOPS_COBROWSER_PRESENTATION_DIAGNOSTICS -ErrorAction SilentlyContinue }
   ```

3. Reproduce the issue once, note the local clock time, quit the development
   app, and stop `yarn dev` with Ctrl+C.

The trace automatically stops after the first of 15 minutes, 4,000 events, or
1 MiB. A normal `yarn dev` leaves it disabled. The macOS command-prefix variable
exists only for that command; the PowerShell example removes it on exit.
Quitting also stops the logger, so no global or persistent setting is changed.

## Output and privacy boundary

On macOS the current run replaces:

```text
~/Library/Application Support/FlopsDesktop/diagnostics/cobrowser-presentation/latest.jsonl
```

The directory and file are created with owner-only POSIX modes (`0700` and
`0600`). On Windows they live below the current user's Electron `userData`
directory and inherit that user profile's access control. Nothing is uploaded.

Each JSON line is restricted in code to: timestamp and sequence; event type;
session-local short IDs; active/UI-active/shared IDs when available; follow
mode; native child order, bounds and visibility; popup disposition/origin; and
key/mouse state. IDs are remapped afresh on every launch. URL, title, document
content, account data, credentials, cookies, error text, and arbitrary caller
fields are discarded before buffering. The trace never reads page DOM or page
JavaScript.

## Extract only the problem interval

ISO timestamps sort lexically. Replace the two values below with a narrow UTC
interval around the reproduction:

```sh
log="$HOME/Library/Application Support/FlopsDesktop/diagnostics/cobrowser-presentation/latest.jsonl"
LC_ALL=C awk -v start='2026-11-28T20:34:00.000Z' -v end='2026-11-28T20:35:00.000Z' \
  '{ at=substr($0,8,24); if (at >= start && at <= end) print }' "$log" \
  > "$HOME/Desktop/cobrowser-problem-minute.jsonl"
```

Review that small extracted file before sharing it. Do not send the whole
application data directory.
