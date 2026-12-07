/**
 * tmux surface layer — the only terminal multiplexer this extension supports.
 *
 * Everything the extension does to a pane goes through the small API in this
 * file: create/split a pane, type a command into it, read its screen, close
 * it, and poll for exit. Keeping the tmux calls isolated here means index.ts
 * stays testable without a multiplexer running.
 *
 * Panes are identified by tmux pane ids (e.g. `%12`). Splits always target
 * the parent pi's pane (`$TMUX_PANE`) so they follow the agent rather than
 * the user's focus.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const execFileAsync = promisify(execFile);

// ── Availability ──

const commandAvailability = new Map<string, boolean>();

function hasCommand(command: string): boolean {
  if (commandAvailability.has(command)) {
    return commandAvailability.get(command)!;
  }

  let available = false;
  try {
    execFileSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" });
    available = true;
  } catch {
    available = false;
  }

  commandAvailability.set(command, available);
  return available;
}

/**
 * True when running inside tmux with the tmux binary on PATH.
 * `TMUX` is set by tmux in every process it spawns (shell or pane).
 */
export function isTmuxAvailable(): boolean {
  return !!process.env.TMUX && hasCommand("tmux");
}

export function isMuxAvailable(): boolean {
  return isTmuxAvailable();
}

export function muxSetupHint(): string {
  return "Start pi inside tmux (`tmux new -A -s pi 'pi'`).";
}

function requireTmux(): void {
  if (!isTmuxAvailable()) {
    throw new Error(`tmux is required for subagents. ${muxSetupHint()}`);
  }
}

// ── Shell helpers ──

export function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// ── Pane layout ──

/**
 * tmux layout applied to the subagent window to keep panes evenly sized.
 * Switchable: "even-horizontal" (equal columns, matches Ctrl+b Alt+1),
 * "main-vertical" (big main pane + tiled column), "tiled" (grid).
 */
const SUBAGENT_TMUX_LAYOUT = "even-horizontal";

let rebalanceTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Re-balance subagent panes so repeated splits don't leave them lopsided.
 * tmux halves the target pane on every split and dumps freed space onto a
 * neighbor on close, so without this panes drift to wildly uneven widths.
 * Applies SUBAGENT_TMUX_LAYOUT to the parent pi window. Debounced so a burst
 * of parallel spawns or staggered exits collapses into a single layout call,
 * and non-fatal: a cosmetic resize must never break spawning or watching.
 */
function rebalanceSurfaces(hintPane?: string): void {
  // Prefer the parent pi pane (stable; survives a closing subagent pane).
  const target = process.env.TMUX_PANE ?? hintPane;
  if (!target) return;
  if (rebalanceTimer) clearTimeout(rebalanceTimer);
  rebalanceTimer = setTimeout(() => {
    rebalanceTimer = null;
    try {
      // -t <pane> resolves to that pane's window; does not change focus.
      execFileSync("tmux", ["select-layout", "-t", target, SUBAGENT_TMUX_LAYOUT], {
        encoding: "utf8",
      });
    } catch {
      // Pane/window may be gone; balancing is best-effort.
    }
  }, 120);
}

// ── Surface primitives ──

/**
 * Create a new pane for a subagent: a right split off the parent pi's pane,
 * so new panes follow the agent rather than the user's focus.
 * See https://github.com/HazAT/pi-interactive-subagents/issues/12
 *
 * Returns the new pane id (e.g. `%12`).
 */
export function createSurface(name: string): string {
  void name; // tmux panes are not named; the pi process inside shows its own title.
  return createSurfaceSplit(name, "right", process.env.TMUX_PANE);
}

/**
 * Create a new split in the given direction from an optional source pane.
 * Returns the new pane id (e.g. `%12`).
 */
export function createSurfaceSplit(
  name: string,
  direction: "left" | "right" | "up" | "down",
  fromSurface?: string,
): string {
  void name;
  requireTmux();

  const args = ["split-window", "-d"];
  if (direction === "left" || direction === "right") {
    args.push("-h");
  } else {
    args.push("-v");
  }
  if (direction === "left" || direction === "up") {
    args.push("-b");
  }
  if (fromSurface) {
    args.push("-t", fromSurface);
  }
  args.push("-P", "-F", "#{pane_id}");

  const pane = execFileSync("tmux", args, { encoding: "utf8" }).trim();
  if (!pane.startsWith("%")) {
    throw new Error(`Unexpected tmux split-window output: ${pane}`);
  }

  rebalanceSurfaces(pane);
  return pane;
}

/**
 * Send a command string to a pane and execute it.
 * Typed literally (`-l`) so special characters are not interpreted as keys,
 * then submitted with Enter.
 */
export function sendCommand(surface: string, command: string): void {
  requireTmux();
  execFileSync("tmux", ["send-keys", "-t", surface, "-l", command], { encoding: "utf8" });
  execFileSync("tmux", ["send-keys", "-t", surface, "Enter"], { encoding: "utf8" });
}

