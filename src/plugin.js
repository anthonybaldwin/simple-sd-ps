import streamDeck, { SingletonAction } from "@elgato/streamdeck";
import { spawn, execFile } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";

// Commands run under a PowerShell watchdog that kills them if this plugin
// process dies, so scripts never outlive Stream Deck.
const WATCHDOG = join(__dirname, "..", "watchdog.ps1");

const IDLE = 0;
const ACTIVE = 1;

/**
 * Lines printed to stdout drive the key while the script runs:
 *   "45m left"          -> text on the key (tile keeps its color)
 *   "#22c55e 45m left"  -> tile tinted #22c55e, text "45m left"
 *   "#22c55e #000 45m"  -> tile #22c55e, text color #000, text "45m"
 *   "#ef4444"           -> tile tinted, text and text color unchanged
 * Tile color, text color, and text are sticky until a later line changes
 * them. Text color defaults to white. The tile starts grey ("starting");
 * if the script hasn't sent a color after a few seconds it settles to the
 * key's Running color (default green). Script colors always win.
 *
 * The idle label and script output share one renderer, so text looks the
 * same in both states and sits at the key's "Text position" setting,
 * drawn over the play/stop icon when positioned in the middle.
 *
 * IMPORTANT (Stream Deck platform rule): a user-customized image or title
 * on a key makes the app IGNORE all plugin setImage/setTitle calls. Keys
 * using live output must have no custom image/title — use the "Key label"
 * setting for labeling instead.
 */
