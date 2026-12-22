/**
 * Integration test harness for pi-rex-subagents.
 *
 * Every test file works in its own scratch Rex session (`rex new`), never in
 * the window you run the tests from, and kills it afterwards. It provides:
 * - Rex detection
 * - isolated test projects with the test agent definitions
 * - real pi sessions started in their own Rex tab, with this working tree's
 *   extension loaded via `pi -ne -e <path>`
 * - polling for screen output and files
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { isRexAvailable, rexBinary } from "../../pi-extension/subagents/rex.ts";
import { buildLaunchScript } from "../../pi-extension/subagents/index.ts";

const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HARNESS_DIR, "../..");
const TEST_AGENTS_SRC = join(HARNESS_DIR, "agents");

/**
 * The extension source in the working tree. Tests force-load it with
 * `pi -ne -e <path>` so they exercise this branch, not an installed package.
 */
export const EXTENSION_SOURCE = join(PROJECT_ROOT, "pi-extension", "subagents", "index.ts");

/** Model used for integration tests. Override with PI_TEST_MODEL. */
export const TEST_MODEL = process.env.PI_TEST_MODEL ?? "anthropic/claude-haiku-5-5";

/** Per-test timeout in ms. Override with PI_TEST_TIMEOUT. */
export const PI_TIMEOUT = Number(process.env.PI_TEST_TIMEOUT ?? "180000");

export function rexAvailable(): boolean {
  return isRexAvailable();
}

export function rex(args: string[]): string {
  return execFileSync(rexBinary(), args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function rexJson<T = any>(args: string[]): T {
  return JSON.parse(rex(args));
}

export function api<T = any>(target: string, method: string, params: object): T {
  return rexJson(["api", "call", "-s", target, method, JSON.stringify(params)]);
}

// ── Scratch session ──

export interface TestEnv {
  /** Temp project root (has .pi/agents with the test agents). */
  dir: string;
  /** Scratch Rex session for this test file. */
  sessionId: string;
  /** The scratch session's first block (an idle shell). */
  homeBlock: string;
  tempFiles: string[];
}

export function createTestEnv(label = "pi-rex-subagents-test"): TestEnv {
  const dir = mkdtempSync(join(tmpdir(), "pi-integ-"));
  const agentsDir = join(dir, ".pi", "agents");
  mkdirSync(agentsDir, { recursive: true });
  if (existsSync(TEST_AGENTS_SRC)) {
    for (const file of readdirSync(TEST_AGENTS_SRC)) {
      if (file.endsWith(".md")) cpSync(join(TEST_AGENTS_SRC, file), join(agentsDir, file));
    }
  }
  const created = rexJson(["new", `${label}-${uniqueId()}`, "--json", "--", "/bin/sh", "-c", "exec sleep 86400"]);
  return {
    dir,
    sessionId: created.session_id,
    homeBlock: created.initial_windows[0].block_ids[0],
    tempFiles: [],
  };
}

export function cleanupTestEnv(env: TestEnv): void {
  try {
    rex(["kill", env.sessionId]);
  } catch {}
  for (const f of env.tempFiles) {
    try {
      rmSync(f, { force: true });
    } catch {}
  }
  try {
    rmSync(env.dir, { recursive: true, force: true });
  } catch {}
}

export function trackTempFile(env: TestEnv, path: string): void {
  env.tempFiles.push(path);
}

/** Open a new tab in the scratch session running `argv` (kept open after exit). */
export function openTab(env: TestEnv, label: string, argv: string[]): string {
  const r = api(env.sessionId, "session.new_window", {
    label,
    focus: true,
    layout: { block: { flavor: "com.superlogical.terminal.shell", label, options: { command: argv, exit: { on_completion: false } } } },
  });
  return r.block_ids[0];
}

/**
 * Start pi with this working tree's extension in a new tab of the scratch
 * session. Returns the pi block's ID. The tab stays open after pi exits.
 */
export function startPi(env: TestEnv, task: string, opts?: { model?: string; label?: string; sessionId?: string }): string {
  const script = buildLaunchScript({
    header: ["integration test parent pi"],
    env: {},
    path: process.env.PATH,
    cwd: env.dir,
    argv: [
      "pi",
      "-ne",
      "-e",
      EXTENSION_SOURCE,
      "--model",
      opts?.model ?? TEST_MODEL,
      ...(opts?.sessionId ? ["--session-id", opts.sessionId] : []),
      task,
    ],
    exitCodeFile: join(env.dir, `parent-${uniqueId()}.code`),
    pidFile: join(env.dir, `parent-${uniqueId()}.pid`),
  });
  const scriptPath = join(env.dir, `parent-${uniqueId()}.sh`);
  writeFileSync(scriptPath, script, { mode: 0o755 });
  return openTab(env, opts?.label ?? "parent", ["/bin/bash", scriptPath]);
}

// ── Inspection ──

/** Text of every assistant message in the pi session with this ID (searched under ~/.pi/agent/sessions). */
export function assistantText(sessionId: string): string {
  const root = join(process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "", ".pi", "agent"), "sessions");
  const out: string[] = [];
  if (!existsSync(root)) return "";
  for (const dir of readdirSync(root)) {
    const d = join(root, dir);
    let files: string[] = [];
    try {
      files = readdirSync(d).filter((f) => f.endsWith(`_${sessionId}.jsonl`));
    } catch {
      continue;
    }
    for (const f of files) {
      for (const line of readFileSync(join(d, f), "utf8").split("\n")) {
        try {
          const e = JSON.parse(line);
          if (e.type === "message" && e.message?.role === "assistant") {
            for (const c of e.message.content ?? []) if (c.type === "text") out.push(c.text);
          }
        } catch {}
      }
    }
  }
  return out.join("\n");
}

/** subagent_result messages delivered into the pi session with this ID. */
export function deliveredResults(sessionId: string): any[] {
  const root = join(process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "", ".pi", "agent"), "sessions");
  const out: any[] = [];
  if (!existsSync(root)) return out;
  for (const dir of readdirSync(root)) {
    let files: string[] = [];
    try {
      files = readdirSync(join(root, dir)).filter((f) => f.endsWith(`_${sessionId}.jsonl`));
    } catch {
      continue;
    }
    for (const f of files) {
      for (const line of readFileSync(join(root, dir, f), "utf8").split("\n")) {
        try {
          const e = JSON.parse(line);
          if (e.type === "custom_message" && e.customType === "subagent_result") out.push(e);
        } catch {}
      }
    }
  }
  return out;
}

