# CLAUDE.md

Working notes for this repo. Usage, settings, and the stdout protocol are
documented in README.md — don't repeat them here.

## What a change requires

| You changed                  | To go live                                        |
| ---------------------------- | ------------------------------------------------- |
| `src/plugin.js`              | `npm run build`, then restart the Stream Deck app |
| `manifest.json` / `ui/*`     | restart the Stream Deck app                       |
| `watchdog.ps1`               | nothing — read fresh on every key press           |
| `JobKill.cs`                 | regenerate the DLL (command in README) AND update the inline copy embedded in `watchdog.ps1` — keep the two identical |

`bin/plugin.cjs` is a build artifact but is committed on purpose: the plugin
folder must be self-contained for Stream Deck to load it.

## Gotchas that will waste your time

- **Restarting Stream Deck kills every running key script** (by design — the
  watchdog ties script lifetime to the plugin process). Warn the user to
  re-press their keys after any restart.
- **Platform rule:** if a key has a user-set custom image or custom title,
  Stream Deck silently ignores ALL plugin `setImage`/`setTitle` calls. When
  "output doesn't show", check this first. Test keys must have neither.
- The plugin never calls `setTitle`; everything is drawn into the key image
  (SVG data URI). Idle and running states share one text renderer so they
  stay visually uniform — don't add a second render path.
- The deck drops frames while its display sleeps; `onWillAppear` forces a
  repaint and a 30s heartbeat re-sends the current frame. Don't add dedup
  that could skip either.

## Verifying process cleanup

Each press spawns watchdog (powershell) → cmd → the command. After stopping
a key or restarting Stream Deck, confirm nothing is orphaned:

```powershell
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'watchdog' }
```

Kill guarantees are triple-layered: taskkill /T on toggle-off, the watchdog's
parent-liveness poll, and a Job Object with KILL_ON_JOB_CLOSE for when the
watchdog itself is force-killed. If you touch process handling, re-verify all
three paths.