const COLOR = /^(#(?:[0-9a-f]{3}|[0-9a-f]{6}))\b\s*(.*)$/i;

const RUNNING = "#0fad3d"; // default Running color (key-active.png green)
const IDLE_BG = "#2d2d2d"; // default Idle color (key-idle.png gray)
const STARTING = "#3a3a3a"; // grey shown until first color or settle
const SETTLE_MS = 3000; // no script color after this -> Running color
const HEARTBEAT_MS = 30_000; // re-send current frame (heals deck-sleep staleness)
const TEXT_Y = { top: 34, middle: 82, bottom: 130 };
const XML_ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
function esc(s) {
  return s.replace(/[&<>]/g, (c) => XML_ESC[c]);
}

function darken(hex, f = 0.7) {
  let h = hex.slice(1);
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const n = parseInt(h, 16);
  const r = Math.round(((n >> 16) & 255) * f);
  const g = Math.round(((n >> 8) & 255) * f);
  const b = Math.round((n & 255) * f);
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, "0")}`;
}

// Icon geometry matches key-idle.png / key-active.png exactly (measured,
// then scaled from the 72px art to the 144px canvas). Icons are drawn a
// shade darker than the tile so they never clash with script colors or
// hide the text drawn over them.
function iconSvg(icon, bg) {
  const fill = darken(bg);
  if (icon === "play") return `<polygon points="48,42 48,102 104,72" fill="${fill}"/>`;
  if (icon === "stop") return `<rect x="46" y="46" width="56" height="56" rx="10" fill="${fill}"/>`;
  return "";
}

// One text renderer for idle labels and script output: same font, same
// wrapping, anchored at the key's "Text position". Wrap width scales with
// the chosen text size; up to 3 lines.
function textSvg(text, pos, color, size) {
  const maxChars = Math.max(4, Math.floor(128 / (size * 0.55)));
  const lines = [];
  let cur = "";
  for (const w of text.split(/\s+/)) {
    if (cur && (cur + " " + w).length > maxChars) {
      lines.push(cur);
      cur = w;
      if (lines.length === 3) break;
    } else {
      cur = cur ? `${cur} ${w}` : w;
    }
  }
  if (cur && lines.length < 3) lines.push(cur);
  const lh = size + 6;
  const anchor = TEXT_Y[pos] ?? TEXT_Y.bottom;
  const firstY =
    pos === "top"
      ? anchor
      : pos === "middle"
        ? anchor - ((lines.length - 1) * lh) / 2
        : anchor - (lines.length - 1) * lh;
  return lines
    .map(
      (l, i) =>
        `<text x="72" y="${firstY + i * lh}" text-anchor="middle" font-family="Segoe UI, sans-serif" font-size="${size}" font-weight="600" fill="${color}">${esc(l)}</text>`,
    )
    .join("");
}

function tile(bg, icon, text, pos, fg, size) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144"><rect width="144" height="144" rx="24" fill="${bg}"/>${iconSvg(icon, bg)}${text ? textSvg(text, pos, fg, size) : ""}</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

// Per-key appearance settings with defaults.
function style(cfg) {
  return {
    pos: cfg?.titlePos || "bottom",
    size: parseInt(cfg?.textSize, 10) || 22,
    runColor: cfg?.runColor || RUNNING,
    idleColor: cfg?.idleColor || IDLE_BG,
  };
}

class RunScript extends SingletonAction {
  manifestId = "com.anthonybaldwin.runscript.run";

  /** Per-key run state: { child, cfg, tint, fg, text }. Present = running. */
  runs = new Map();

  paintIdle(action, cfg) {
    const label = cfg?.label?.trim();
    const s = style(cfg);
    // Always render the idle tile so Idle color applies with or without a
    // label — the static PNG is only a fallback before first render.
    action.setImage(tile(s.idleColor, "play", label, s.pos, "#fff", s.size));
  }

  paintRunning(action, run) {
    if (run.cfg.hideOutput) {
      run.lastImg = null; // force a real redraw if output is re-enabled
      action.setImage(); // static active-state image
      return;
    }
    const s = style(run.cfg);
    const bg = run.tint ?? (run.settled ? s.runColor : STARTING);
    const img = tile(bg, "stop", run.text, s.pos, run.fg ?? "#fff", s.size);
    if (img === run.lastImg) return; // identical frame — skip the redraw
    run.lastImg = img;
    action.setImage(img);
  }

  onWillAppear(ev) {
    const run = this.runs.get(ev.action.id);
    if (run) {
      // Stream Deck may have discarded our frame (device wake, page or
      // profile switch) — never let the dedup skip this repaint.
      run.lastImg = null;
      this.paintRunning(ev.action, run);
    } else {
      this.paintIdle(ev.action, ev.payload.settings);
    }
    return ev.action.setState(run ? ACTIVE : IDLE);
  }

  onDidReceiveSettings(ev) {
    // Live-apply inspector changes, running or idle.
    const run = this.runs.get(ev.action.id);
    if (run) {
      run.cfg = ev.payload.settings;
      this.paintRunning(ev.action, run);
    } else {
      this.paintIdle(ev.action, ev.payload.settings);
    }
  }

  async onKeyDown(ev) {
    const cfg = ev.payload.settings;
    const command = cfg.command?.trim();
    if (!command) {
      await ev.action.showAlert();
      return;
    }

    const existing = this.runs.get(ev.action.id);
    if (existing) {
      if (existing.stopping) {
        // Presses while the old process is still dying toggle the queued
        // intent: start/stop/start ends running (exactly one), an extra
        // stop cancels the queued start.
        existing.restart = existing.restart ? null : cfg;
        return;
      }
      existing.stopping = true;
      // Kill the shell and everything it spawned.
      execFile("taskkill", ["/PID", String(existing.child.pid), "/T", "/F"]);
      return; // state resets in the child's exit handler
    }

    this.start(ev.action, cfg);
  }

  start(action, cfg) {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", WATCHDOG],
      {
        env: {
          ...process.env,
          RUNSCRIPT_CMD: cfg.command.trim(),
          RUNSCRIPT_PARENT: String(process.pid),
          RUNSCRIPT_SHOW: cfg.showWindow ? "1" : "",
        },
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const run = { child, cfg, tint: null, fg: null, text: "", settled: false };
    this.runs.set(action.id, run);
    // Paint before flipping state so the stock active image never flashes.
    // Grey "starting" tile now; settle to the Running color if the script
    // hasn't sent its own color shortly.
    this.paintRunning(action, run);
    action.setState(ACTIVE);
    run.timer = setTimeout(() => {
      run.settled = true;
      if (!run.tint) this.paintRunning(action, run);
    }, SETTLE_MS);
    // The deck drops frames sent while its display sleeps and wakes showing
    // a stale image. Re-sending the current frame (a cached string — no SVG
    // rebuild) heals that within seconds of wake.
    run.beat = setInterval(() => {
      if (run.lastImg) action.setImage(run.lastImg);
    }, HEARTBEAT_MS);

    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      line = line.trim();
      if (!line) return;
      let m = COLOR.exec(line);
      if (m) {
        run.tint = m[1].toLowerCase();
        line = m[2];
        if ((m = COLOR.exec(line))) {
          run.fg = m[1].toLowerCase();
          line = m[2];
        }
      }
      if (line) run.text = line;
      this.paintRunning(action, run);
    });

    const reset = (alert) => {
      clearTimeout(run.timer);
      clearInterval(run.beat);
      rl.close();
      this.runs.delete(action.id);
      if (run.restart) {
        // A start was queued while this run was dying: run again now.
        this.start(action, run.restart);
        return;
      }
      this.paintIdle(action, run.cfg);
      action.setState(IDLE);
      if (alert) action.showAlert();
    };
    child.on("error", () => reset(true));
    child.on("exit", () => reset(false));
  }
}

streamDeck.actions.registerAction(new RunScript());
streamDeck.connect();