export async function waitForAssistant(sessionId: string, pattern: RegExp, timeout = PI_TIMEOUT): Promise<string> {
  return waitFor(() => {
    const t = assistantText(sessionId);
    return pattern.test(t) ? t : null;
  }, timeout, `assistant text ${pattern}`);
}

export function readScreen(block: string): string {
  try {
    return rex(["capture", "-s", block, "-b", block, "--trim"]);
  } catch {
    return "";
  }
}

export function view(env: TestEnv): any {
  return api(env.sessionId, "session.view", {});
}

export function floatingLayers(env: TestEnv): any[] {
  return view(env).windows.flatMap((w: any) => w.layers.filter((l: any) => l.kind === "floating"));
}

export function leaves(node: any): string[] {
  if (!node) return [];
  if (node.block_id) return [node.block_id];
  if (node.split) return [...leaves(node.split.before), ...leaves(node.split.after)];
  return [];
}

export function blockExists(block: string): boolean {
  try {
    rex(["block", "inspect", "-s", block, block, "--json"]);
    return true;
  } catch {
    return false;
  }
}

// ── Polling ──

export async function waitFor<T>(fn: () => T | null | undefined | false, timeout = PI_TIMEOUT, what = "condition"): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const v = fn();
    if (v) return v;
    await sleep(1000);
  }
  throw new Error(`Timeout (${timeout}ms) waiting for ${what}`);
}

export async function waitForScreen(block: string, pattern: RegExp, timeout = PI_TIMEOUT): Promise<string> {
  try {
    return await waitFor(() => {
      const s = readScreen(block);
      return pattern.test(s) ? s : null;
    }, timeout, `pattern ${pattern}`);
  } catch (e: any) {
    throw new Error(`${e.message}\nLast screen:\n${readScreen(block).slice(-1500)}`);
  }
}

export async function waitForFile(path: string, timeout = PI_TIMEOUT, contentPattern?: RegExp): Promise<string> {
  return waitFor(() => {
    if (!existsSync(path)) return null;
    const content = readFileSync(path, "utf8");
    return !contentPattern || contentPattern.test(content) ? content : null;
  }, timeout, `file ${path}`);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function uniqueId(): string {
  return Math.random().toString(36).slice(2, 8) + Date.now().toString(36);
}