/**
 * Send a long command to a pane by writing it to a script file first.
 * This avoids terminal line-wrapping issues that break commands exceeding the
 * pane's column width when sent character-by-character via sendCommand.
 *
 * By default the script is written to a temp directory, but callers can pass a
 * stable path (for example under session artifacts) so the exact invocation is
 * preserved for debugging.
 *
 * Returns the script path.
 */
export function sendLongCommand(
  surface: string,
  command: string,
  options?: { scriptPath?: string; scriptPreamble?: string },
): string {
  const scriptPath =
    options?.scriptPath ??
    join(
      tmpdir(),
      "pi-subagent-scripts",
      `cmd-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.sh`,
    );
  mkdirSync(dirname(scriptPath), { recursive: true });

  const scriptParts = ["#!/bin/bash"];
  if (options?.scriptPreamble) {
    scriptParts.push(options.scriptPreamble.trimEnd());
  }
  scriptParts.push(command);

  writeFileSync(scriptPath, scriptParts.join("\n") + "\n", {
    mode: 0o755,
  });
  sendCommand(surface, `bash ${shellEscape(scriptPath)}`);
  return scriptPath;
}

/**
 * Read the screen contents of a pane (sync).
 */
export function readScreen(surface: string, lines = 50): string {
  requireTmux();
  return execFileSync(
    "tmux",
    ["capture-pane", "-p", "-t", surface, "-S", `-${Math.max(1, lines)}`],
    {
      encoding: "utf8",
    },
  );
}

/**
 * Read the screen contents of a pane (async).
 */
export async function readScreenAsync(
  surface: string,
  lines = 50,
  options: { joinWrapped?: boolean } = {},
): Promise<string> {
  requireTmux();
  const args = ["capture-pane", "-p", "-t", surface, "-S", `-${Math.max(1, lines)}`];
  // -J joins lines the terminal soft-wrapped, so a narrow pane doesn't split a marker in two.
  if (options.joinWrapped) args.push("-J");
  const { stdout } = await execFileAsync("tmux", args, { encoding: "utf8" });
  return stdout;
}

/**
 * Close a pane.
 */
export function closeSurface(surface: string): void {
  requireTmux();
  execFileSync("tmux", ["kill-pane", "-t", surface], { encoding: "utf8" });
  rebalanceSurfaces();
}

// ── Exit polling ──

export interface PollResult {
  /** How the subagent exited */
  reason: "done" | "sentinel" | "error" | "gone";
  /**
   * Shell exit code (from sentinel). 0 for file-based exits. 1 when the launch script died without
   * recording one ("gone"): the run did not end normally, so it is not reported as a success.
   */
  exitCode: number;
  /** Error message if reason is "error" (auto-retry exhausted, provider overload, etc.) */
  errorMessage?: string;
}

/**
 * Interpret an `.exit` sidecar payload (written by the error path in
 * subagent-done.ts). Centralized so both the fast and slow paths in
 * pollForExit decode the payload the same way. Clean completions write no
 * sidecar and are detected via the terminal sentinel instead.
 *
 * Note: ask_question does NOT write a `.exit` sidecar — it keeps the session
 * open and signals the parent via a separate `.ask` file (see deliverPendingQuestion).
 */
function interpretExitSidecar(data: any): PollResult {
  if (data?.type === "error") {
    const errorMessage =
      typeof data.errorMessage === "string" && data.errorMessage.trim() !== ""
        ? data.errorMessage
        : "Subagent exited with stopReason=error (no errorMessage in sidecar).";
    return { reason: "error", exitCode: 1, errorMessage };
  }
  return { reason: "done", exitCode: 0 };
}

/** The file a launch script writes the agent's exit code to, next to its session file. */
export function exitCodeFileFor(sessionFile: string): string {
  return `${sessionFile}.exitcode`;
}

/** The file a launch script writes its own process id to, next to its session file. */
export function launchPidFileFor(sessionFile: string): string {
  return `${sessionFile}.pid`;
}

/**
 * Wraps a launch command so the script records its process id before the agent starts and, when
 * the agent exits, writes its exit code to `exitCodeFileFor(sessionFile)` and prints the
 * `__SUBAGENT_DONE_<code>__` marker. The exit-code file is what pollForExit relies on. The marker
 * is a fallback: a narrow pane wraps it, and a shell prompt redrawn on resize can erase it. The
 * process id tells a live agent from a script that died without writing its exit code. Removes
 * any files a previous run of the same session left.
 */
