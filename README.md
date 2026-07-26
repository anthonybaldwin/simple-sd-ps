# Run Script — Stream Deck plugin

One generic key action for quickly wiring up utility buttons: paste any command
line into a key, press to run it, press again to kill it (whole process tree).

Built on the official [`@elgato/streamdeck`](https://github.com/elgatosf/streamdeck)
Node.js SDK, with [`sdpi-components`](https://sdpi-components.dev) (Elgato's
recommended property-inspector library, vendored locally) for the settings UI.

## Usage

1. In the Stream Deck app, drag **Run Script** onto a key.
2. Paste a command into the **Command** field, e.g.

   ```
   powershell -ExecutionPolicy Bypass -File C:\tools\awake.ps1 -Minutes 90
   ```

3. Press the key to run it — the key turns **green with a stop square** while
   the script is running. Press again to stop it. If the script exits on its
   own, the key resets to idle automatically.

Drop as many instances on as many keys as you like; each key has its own
command and its own running process.

Scripts are tied to Stream Deck's lifetime: each command runs under a small
PowerShell watchdog (`watchdog.ps1`) that kills the script's process tree
within a second of the plugin process dying — so quitting (or crashing)
Stream Deck never leaves orphaned scripts behind.

## Live feedback from scripts (optional)

While running, each line the script writes to stdout drives the key:

| Script prints        | Effect                                          |
| -------------------- | ----------------------------------------------- |
| `45m left`           | Key text becomes "45m left" (tile stays green)  |
| `#22c55e 45m left`   | Key tinted `#22c55e`, text "45m left"           |
| `#22c55e #000 45m`   | Key tinted `#22c55e`, black text "45m"          |
| `#ef4444`            | Key tinted red, text and text color unchanged   |

Tile color, text color, and text are each sticky until a later line changes
them. Text color defaults to white. On press the key shows a grey
"starting" tile; if the script hasn't printed a color within a few seconds
it settles to the key's Running color. Script colors always win.

> **Stream Deck platform rule:** if a key has a user-set custom image or
> custom title, the app ignores ALL plugin drawing on that key. Keys that
> should show live output must have no custom image/title — use the
> plugin's **Key label** setting for labeling instead.

Script text is drawn into the key image itself. Text lines that arrive
before any color are drawn on a neutral dark tile.

Per-key options in the property inspector:

- **Key label** — text drawn on the idle key next to the play triangle
  (use this instead of the native title, which would block plugin drawing).
  While the script runs, the script's output owns the key; the label
  returns when it stops.
- **Text position** — where text sits on the key (top / middle / bottom),
  both for the idle label and for script output. The play/stop icons always
  stay; text draws on top of them if positioned in the middle.
- **Text size** — small / medium / large, applied to both idle label and
  script output.
- **Running color** — the tile color while running when the script doesn't
  print its own (default green).
- **Idle color** — the idle tile color behind the play triangle and label
  (default dark gray).
- **Hide script output on the key** — ignore stdout for display entirely;
  the key just shows its normal running state.
- **Run in a visible terminal window** — the command runs in a real console
  window instead of hidden; output goes to the window, not the key.

Everything resets when the script stops. From PowerShell just use
`Write-Host` / `Write-Output`.

## Development

```
npm install
npm run build     # bundles src/plugin.js -> com.anthonybaldwin.runscript.sdPlugin/bin/plugin.cjs
```

`JobKill.cs` (job object, kill-on-close — the same C# embedded as a fallback
in `watchdog.ps1`) can be precompiled so key presses skip the ~0.5s inline
compile. Optional but recommended:

```
powershell -NoProfile -Command "Add-Type -Path JobKill.cs -OutputAssembly com.anthonybaldwin.runscript.sdPlugin\JobKill.dll"
```

(The watchdog falls back to compiling it inline if the DLL is missing.)

Install the plugin folder via a directory junction so rebuilds go live in
place (from the repo root, in an elevated or developer prompt):

```
mklink /J "%APPDATA%\Elgato\StreamDeck\Plugins\com.anthonybaldwin.runscript.sdPlugin" "%CD%\com.anthonybaldwin.runscript.sdPlugin"
```

After a rebuild, restart the Stream Deck app (or right-click tray icon →
quit, relaunch) to reload the plugin.