export function withExitRecording(command: string, sessionFile: string): string {
  const exitFile = exitCodeFileFor(sessionFile);
  const pidFile = launchPidFileFor(sessionFile);
  mkdirSync(dirname(exitFile), { recursive: true });
  rmSync(exitFile, { force: true });
  rmSync(pidFile, { force: true });
  return (
    `printf '%s' "$$" > ${shellEscape(pidFile)} 2>/dev/null; ` +
    `${command}; __pi_subagent_rc=$?; ` +
    `printf '%s' "$__pi_subagent_rc" > ${shellEscape(exitFile)} 2>/dev/null; ` +
    `echo '__SUBAGENT_DONE_'$__pi_subagent_rc'__'`
  );
}

/** Reads and removes the exit-code file; null while the agent still runs. */
function takeExitCode(sessionFile: string): number | null {
  const file = exitCodeFileFor(sessionFile);
  if (!existsSync(file)) return null;
  const code = parseInt(readFileSync(file, "utf8").trim(), 10);
  rmSync(file, { force: true });
  return Number.isNaN(code) ? 0 : code;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM";
  }
}

/**
 * Whether the session's launch script (and so the agent it runs) is still running: true or false
 * when the script recorded its process id, null when it didn't (launched by an older version, or
 * not started yet).
 */
export function isLaunchAlive(
  sessionFile: string,
  alive: (pid: number) => boolean = isProcessAlive,
): boolean | null {
  const file = launchPidFileFor(sessionFile);
  if (!existsSync(file)) return null;
  const pid = parseInt(readFileSync(file, "utf8").trim(), 10);
  return Number.isNaN(pid) ? null : alive(pid);
}

/** Finds the done marker in captured screen text, even when the terminal wrapped it. */
function matchDoneMarker(screen: string): number | null {
  const match = screen.replace(/\s+/g, "").match(/__SUBAGENT_DONE_(\d+)__/);
  return match ? parseInt(match[1], 10) : null;
}

/**
 * Polls in a row the launch script must be gone, with no exit code written, to count as exited.
 * More than one, so a script that is writing its exit code as it ends isn't mistaken for a crash.
 */
const GONE_POLLS_TO_EXIT = 3;

export const __pollForExitTest__ = {
  interpretExitSidecar,
  matchDoneMarker,
  takeExitCode,
  GONE_POLLS_TO_EXIT,
};

/**
 * Poll until the subagent exits. In order: the `.exit` sidecar (the error path), the exit-code
 * file the launch script writes, the done marker on screen, and the launch script having died
 * without writing an exit code (killed by a signal).
 */
export async function pollForExit(
  surface: string,
  signal: AbortSignal,
  options: {
    interval: number;
    sessionFile?: string;
    sentinelFile?: string;
    onTick?: (elapsed: number) => void;
  },
): Promise<PollResult> {
  const start = Date.now();
  let gonePolls = 0;

  for (;;) {
    if (signal.aborted) {
      throw new Error("Aborted while waiting for subagent to finish");
    }

    // Fast path: check for .exit sidecar file (written by the error path)
    if (options.sessionFile) {
      try {
        const exitFile = `${options.sessionFile}.exit`;
        if (existsSync(exitFile)) {
          const data = JSON.parse(readFileSync(exitFile, "utf-8"));
          rmSync(exitFile, { force: true });
          return interpretExitSidecar(data);
        }
      } catch {}
    }

    // The exit code the launch script recorded (see withExitRecording)
    if (options.sessionFile) {
      try {
        const exitCode = takeExitCode(options.sessionFile);
        if (exitCode !== null) return { reason: "sentinel", exitCode };
      } catch {}
    }

    // The launch script died without writing an exit code
    if (options.sessionFile) {
      try {
        gonePolls = isLaunchAlive(options.sessionFile) === false ? gonePolls + 1 : 0;
        if (gonePolls >= GONE_POLLS_TO_EXIT) return { reason: "gone", exitCode: 1 };
      } catch {}
    }

    // Check Claude sentinel file (written by plugin Stop hook)
    if (options.sentinelFile) {
      try {
        if (existsSync(options.sentinelFile)) {
          return { reason: "sentinel", exitCode: 0 };
        }
      } catch {}
    }

    // Slow path: read terminal screen for sentinel (crash detection)
    try {
      const screen = await readScreenAsync(surface, 20, { joinWrapped: true });
      const exitCode = matchDoneMarker(screen);
      if (exitCode !== null) {
        return { reason: "sentinel", exitCode };
      }
    } catch {
      // Surface may have been destroyed — check if .exit file appeared in the meantime
      if (options.sessionFile) {
        try {
          const exitFile = `${options.sessionFile}.exit`;
          if (existsSync(exitFile)) {
            const data = JSON.parse(readFileSync(exitFile, "utf-8"));
            rmSync(exitFile, { force: true });
            return interpretExitSidecar(data);
          }
        } catch {}
      }
    }

    const elapsed = Math.floor((Date.now() - start) / 1000);
    options.onTick?.(elapsed);

    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(new Error("Aborted"));
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, options.interval);
      function onAbort() {
        clearTimeout(timer);
        reject(new Error("Aborted"));
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
