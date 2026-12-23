import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { keyHint } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Box, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  accessSync,
  constants as fsConstants,
  readdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  copyFileSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  applyViewAction,
  blockExists,
  closeSubagentBlock,
  createGroupState,
  findBlock,
  focusSubagentBlock,
  forgetSubagentBlock,
  getView,
  isRexAvailable,
  pasteAndSubmit,
  placedBlockIds,
  pruneOwnedBlocks,
  readScreen,
  rexSetupHint,
  RexEventStream,
  spawnSubagentBlock,
  waitForBlock,
  type GroupContext,
  type GroupState,
  type ViewAction,
} from "./rex.ts";
import {
  classifyReattach,
  launchProcessAlive,
  readExitCodeFile,
  readSessionState,
  writeSessionState,
  type PersistedFailed,
  type PersistedSubagent,
} from "./state.ts";
import { loadExtensionConfig } from "./config.ts";
import {
  answerSummary,
  askingMarkerPath,
  firstLine,
  formatAnswerForSubagent,
  formatAnswersForAgent,
  normalizeQuestions,
  openAskPicker,
  sanitizeText,
  type AskQuestion,
  type OpenPicker,
  type PickerResult,
  type QuestionAnswer,
} from "./ask-user.ts";
import { FOCUS_SHORTCUT, SubagentWidget } from "./widget.ts";

import {
  countSessionEntryLines,
  findLastAssistantMessage,
  getNewEntries,
  getSessionId,
  readNameRegistry,
  readSubagentLoadout,
  registerName,
  resolveNameInRegistry,
  seedSubagentSessionFile,
  summarizeSessionStats,
  writeSubagentLoadout,
  type SessionStats,
  type SubagentLoadout,
} from "./session.ts";
import {
  type StatusSnapshot,
  type SubagentStatusState,
  advanceStatusState,
  capStatusLines,
  classifyStatus,
  createStatusState,
  forceStatusAfterInterrupt,
  formatStatusAggregate,
  formatTransitionLine,
  observeStatus,
  loadStatusConfig,
} from "./status.ts";
import {
  getSubagentActivityFile,
  readSubagentActivityFile,
  type ActivityReadResult,
  type SubagentActivityState,
} from "./activity.ts";

/** Absolute path to `pi-extension/subagents`. https://github.com/nodejs/node/issues/37845 */
const SUBAGENTS_DIR = dirname(fileURLToPath(import.meta.url));

// Survive /reload: clear timers and abort poll loops from the previous module load.
// /reload re-imports this file, giving fresh module-level state, but closures from
// the old module keep running. See https://github.com/HazAT/pi-interactive-subagents/issues/5
const WIDGET_INTERVAL_KEY = Symbol.for("pi-subagents/widget-interval");
const STATUS_INTERVAL_KEY = Symbol.for("pi-subagents/status-interval");
const POLL_ABORT_KEY = Symbol.for("pi-subagents/poll-abort-controller");
const VIEW_WATCH_KEY = Symbol.for("pi-rex-subagents/view-watch");

{
  const prevInterval = (globalThis as any)[WIDGET_INTERVAL_KEY];
  if (prevInterval) {
    clearInterval(prevInterval);
    (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
  }
  const prevStatusInterval = (globalThis as any)[STATUS_INTERVAL_KEY];
  if (prevStatusInterval) {
    clearInterval(prevStatusInterval);
    (globalThis as any)[STATUS_INTERVAL_KEY] = null;
  }
  const prevViewWatch = (globalThis as any)[VIEW_WATCH_KEY] as { stop(): void } | undefined;
  prevViewWatch?.stop();
  (globalThis as any)[VIEW_WATCH_KEY] = null;
  // A reloaded module only stops watching: subagents keep running and the new
  // module reattaches to them in session_start.
  const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
  if (prevAbort) prevAbort.abort("detach");
  (globalThis as any)[POLL_ABORT_KEY] = new AbortController();
}

/** True for a top-level pi; false inside a subagent this extension launched. */
function isMainSession(): boolean {
  return !process.env.PI_SUBAGENT_SESSION;
}

const extConfig = loadExtensionConfig();

function getModuleAbortSignal(): AbortSignal {
  return ((globalThis as any)[POLL_ABORT_KEY] as AbortController).signal;
}

const SubagentParams = Type.Object({
  agent: Type.String({
    description:
      "Which agent to spawn (e.g. 'worker', 'scout', 'researcher'). This loads the agent's " +
      "fixed profile — its model, tool loadout, and system prompt. Must be one of the available agents.",
  }),
  task: Type.String({ description: "Task/prompt for the sub-agent" }),
  name: Type.Optional(
    Type.String({
      description:
        "Optional cosmetic label for the subagent's pane and widget row. Defaults to the agent name. " +
        "Has no effect on which agent runs — use `agent` for that.",
    }),
  ),
  model: Type.Optional(Type.String({ description: "Model override (overrides agent default)" })),
  cwd: Type.Optional(
    Type.String({
      description:
        "Working directory for the sub-agent. The agent starts in this folder and picks up its local .pi/ config, CLAUDE.md, skills, and extensions. Use for role-specific subfolders.",
    }),
  ),
});

type SubagentSessionMode = "standalone" | "lineage-only" | "fork";

interface AgentDefaults {
  model?: string;
  tools?: string;
  skills?: string;
  thinking?: string;
  /**
   * If set (non-empty), this agent is granted the full subagent spawning
   * toolset and may only spawn the listed agents. Presence of this field —
   * not the `tools` list — is what grants spawning. Enforced in the child via
   * the PI_SUBAGENT_ALLOWED env var.
   */
  subagentAgents?: string[];
  autoExit?: boolean;
  interactive?: boolean;
  systemPromptMode?: "append" | "replace";
  sessionMode?: SubagentSessionMode;
  cwd?: string;
  cli?: string;
  body?: string;
  disableModelInvocation?: boolean;
}

type AgentSource = "package" | "global" | "project";

interface AgentDefinition extends AgentDefaults {
  name: string;
  description?: string;
  disableModelInvocation: boolean;
}

interface ListedAgentDefinition extends AgentDefinition {
  source: AgentSource;
}

/**
 * The full subagent lifecycle/spawning toolset registered by this extension.
 * An agent is granted these (and this extension is loaded into its child
 * process) only when its frontmatter declares a non-empty `subagent_agents`.
 */
const SPAWNING_TOOLS = [
  "subagent",
  "subagent_message",
  "subagents_list",
] as const;

/** Built-in tools pi provides natively — no extension needs to be loaded. */
const BUILTIN_TOOLS = new Set(["read", "write", "edit", "bash", "grep", "find", "ls"]);

/** Resolve the global agent config directory, respecting PI_CODING_AGENT_DIR. */
function getAgentConfigDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

// ── Runtime tool-extension registration ─────────────────────────────────────
// `getToolExtensionPath` otherwise only knows a closed set of tool names. Other
// pi extensions that bundle a tool for subagents (e.g. a project-local
// extension exposing a bespoke tool) register its name → extension-file path
// here at load/session_start time so a child process can be launched with
// `--no-extensions` + an explicit `-e <path>` for it. Mirrors the legacy
// `subagents` extension's `registerToolExtension` hook.
const EXTRA_TOOL_EXTENSIONS = new Map<string, string>();

/** Register (or re-register) a custom tool's backing extension file. */
export function registerToolExtension(name: string, extensionPath: string): void {
  if (BUILTIN_TOOLS.has(name)) {
    throw new Error(`Cannot register custom tool "${name}": shadows a built-in pi tool`);
  }
  if ((SPAWNING_TOOLS as readonly string[]).includes(name)) {
    throw new Error(`Cannot register custom tool "${name}": shadows a spawning tool`);
  }
  const existing = EXTRA_TOOL_EXTENSIONS.get(name);
  if (existing === extensionPath) return; // idempotent / reload-safe
  if (existing !== undefined) {
    throw new Error(
      `Tool extension already registered for "${name}": ${existing} (refusing to overwrite with ${extensionPath})`,
    );
  }
  EXTRA_TOOL_EXTENSIONS.set(name, extensionPath);
}

// Expose registration on a process-global so project-local extensions loaded
// via jiti (separate module instances) can reach this shared map. Set at module
// load so it's available before any `session_start` listener runs.
(globalThis as any).__pi_interactive_subagents = {
  registerToolExtension,
};

/** Tools provided by subagent-done.ts, which every pi child loads. */
const SUBAGENT_DONE_TOOLS = new Set(["ask_question"]);

/** Tools registered by the `pi-web-access` package (npm:pi-web-access). */
const PI_WEB_ACCESS_TOOLS = new Set(["web_search", "fetch_content", "get_search_content", "source_check"]);

/** Directory of an installed `pi-web-access` package, if any. */
function findPiWebAccess(): string | undefined {
  const dir = join(getAgentConfigDir(), "npm", "node_modules", "pi-web-access");
  return existsSync(join(dir, "package.json")) ? dir : undefined;
}

/**
 * Map a custom (non-built-in) tool name to the pi extension (file or package
 * directory) that registers it. Used to build the child's `-e` whitelist after
 * `--no-extensions` disables global discovery. Returns undefined for built-in
 * tools and for names nothing provides.
 *
 * Order: config.json `toolExtensions`, the legacy one-file extensions under
 * ~/.pi/agent/extensions, the installed pi-web-access package, this package's
 * own tools, then runtime registrations (`registerToolExtension`).
 */
function getToolExtensionPath(tool: string): string | undefined {
  if (BUILTIN_TOOLS.has(tool)) return undefined;
  // The spawning tools are registered by THIS extension.
  if ((SPAWNING_TOOLS as readonly string[]).includes(tool)) {
    return fileURLToPath(import.meta.url);
  }
  if (SUBAGENT_DONE_TOOLS.has(tool)) return join(SUBAGENTS_DIR, "subagent-done.ts");

  const configured = extConfig.toolExtensions[tool];
  if (configured && (existsSync(configured) || /^(npm|git):/.test(configured))) return configured;

  const extBase = join(getAgentConfigDir(), "extensions");
  const legacy: Record<string, string> = {
    web_search: join(extBase, "web-search", "index.ts"),
    web_fetch: join(extBase, "web-fetch", "index.ts"),
    video_extract: join(extBase, "video-extract", "index.ts"),
    youtube_search: join(extBase, "youtube-search", "index.ts"),
    google_image_search: join(extBase, "google-image-search", "index.ts"),
  };
  if (legacy[tool] && existsSync(legacy[tool])) return legacy[tool];

  if (PI_WEB_ACCESS_TOOLS.has(tool)) {
    const webAccess = findPiWebAccess();
    if (webAccess) return webAccess;
  }

  if (tool === "safe_bash") return join(SUBAGENTS_DIR, "tools", "safe-bash.ts");
  return EXTRA_TOOL_EXTENSIONS.get(tool);
}

/**
 * Resolve the extensions backing a tool allowlist. `missing` lists tools that
 * no extension provides: a child started with `--no-extensions` would silently
 * run without them, so the spawn is refused instead.
 */
function resolveToolExtensions(toolAllowlist: string): { paths: string[]; missing: string[] } {
  const paths = new Set<string>();
  const missing: string[] = [];
  for (const tool of toolAllowlist.split(",").map((t) => t.trim()).filter(Boolean)) {
    if (BUILTIN_TOOLS.has(tool)) continue;
    const extPath = getToolExtensionPath(tool);
    if (!extPath) {
      missing.push(tool);
      continue;
    }
    if (extPath === join(SUBAGENTS_DIR, "subagent-done.ts")) continue; // always loaded
    paths.add(extPath);
  }
  return { paths: [...paths], missing };
}

function missingToolsMessage(name: string, missing: string[]): string {
  const webHint = missing.some((t) => t === "web_search" || t === "fetch_content" || t === "web_fetch")
    ? " For web tools, install pi-web-access (`pi install npm:pi-web-access`), which provides web_search and fetch_content."
    : "";
  return (
    `Cannot start subagent "${name}": no extension provides the tool(s) ${missing.join(", ")}. ` +
    `Subagents start with --no-extensions, so every listed tool needs an extension that is loaded explicitly.` +
    `${webHint} Otherwise map the tool in config.json "toolExtensions", or remove it from the agent's tools.`
  );
}

/**
 * When this process was spawned as a restricted subagent, the parent pins the
 * set of agents it may itself spawn via PI_SUBAGENT_ALLOWED. `null` means no
 * restriction (top-level session, or an unrestricted child).
 */
const SUBAGENT_ALLOWLIST: Set<string> | null = (() => {
  const raw = process.env.PI_SUBAGENT_ALLOWED;
  if (!raw) return null;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? new Set(list) : null;
})();

function getBundledAgentsDir(): string {
  return join(SUBAGENTS_DIR, "../../agents");
}

function getFrontmatterValue(frontmatter: string, key: string): string | undefined {
  const match = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  return match ? match[1].trim() : undefined;
}

function parseOptionalBoolean(value: string | undefined): boolean | undefined {
  return value != null ? value === "true" : undefined;
}

/** Parse a comma-separated frontmatter value into a trimmed list (or undefined). */
function parseCommaList(value: string | undefined): string[] | undefined {
  if (value == null) return undefined;
  const list = value.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function parseSessionMode(value: string | undefined): SubagentSessionMode | undefined {
  if (value === "standalone" || value === "lineage-only" || value === "fork") {
    return value;
  }
  return undefined;
}

function parseAgentDefinition(content: string, fallbackName: string): AgentDefinition | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;

  const frontmatter = match[1];
  const body = content.replace(/^---\n[\s\S]*?\n---\n*/, "").trim();
  const systemPromptMode = getFrontmatterValue(frontmatter, "system-prompt");

  return {
    name: getFrontmatterValue(frontmatter, "name") ?? fallbackName,
    description: getFrontmatterValue(frontmatter, "description"),
    model: getFrontmatterValue(frontmatter, "model"),
    tools: getFrontmatterValue(frontmatter, "tools"),
    systemPromptMode:
      systemPromptMode === "replace"
        ? "replace"
        : systemPromptMode === "append"
          ? "append"
          : undefined,
    skills: getFrontmatterValue(frontmatter, "skill") ?? getFrontmatterValue(frontmatter, "skills"),
    thinking: getFrontmatterValue(frontmatter, "thinking"),
    subagentAgents: parseCommaList(getFrontmatterValue(frontmatter, "subagent_agents")),
    autoExit: parseOptionalBoolean(getFrontmatterValue(frontmatter, "auto-exit")),
    interactive: parseOptionalBoolean(getFrontmatterValue(frontmatter, "interactive")),
    sessionMode: parseSessionMode(getFrontmatterValue(frontmatter, "session-mode")),
    cwd: getFrontmatterValue(frontmatter, "cwd"),
    cli: getFrontmatterValue(frontmatter, "cli"),
    body: body || undefined,
    disableModelInvocation:
      getFrontmatterValue(frontmatter, "disable-model-invocation")?.toLowerCase() === "true",
  };
}

function discoverAgentDefinitions(): ListedAgentDefinition[] {
  const agents = new Map<string, ListedAgentDefinition>();
  const dirs: Array<{ path: string; source: AgentSource }> = [
    { path: getBundledAgentsDir(), source: "package" },
    { path: join(getAgentConfigDir(), "agents"), source: "global" },
    { path: join(process.cwd(), ".pi", "agents"), source: "project" },
  ];

  for (const { path: dir, source } of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((entry) => entry.endsWith(".md"))) {
      const parsed = parseAgentDefinition(
        readFileSync(join(dir, file), "utf8"),
        file.replace(/\.md$/, ""),
      );
      if (!parsed) continue;
      agents.set(parsed.name, { ...parsed, source });
    }
  }

  // When this process is itself a restricted subagent, only expose the agents
  // it is permitted to spawn (PI_SUBAGENT_ALLOWED). Top-level sessions see all.
  const all = [...agents.values()];
  return SUBAGENT_ALLOWLIST ? all.filter((a) => SUBAGENT_ALLOWLIST.has(a.name)) : all;
}

function resolveSubagentPaths(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): { effectiveCwd: string | null; localAgentDir: string | null; effectiveAgentDir: string } {
  const rawCwd = params.cwd ?? agentDefs?.cwd ?? null;
  const cwdIsFromAgent = !params.cwd && agentDefs?.cwd != null;
  const cwdBase = cwdIsFromAgent ? getAgentConfigDir() : process.cwd();
  const effectiveCwd = rawCwd
    ? rawCwd.startsWith("/")
      ? rawCwd
      : join(cwdBase, rawCwd)
    : null;
  const localAgentDir = effectiveCwd ? join(effectiveCwd, ".pi", "agent") : null;
  const effectiveAgentDir =
    localAgentDir && existsSync(localAgentDir) ? localAgentDir : getAgentConfigDir();
  return { effectiveCwd, localAgentDir, effectiveAgentDir };
}

function getDefaultSessionDirFor(cwd: string, agentDir: string): string {
  const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const sessionDir = join(agentDir, "sessions", safePath);
  if (!existsSync(sessionDir)) {
    mkdirSync(sessionDir, { recursive: true });
  }
  return sessionDir;
}

function resolveEffectiveSessionMode(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): SubagentSessionMode {
  return agentDefs?.sessionMode ?? "standalone";
}

function resolveLaunchBehavior(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): {
  sessionMode: SubagentSessionMode;
  seededSessionMode: "lineage-only" | "fork" | null;
  inheritsConversationContext: boolean;
  taskDelivery: "direct" | "artifact";
} {
  const sessionMode = resolveEffectiveSessionMode(params, agentDefs);
  const inheritsConversationContext = sessionMode === "fork";
  return {
    sessionMode,
    seededSessionMode: sessionMode === "standalone" ? null : sessionMode,
    inheritsConversationContext,
    taskDelivery: inheritsConversationContext ? "direct" : "artifact",
  };
}

/**
 * Decide whether a subagent is interactive (user-driven, long-running).
 *
 * Resolution order:
 *   1. Explicit `interactive` frontmatter field on the agent.
 *   2. Default: the inverse of `auto-exit`. Agents that auto-exit are
 *      autonomous (scout, researcher) and the parent session should be
 *      woken on stall/recovery transitions. Agents that don't auto-exit are
 *      driven by the user in their own pane (worker) and stall pings are noise.
 */
function resolveEffectiveInteractive(
  _params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): boolean {
  if (agentDefs?.interactive != null) return agentDefs.interactive;
  return !(agentDefs?.autoExit ?? false);
}

function loadAgentDefaults(agentName: string): AgentDefaults | null {
  const configDir = getAgentConfigDir();
  const paths = [
    join(process.cwd(), ".pi", "agents", `${agentName}.md`),
    join(configDir, "agents", `${agentName}.md`),
    join(getBundledAgentsDir(), `${agentName}.md`),
  ];

  for (const p of paths) {
    if (!existsSync(p)) continue;
    const parsed = parseAgentDefinition(readFileSync(p, "utf8"), agentName);
    if (parsed) return parsed;
  }

  return null;
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}

/** Compact token count: 850, 3.2k, 45k. */
function formatTokens(n: number): string {
  return n < 1000 ? String(n) : n < 10000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
}

/**
 * Known context-window sizes by model id substring, used for the context-usage
 * gauge. Unknown models fall back to a window-less "Nk ctx" label.
 */
function contextWindowFor(model: string | null | undefined): number | undefined {
  if (!model) return undefined;
  // Prefer pi's model registry (exact context size for the installed catalog).
  try {
    const known = (latestCtx as any)?.modelRegistry?.getAll?.()?.find?.((m: any) => m?.id === model);
    if (known && typeof known.contextWindow === "number" && known.contextWindow > 0) return known.contextWindow;
  } catch {}
  const m = model.toLowerCase();
  if (m.includes("claude")) return 200_000;
  if (m.includes("gpt-4.1") || m.includes("gpt-4o")) return 128_000;
  if (m.includes("gemini")) return 1_000_000;
  return undefined;
}

/** Context-usage gauge: "18.0%/200k" when window known, else "37k ctx". */
function formatContextUsage(tokens: number, contextWindow: number | undefined): string {
  if (!contextWindow) return `${formatTokens(tokens)} ctx`;
  const pct = (tokens / contextWindow) * 100;
  const maxStr =
    contextWindow >= 1_000_000
      ? `${(contextWindow / 1_000_000).toFixed(1)}M`
      : `${Math.round(contextWindow / 1000)}k`;
  return `${pct.toFixed(1)}%/${maxStr}`;
}

/**
 * Build the dim usage line for a completed subagent, mirroring the format of
 * the in-process subagents extension: "↑in ↓out R… W… $cost · ctx".
 * `theme.fg` is applied by the caller; this returns plain segments joined.
 */
function formatUsageSegments(stats: SessionStats): string[] {
  const segs: string[] = [];
  if (stats.inputTokens) segs.push(`↑${formatTokens(stats.inputTokens)}`);
  if (stats.outputTokens) segs.push(`↓${formatTokens(stats.outputTokens)}`);
  if (stats.cacheReadTokens) segs.push(`R${formatTokens(stats.cacheReadTokens)}`);
  if (stats.cacheWriteTokens) segs.push(`W${formatTokens(stats.cacheWriteTokens)}`);
  if (stats.cost) segs.push(`$${stats.cost.toFixed(3)}`);
  return segs;
}

/** ANSI colors for widget status icons (raw, since the widget bypasses theme). */
const ICON_GREEN = "\x1b[38;2;126;186;103m";
const ICON_YELLOW = "\x1b[38;2;214;181;94m";
const ICON_RED = "\x1b[38;2;224;108;117m";
const ICON_DIM = "\x1b[38;2;128;128;128m";

/** Map a live status kind to a colored single-char icon for the widget. */
function widgetIcon(kind: StatusSnapshot["kind"]): string {
  switch (kind) {
    case "active":
    case "running":
      return `${ICON_YELLOW}⟳${RST}`;
    case "stalled":
      return `${ICON_RED}⟳${RST}`;
    case "waiting":
    case "starting":
    default:
      return `${ICON_DIM}○${RST}`;
  }
}

function rexUnavailableResult() {
  return {
    content: [{ type: "text" as const, text: rexSetupHint() }],
    details: { error: "rex not available" },
  };
}

// ── Launch scripts ──

export function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/** Absolute path of an executable on this process's PATH, or the bare name. */
function resolveExecutable(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {}
  }
  return name;
}

/**
 * The script a subagent block runs. It is self-contained (Rex starts it from
 * the login shell, not from this pi process): it carries the subagent's env
 * vars, PATH, cwd and the full command, records its PID, and writes the exit
 * code to a sidecar so a result survives even if nobody was watching.
 *
 * OSC7577_TOKEN is unset so Rex can't bring the subagent back on its own after
 * a restart, outside this extension's control (and possibly without its tool
 * restrictions). Resuming goes only through subagent_message.
 */
export function buildLaunchScript(p: {
  header: string[];
  env: Record<string, string>;
  path?: string;
  cwd?: string | null;
  argv: string[];
  exitCodeFile: string;
  pidFile: string;
}): string {
  const q = shellEscape;
  const lines = ["#!/bin/bash", ...p.header.map((h) => `# ${h.replace(/[\r\n]+/g, " ")}`)];
  lines.push("unset OSC7577_TOKEN");
  lines.push(`rm -f ${q(p.exitCodeFile)}`);
  lines.push(`echo $$ > ${q(p.pidFile)}`);
  if (p.path) lines.push(`export PATH=${q(p.path)}`);
  for (const [k, v] of Object.entries(p.env)) lines.push(`export ${k}=${q(v)}`);
  if (p.cwd) {
    lines.push(
      `cd ${q(p.cwd)} || { echo "subagent: cannot cd to "${q(p.cwd)} >&2; echo 1 > ${q(p.exitCodeFile)}; exit 1; }`,
    );
  }
  lines.push(p.argv.map(q).join(" "));
  lines.push("code=$?");
  lines.push(`printf '%s\\n' "$code" > ${q(`${p.exitCodeFile}.tmp`)} && mv -f ${q(`${p.exitCodeFile}.tmp`)} ${q(p.exitCodeFile)}`);
  lines.push('exit "$code"');
  return lines.join("\n") + "\n";
}

function safeFileName(name: string, fallback: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || fallback
  );
}

// ── Rex group context ──

/** State dir shared with nested subagents (ownership registry, locks). */
function getStateDir(): string {
  return process.env.PI_REX_SUBAGENTS_STATE_DIR ?? join(getAgentConfigDir(), "rex-subagents");
}

let groupContext: GroupContext | null = null;
let groupSessionId: string | null = null;

function getGroupContext(sessionId: string): GroupContext {
  if (groupContext && groupSessionId === sessionId) return groupContext;
  const main = isMainSession();
  groupContext = {
    groupKey: main ? sessionId : (process.env.PI_REX_SUBAGENTS_GROUP ?? sessionId),
    stateDir: getStateDir(),
    isMain: main,
    group: groupContext && groupSessionId === sessionId ? groupContext.group : createGroupState(),
    direction: extConfig.layout.direction,
    bounds: extConfig.layout.bounds,
    enlargedBounds: extConfig.layout.enlargedBounds,
    startMinimized: extConfig.layout.startMinimized,
    parentBlockId: process.env.REX_BLOCK ?? "",
  };
  groupSessionId = sessionId;
  return groupContext;
}

/**
 * Build the internal artifact directory path for the current session.
 * Used by the subagents extension to stash task files, system prompts, and
 * launch scripts for sub-agents. Path convention:
 *   <sessionDir>/artifacts/<session-id>/
 */
function getArtifactDir(sessionDir: string, sessionId: string): string {
  return join(sessionDir, "artifacts", sessionId);
}

const statusConfig = loadStatusConfig();

function formatWidgetRightLabel(snapshot: StatusSnapshot): string {
  if (snapshot.kind === "starting") return " starting… ";
  if (snapshot.kind === "running") return ` running ${snapshot.elapsedText} `;
  if (snapshot.kind === "active") {
    const label = snapshot.activityLabel ?? snapshot.activeScope;
    const duration = snapshot.activeDurationText ? ` ${snapshot.activeDurationText}` : "";
    return label ? ` active · ${label}${duration} ` : " active ";
  }
  if (snapshot.kind === "waiting") {
    const duration = snapshot.waitingDurationText ? ` ${snapshot.waitingDurationText}` : "";
    const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
    return ` waiting${duration}${detail} `;
  }

  const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
  const duration = snapshot.snapshotProblemText ? ` ${snapshot.snapshotProblemText}` : "";
  return ` stalled${detail}${duration} `;
}

function resolveResultPresentation(
  result: Pick<
    SubagentResult,
    "exitCode" | "elapsed" | "summary" | "sessionFile" | "sessionId" | "errorMessage"
  > & { status?: SubagentResult["status"] },
  name: string,
): string {
  // Name is the persistent handle: the same name steers a running subagent or
  // resumes a finished one, so follow-ups always reference it.
  const sessionRef = `\n\nFollow up with subagent_message({ name: "${name}", message: "…" })`;

  if (result.status === "cancelled") {
    return (
      `Sub-agent "${name}" was cancelled after ${formatElapsed(result.elapsed)}: its pane was closed before it finished.\n\n` +
      `${result.summary}${sessionRef}`
    );
  }
  if (result.status === "lost") {
    return (
      `Sub-agent "${name}" was lost: its pane no longer exists and no exit was recorded ` +
      `(for example after a Rex restart). Its session is kept and can be resumed by name.\n\n` +
      `${result.summary}${sessionRef}`
    );
  }

  if (result.errorMessage) {
    // Auto-retry exhausted or other agent-loop error. The subagent did not
    // produce a usable result — surface the underlying provider/network
    // failure so the orchestrator can decide whether to retry, resume, or
    // change approach instead of silently treating the run as completed.
    return (
      `Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)} ` +
      `(provider/agent error — auto-retry exhausted).\n\n` +
      `Error: ${result.errorMessage}\n\n` +
      `The subagent did not produce a result. You can retry by spawning a new ` +
      `subagent or resume the session with subagent_message.${sessionRef}`
    );
  }

  return result.exitCode !== 0
    ? `Sub-agent "${name}" failed (exit code ${result.exitCode}).\n\n${result.summary}${sessionRef}`
    : `Sub-agent "${name}" completed (${formatElapsed(result.elapsed)}).\n\n${result.summary}${sessionRef}`;
}

/**
 * Result from running a single subagent.
 */
interface SubagentResult {
  name: string;
  task: string;
  summary: string;
  sessionFile?: string;
  /** Canonical session header id, used for follow-ups via subagent_message. */
  sessionId?: string;
  claudeSessionId?: string;
  exitCode: number;
  elapsed: number;
  error?: string;
  /** Provider/agent error message when auto-retry exhausted (overload, rate limit, etc.). */
  errorMessage?: string;
  /** Aggregate usage/model/tool stats parsed from the completed session file. */
  stats?: SessionStats;
  /** How the run ended. */
  status?: "completed" | "failed" | "cancelled" | "lost";
}

/**
 * State for a launched (but not yet completed) subagent.
 */
interface RunningSubagent {
  id: string;
  name: string;
  task: string;
  agent?: string;
  /** Full Rex block ID of the subagent's pane. */
  blockId: string;
  /** Floating layer (or tiled layer) the block was created in. Informational. */
  layerId?: string | null;
  startTime: number;
  sessionFile: string;
  launchScriptFile?: string;
  /** Sidecar the launch script writes the exit code to. */
  exitCodeFile?: string;
  /** Sidecar holding the launch script's PID. */
  pidFile?: string;
  /** Resumed runs: session entries that existed before the resume. */
  entryCountBefore?: number;
  resumedSessionId?: string;
  /** Called by the view watcher when the pane disappears from every window. */
  onClosedByHand?: () => void;
  missingSince?: number;
  activityFile?: string;
  activity?: SubagentActivityState;
  activityRead?: {
    ok: boolean;
    reason?: "missing" | "invalid" | "wrong-id";
    error?: string;
  };
  abortController?: AbortController;
  cli?: string;
  sentinelFile?: string;
  statusState: SubagentStatusState;
  /**
   * When true, status transitions (stalled/recovered) do not wake the parent
   * session via a steer message. The widget still updates locally. Used for
   * long-running agents where the user drives the conversation in the
   * subagent's pane (e.g. planner).
   */
  interactive: boolean;
  /** When this module last delivered an ask_question from it (not persisted). */
  askedAt?: number;
}

/** All currently running subagents, keyed by id. */
const runningSubagents = new Map<string, RunningSubagent>();

/**
 * Subagents that finished with a failure. Their panes stay open so the user can
 * read them; /subagents-clear closes them. They count as finished: they never
 * block their parent from exiting.
 */
interface FailedSubagent {
  name: string;
  agent?: string;
  blockId: string;
  reason: string;
  finishedAt: number;
}
const failedSubagents = new Map<string, FailedSubagent>();

// When this extension is loaded inside a subagent that itself spawns children
// (e.g. a worker delegating to scout/researcher), `subagent-done.ts` runs in the
// same process and needs to know whether this session still has children in
// flight — so it can suppress auto-exit and keep the session open until they all
// report back. Expose a live count through a process-global symbol that both
// modules share. (subagent-done.ts reads it; if absent it assumes zero.)
const RUNNING_CHILDREN_COUNT_KEY = Symbol.for("pi-subagents/running-children-count");
(globalThis as any)[RUNNING_CHILDREN_COUNT_KEY] = () => runningSubagents.size;

// ── Widget management ──

/** Latest ExtensionContext from session_start, used for widget updates. */
let latestCtx: ExtensionContext | null = null;
/** Latest ExtensionAPI, used to deliver ask_question notifications from the watcher. */
let latestPi: ExtensionAPI | null = null;

/** Interval timer for widget re-renders. */
let widgetInterval: ReturnType<typeof setInterval> | null = null;

/** The mounted box. Kept across refreshes so it can hold keyboard focus. */
let widget: SubagentWidget | null = null;
let widgetTui: { requestRender(): void } | null = null;

/** Interval timer for status transition checks. */
let statusInterval: ReturnType<typeof setInterval> | null = null;

function formatElapsedMMSS(startTime: number): string {
  const seconds = Math.floor((Date.now() - startTime) / 1000);
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const ACCENT = "\x1b[38;2;77;163;255m";
const RST = "\x1b[0m";

/**
 * Build a bordered content line: │left          right│
 * Left content is truncated if needed, right is preserved, padded to fill width.
 */
function borderLine(left: string, right: string, width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}│${RST}`;

  // width = total visible chars for the whole line including │ and │
  const contentWidth = Math.max(0, width - 2); // space inside the two │ chars
  const rightVis = visibleWidth(right);

  // If the status chunk alone is too wide, prefer preserving it in compact form
  // rather than overflowing the terminal.
  if (rightVis >= contentWidth) {
    const truncRight = truncateToWidth(right, contentWidth);
    const rightPad = Math.max(0, contentWidth - visibleWidth(truncRight));
    return `${ACCENT}│${RST}${truncRight}${" ".repeat(rightPad)}${ACCENT}│${RST}`;
  }

  const maxLeft = Math.max(0, contentWidth - rightVis);
  const truncLeft = truncateToWidth(left, maxLeft);
  const leftVis = visibleWidth(truncLeft);
  const pad = Math.max(0, contentWidth - leftVis - rightVis);
  return `${ACCENT}│${RST}${truncLeft}${" ".repeat(pad)}${right}${ACCENT}│${RST}`;
}

/**
 * Build the bordered top line: ╭─ Title ──── info ─╮
 * All chars are accounted for within `width`.
 */
function borderTop(title: string, info: string, width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}╭${RST}`;

  // ╭─ Title ───...─── info ─╮
  // overhead: ╭─ (2) + space around title (2) + space around info (2) + ─╮ (2) = but we simplify
  const inner = Math.max(0, width - 2); // inside ╭ and ╮
  const titlePart = `─ ${title} `;
  const infoPart = ` ${info} ─`;
  const fillLen = Math.max(0, inner - titlePart.length - infoPart.length);
  const fill = "─".repeat(fillLen);
  const content = `${titlePart}${fill}${infoPart}`.slice(0, inner).padEnd(inner, "─");
  return `${ACCENT}╭${content}╮${RST}`;
}

/**
 * Build the bordered bottom line: ╰──────────────────╯
 */
function borderBottom(width: number, hint = ""): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}╰${RST}`;

  const inner = Math.max(0, width - 2);
  const hintPart = hint ? ` ${hint} ─` : "";
  if (hintPart && visibleWidth(hintPart) < inner) {
    return `${ACCENT}╰${"─".repeat(inner - visibleWidth(hintPart))}${hintPart}╯${RST}`;
  }
  return `${ACCENT}╰${"─".repeat(inner)}╯${RST}`;
}

/**
 * Highlight a row built by borderLine, leaving its two border characters alone.
 * Reverse video plus an arrow, not the theme's `selectedBg`: that rendered with
 * no visible background when tested in a live pi session.
 */
function highlightRow(line: string): string {
  const edge = `${ACCENT}│${RST}`;
  if (!line.startsWith(edge) || line.length < edge.length * 2) return line;
  const inner = line.slice(edge.length, -edge.length).replace(/^ /, "→");
  // Every reset inside the row would also end the reverse video: turn it back on.
  return `${edge}\x1b[7m${inner.replace(/\x1b\[0?m/g, `${RST}\x1b[7m`)}${RST}${edge}`;
}

function renderSubagentWidgetLines(
  agents: RunningSubagent[],
  width: number,
  failed: FailedSubagent[] = [],
  view: { selected?: number | null; hint?: string } = {},
): string[] {
  const count = agents.length;
  const title = "Subagents";
  const info = failed.length > 0 ? `${count} running · ${failed.length} failed` : `${count} running`;

  const lines: string[] = [borderTop(title, info, width)];

  for (const agent of agents) {
    const elapsed = formatElapsedMMSS(agent.startTime);
    const agentTag = agent.agent ? ` (${agent.agent})` : "";
    const snapshot = classifyStatus(agent.statusState, Date.now());
    const icon = widgetIcon(snapshot.kind);
    const left = ` ${icon} ${elapsed}  ${agent.name}${agentTag} `;
    const right = statusConfig.enabled
      ? formatWidgetRightLabel(snapshot)
      : agent.cli === "claude"
        ? " running… "
        : " starting… ";

    lines.push(borderLine(left, right, width));
  }

  for (const f of failed) {
    const agentTag = f.agent ? ` (${f.agent})` : "";
    const left = ` ${ICON_RED}✗${RST} failed ${f.name}${agentTag} `;
    lines.push(borderLine(left, " /subagents-clear ", width));
  }

  if (view.selected != null && lines[view.selected + 1]) {
    lines[view.selected + 1] = highlightRow(lines[view.selected + 1]);
  }

  lines.push(borderBottom(width, view.hint));
  return lines;
}

function updateWidget() {
  if (!latestCtx?.hasUI) return;

  if (runningSubagents.size === 0 && failedSubagents.size === 0) {
    latestCtx.ui.setWidget("subagent-status", undefined);
    if (widgetInterval) {
      clearInterval(widgetInterval);
      widgetInterval = null;
      (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
    }
    return;
  }

  if (widget) {
    widgetTui?.requestRender();
    return;
  }

  latestCtx.ui.setWidget(
    "subagent-status",
    (tui) => {
      const mounted: SubagentWidget = new SubagentWidget(tui, {
        names: () => [...runningSubagents.values(), ...failedSubagents.values()].map((a) => a.name),
        render: (width, selected) =>
          renderSubagentWidgetLines([...runningSubagents.values()], width, [...failedSubagents.values()], {
            selected,
            hint: selected === null ? `${FOCUS_SHORTCUT} to select` : "↑↓ select · enter open · esc back",
          }),
        onOpen: (name) => {
          if (latestCtx) void focusSubagentByName(name, latestCtx);
        },
        onDispose: () => {
          // Also runs when pi clears widgets itself (reload, session switch).
          if (widget === mounted) {
            widget = null;
            widgetTui = null;
          }
        },
      });
      widget = mounted;
      widgetTui = tui;
      return mounted;
    },
    { placement: "aboveEditor" },
  );
}

function commandGroupContext(ctx: ExtensionContext): GroupContext | null {
  if (!isRexAvailable()) {
    ctx.ui.notify(rexSetupHint(), "error");
    return null;
  }
  return getGroupContext(ctx.sessionManager.getSessionId());
}

function subagentPaneId(name: string): string | undefined {
  return [...runningSubagents.values()].find((r) => r.name === name)?.blockId ?? failedSubagents.get(name)?.blockId;
}

async function focusSubagentByName(name: string, ctx: ExtensionContext): Promise<void> {
  const gctx = commandGroupContext(ctx);
  if (!gctx) return;
  const blockId = subagentPaneId(name);
  if (!blockId) {
    const names = [...runningSubagents.values()].map((r) => r.name);
    ctx.ui.notify(
      `No subagent pane named "${name}".${names.length ? ` Running: ${names.join(", ")}.` : ""}`,
      "warning",
    );
    return;
  }
  try {
    await focusSubagentBlock(gctx, blockId);
  } catch (err: any) {
    ctx.ui.notify(`Could not focus "${name}": ${err?.message ?? String(err)}`, "error");
  }
}

/**
 * Build the positional prompt args for a Pi CLI subagent launch.
 *
 * In artifact-backed launches (lineage-only, standalone), Pi's buildInitialMessage()
 * concatenates @file content with messages[0] into one initial prompt. That breaks
 * /skill: expansion because the message no longer starts with "/skill:". Only
 * messages[1..] are sent as separate follow-up prompts where /skill: is recognized.
 *
 * When there are skill prompts AND artifact-backed delivery, we prepend an empty
 * first positional message so that /skill: args land in messages[1..] and arrive
 * as standalone prompts in the child session.
 */
const SUBAGENT_CONTROL_TOOLS = ["ask_question"] as const;

/**
 * Build the child --tools allowlist.
 *
 * Pi 0.70+ applies --tools to built-in, extension, and custom tools. If a
 * subagent definition restricts tools to e.g. "read,bash,write", the child
 * control tools from subagent-done.ts would otherwise be hidden, leaving a
 * manually resumed or user-touched subagent unable to call ask_question.
 */
function buildSubagentToolAllowlist(
  effectiveTools?: string,
  opts?: { grantSpawning?: boolean },
): string | null {
  const requested = (effectiveTools ?? "")
    .split(",")
    .map((tool) => tool.trim())
    .filter(Boolean);

  const grantSpawning = opts?.grantSpawning ?? false;

  // No explicit tool restriction and no spawning grant → don't pass --tools at
  // all (the child keeps its default toolset).
  if (requested.length === 0 && !grantSpawning) return null;

  const allow = new Set(requested);
  if (grantSpawning) {
    for (const tool of SPAWNING_TOOLS) allow.add(tool);
  }
  for (const tool of SUBAGENT_CONTROL_TOOLS) {
    allow.add(tool);
  }

  return [...allow].join(",");
}

/**
 * Apply a loadout snapshot's sandbox to a pi command's `parts` array: model,
 * identity (system prompt), and the default-deny tool/extension restriction
 * (`--no-extensions` + `--tools` + one `-e` per tool-backing extension).
 *
 * This is the single source of truth for reconstructing a subagent's sandbox,
 * used both by the initial `launchSubagent` and by the `subagent_message`
 * resume path so the two can never drift. Env vars (PI_SUBAGENT_AGENT /
 * PI_SUBAGENT_ALLOWED / PI_CODING_AGENT_DIR) and cwd are the caller's
 * responsibility since they differ slightly between launch and resume.
 *
 * `parts` holds raw argv entries; they are quoted when the launch script is
 * written. Throws when a whitelisted tool has no backing extension.
 */
function applySandboxToParts(
  parts: string[],
  loadout: SubagentLoadout,
  opts: { artifactDir: string; name: string },
): void {
  // Validate first so a refused spawn leaves no files behind.
  const resolved = loadout.toolAllowlist ? resolveToolExtensions(loadout.toolAllowlist) : null;
  if (resolved && resolved.missing.length > 0) {
    throw new Error(missingToolsMessage(opts.name, resolved.missing));
  }

  if (loadout.model) {
    const model = loadout.thinking ? `${loadout.model}:${loadout.thinking}` : loadout.model;
    parts.push("--model", model);
  }

  if (loadout.identity) {
    const flag = loadout.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt";
    const spTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const spSafeName = opts.name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    const spPath = join(opts.artifactDir, `context/${spSafeName || "subagent"}-sysprompt-${spTimestamp}.md`);
    mkdirSync(dirname(spPath), { recursive: true });
    writeFileSync(spPath, loadout.identity, "utf8");
    parts.push(flag, spPath);
  }

  // Default-deny: disable global extension discovery and re-enable only the
  // extensions backing the whitelisted tools, plus `childExtensions` (e.g. a
  // provider-login extension the child needs to reach its model). A null
  // allowlist means the spawn was intentionally unrestricted and is replayed as-is.
  if (loadout.toolAllowlist && resolved) {
    parts.push("--no-extensions");
    parts.push("--tools", loadout.toolAllowlist);

    const extPaths = new Set(resolved.paths);
    for (const ext of loadout.childExtensions ?? extConfig.childExtensions) extPaths.add(ext);
    for (const extPath of extPaths) {
      parts.push("-e", extPath);
    }
  }
}

function buildPiPromptArgs(params: {
  effectiveSkills?: string;
  taskDelivery: "direct" | "artifact";
  taskArg: string;
}): string[] {
  const skillPrompts = (params.effectiveSkills ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((skill) => `/skill:${skill}`);

  const needsSeparator = params.taskDelivery === "artifact" && skillPrompts.length > 0;

  return [
    ...(needsSeparator ? [""] : []),
    ...skillPrompts,
    params.taskArg,
  ];
}

function activityLabel(activity: SubagentActivityState): string | undefined {
  if (activity.phase !== "active") return undefined;
  if (activity.activeScope === "tool") return activity.toolName ?? "tool";
  if (activity.activeScope === "provider") return "provider";
  if (activity.activeScope === "streaming") return "streaming";
  return activity.activeScope;
}

function observeRunningSubagent(running: RunningSubagent, observedAt = Date.now()) {
  if (running.cli === "claude") return;

  const activityFile = running.activityFile;
  const read: ActivityReadResult = activityFile
    ? readSubagentActivityFile(activityFile, running.id)
    : { ok: false, reason: "missing" };

  running.activityRead = read.ok
    ? { ok: true }
    : { ok: false, reason: read.reason, error: read.error };

  if (read.ok) {
    running.activity = read.activity;
    running.statusState = observeStatus(running.statusState, {
      snapshot: "present",
      updatedAt: read.activity.updatedAt,
      sequence: read.activity.sequence,
      phase: read.activity.phase,
      active: read.activity.phase === "active",
      activeScope: read.activity.activeScope,
      activeSince: read.activity.activeSince,
      waitingSince: read.activity.waitingSince,
      latestEvent: read.activity.latestEvent,
      activityLabel: activityLabel(read.activity),
    }, observedAt);
    return;
  }

  running.statusState = observeStatus(running.statusState, {
    snapshot: read.reason,
    snapshotError: read.error,
  }, observedAt);
}

/**
 * Names claimed by spawns that are mid-launch but not yet registered in
 * `runningSubagents`. Parallel `subagent` tool calls run their synchronous
 * prefix (name defaulting) before any of them finishes `launchSubagent` and
 * registers, so without this they'd all see an empty map and pick the same
 * name. Reserved synchronously when a default name is chosen and released once
 * the subagent registers (or its launch fails).
 */
const reservedNames = new Set<string>();

/**
 * Return `base`, or `base-2`, `base-3`, … so the result is unique within this
 * spawner session. Considers (a) currently-running subagents, (b) names
 * reserved by parallel in-flight spawns, and (c) every name already recorded in
 * the spawner's persistent registry — so a defaulted name never collides with a
 * finished subagent either. This lets `subagent_message({ name })` address any
 * subagent of this session unambiguously, running or finished.
 *
 * `registryNames` is the set of names already taken in the registry (empty when
 * there is no session file / artifact dir yet).
 */
function uniqueRunningName(base: string, registryNames?: Set<string>): string {
  const taken = new Set(Array.from(runningSubagents.values()).map((r) => r.name));
  for (const reserved of reservedNames) taken.add(reserved);
  if (registryNames) for (const n of registryNames) taken.add(n);
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

function resolveRunningByName(name: string):
  | { running: RunningSubagent }
  | { error: string } {
  const requestedName = name.trim();
  if (!requestedName) {
    return { error: "Provide the exact display name of a running subagent." };
  }

  const matches = Array.from(runningSubagents.values()).filter((running) => running.name === requestedName);
  if (matches.length === 1) return { running: matches[0] };
  if (matches.length === 0) {
    const names = Array.from(runningSubagents.values()).map((r) => r.name);
    const hint = names.length
      ? ` Currently running: ${[...new Set(names)].join(", ")}.`
      : " No subagents are currently running.";
    return { error: `No running subagent named "${requestedName}".${hint}` };
  }

  const candidates = matches.map((running) => `${running.name} [${running.id}]`).join(", ");
  return { error: `Ambiguous subagent name "${requestedName}". Matches: ${candidates}` };
}

type SteerSender = (blockId: string, text: string) => Promise<void> | void;

/**
 * Deliver a follow-up message into a running subagent's live pane as one
 * bracketed paste followed by Enter, so a multi-line message arrives as a
 * single message (newlines are kept).
 */
async function steerSubagent(
  running: RunningSubagent,
  message: string,
  send: SteerSender = pasteAndSubmit,
): Promise<{ ok: true } | { error: string }> {
  try {
    await send(running.blockId, message.trim());
    return { ok: true };
  } catch (error: any) {
    return {
      error:
        `Failed to deliver message to subagent "${running.name}" via Rex: ` +
        `${error?.message ?? String(error)}`,
    };
  }
}

async function handleSubagentSteer(
  params: { name?: string; message?: string },
  send: SteerSender = pasteAndSubmit,
) {
  const message = params.message?.trim();
  if (!message) {
    const err = "`message` is required to steer a running subagent.";
    return { content: [{ type: "text" as const, text: err }], details: { error: err } };
  }

  const resolved = resolveRunningByName(params.name ?? "");
  if ("error" in resolved) {
    return {
      content: [{ type: "text" as const, text: resolved.error }],
      details: { error: resolved.error },
    };
  }

  const running = resolved.running;
  const now = Date.now();
  observeRunningSubagent(running, now);

  const steer = await steerSubagent(running, message, send);
  if ("error" in steer) {
    return {
      content: [{ type: "text" as const, text: steer.error }],
      details: { error: steer.error, id: running.id, name: running.name },
    };
  }

  running.statusState = forceStatusAfterInterrupt(running.statusState, now);
  updateWidget();

  return {
    content: [{
      type: "text" as const,
      text:
        `Message delivered to running subagent "${running.name}". It picks this up at its next ` +
        `turn boundary. If it exits, its result still arrives as a steer message.`,
    }],
    details: { id: running.id, name: running.name, status: "steered" },
  };
}

function startStatusRefresh(pi: ExtensionAPI) {
  if (!statusConfig.enabled || statusInterval) return;

  statusInterval = setInterval(() => {
    if (runningSubagents.size === 0) {
      if (statusInterval) {
        clearInterval(statusInterval);
        statusInterval = null;
        (globalThis as any)[STATUS_INTERVAL_KEY] = null;
      }
      return;
    }

    const transitionLines: string[] = [];
    const now = Date.now();
    let shouldRefreshWidget = false;

    for (const running of runningSubagents.values()) {
      observeRunningSubagent(running, now);
      const { nextState, snapshot, transition } = advanceStatusState(running.statusState, now);
      if (nextState.currentKind !== running.statusState.currentKind) {
        shouldRefreshWidget = true;
      }
      running.statusState = nextState;

      // Interactive subagents (long-running, user-driven) intentionally don't
      // wake the parent session on stalled/recovered transitions — the user is
      // working in the subagent's pane, and a steer message here would burn an
      // orchestrator turn on a no-op "still waiting" ping. Widget still updates.
      if (transition && !running.interactive) {
        transitionLines.push(formatTransitionLine(running.name, snapshot, transition));
      }
    }

    if (shouldRefreshWidget) updateWidget();

    if (transitionLines.length > 0) {
      const capped = capStatusLines(transitionLines, statusConfig.lineLimit);
      pi.sendMessage(
        {
          customType: "subagent_status",
          content: formatStatusAggregate(transitionLines, statusConfig.lineLimit),
          display: true,
          details: { lines: capped.visibleLines, overflow: capped.overflow },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
    }
  }, 1000);

  (globalThis as any)[STATUS_INTERVAL_KEY] = statusInterval;
}

// Resuming a finished session is always autonomous: the relaunched agent runs
// its follow-up task to completion and the harness delivers the result as a
// steer message (fire-and-forget). An interactive resume would park the pane
// waiting for the user, contradicting that result-delivery model.
function resolveResumeLaunchBehavior(): { autoExit: boolean; interactive: boolean } {
  return { autoExit: true, interactive: false };
}

function startWidgetRefresh() {
  if (widgetInterval) return;
  updateWidget(); // immediate first render
  widgetInterval = setInterval(() => {
    updateWidget();
  }, 1000);
  (globalThis as any)[WIDGET_INTERVAL_KEY] = widgetInterval;
}

type LaunchCtx = {
  sessionManager: { getSessionFile(): string | null | undefined; getSessionId(): string; getSessionDir(): string };
  cwd: string;
};

/** Sidecar paths for a subagent run (exit code + PID written by the launch script). */
function runSidecars(artifactDir: string, id: string): { exitCodeFile: string; pidFile: string } {
  const dir = join(artifactDir, "subagent-exit");
  mkdirSync(dir, { recursive: true });
  return { exitCodeFile: join(dir, `${id}.code`), pidFile: join(dir, `${id}.pid`) };
}

/**
 * Write the launch script and open the subagent's Rex block. Shared by fresh
 * spawns and resumes.
 */
async function openSubagentBlock(params: {
  sessionId: string;
  name: string;
  scriptFile: string;
  script: string;
  cwd?: string | null;
}): Promise<{ blockId: string; layerId: string | null }> {
  mkdirSync(dirname(params.scriptFile), { recursive: true });
  writeFileSync(params.scriptFile, params.script, { mode: 0o755 });
  const gctx = getGroupContext(params.sessionId);
  const block = await spawnSubagentBlock(
    gctx,
    {
      label: params.name,
      command: ["/bin/bash", params.scriptFile],
      cwd: params.cwd ?? undefined,
      interactive: extConfig.launch.interactiveShell,
    },
    { name: params.name },
  );
  persistSessionState();
  return block;
}

/** Env vars that tie a child to its group and shared state dir. */
function groupEnv(sessionId: string): Record<string, string> {
  const gctx = getGroupContext(sessionId);
  return { PI_REX_SUBAGENTS_GROUP: gctx.groupKey, PI_REX_SUBAGENTS_STATE_DIR: gctx.stateDir };
}

/**
 * Launch a subagent: builds the command and launch script, then opens its Rex
 * block. Returns a RunningSubagent — does NOT watch it.
 *
 * Call watchSubagent() on the returned object to observe completion.
 */
async function launchSubagent(
  params: Static<typeof SubagentParams>,
  ctx: LaunchCtx,
): Promise<RunningSubagent> {
  const startTime = Date.now();
  const subagentName = params.name || params.agent || "subagent";
  const id = Math.random().toString(16).slice(2, 10);

  const agentDefs = params.agent ? loadAgentDefaults(params.agent) : null;
  const effectiveModel = params.model ?? agentDefs?.model;
  const effectiveTools = agentDefs?.tools;
  const effectiveSkills = agentDefs?.skills;
  const effectiveThinking = agentDefs?.thinking;
  const effectiveInteractive = resolveEffectiveInteractive(params, agentDefs);

  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) throw new Error("No session file");
  const sessionId = ctx.sessionManager.getSessionId();
  const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);

  const { effectiveCwd, localAgentDir, effectiveAgentDir } = resolveSubagentPaths(params, agentDefs);
  const targetCwdForSession = effectiveCwd ?? ctx.cwd;
  const sessionDir = getDefaultSessionDirFor(targetCwdForSession, effectiveAgentDir);

  // Generate a deterministic session file path for this subagent.
  // This eliminates race conditions when multiple agents launch simultaneously —
  // each agent knows exactly which file is theirs.
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23) + "Z";
  const uuid = [
    id,
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 6),
  ].join("-");
  const subagentSessionFile = join(sessionDir, `${timestamp}_${uuid}.jsonl`);

  const launchBehavior = resolveLaunchBehavior(params, agentDefs);
  const { inheritsConversationContext } = launchBehavior;

  // Build the task message
  // Only full-context fork mode inherits prior conversation state.
  // Blank-session modes need the wrapper instructions and artifact-backed handoff.
  const modeHint = agentDefs?.autoExit
    ? "Complete your task autonomously. When you are finished, simply stop — your session ends automatically."
    : "Complete your task. The user can interact with you at any time, and the session ends when the user exits the pane.";
  const summaryInstruction = agentDefs?.autoExit
    ? "Your FINAL assistant message should summarize what you accomplished."
    : "Your FINAL assistant message (before the user exits) should summarize what you accomplished.";
  // An agent with a non-empty subagent_agents list is granted the spawning
  // toolset and may only spawn the listed agents (enforced via PI_SUBAGENT_ALLOWED).
  const grantSpawning = !!(agentDefs?.subagentAgents && agentDefs.subagentAgents.length > 0);
  const identity = agentDefs?.body ?? null;
  const systemPromptMode = agentDefs?.systemPromptMode;
  const identityInSystemPrompt = systemPromptMode && identity;
  const roleBlock = identity && !identityInSystemPrompt ? `\n\n${identity}` : "";
  const fullTask = inheritsConversationContext
    ? params.task
    : `${roleBlock}\n\n${modeHint}\n\n${params.task}\n\n${summaryInstruction}`;

  const scriptFile = join(
    artifactDir,
    "subagent-scripts",
    `${safeFileName(subagentName || "subagent", "subagent")}-${id}.sh`,
  );
  const { exitCodeFile, pidFile } = runSidecars(artifactDir, id);

  // ── Claude Code CLI path ──
  if (agentDefs?.cli === "claude") {
    const sentinelFile = `/tmp/pi-claude-${id}-done`;
    const pluginDir = join(SUBAGENTS_DIR, "plugin");

    const argv: string[] = [resolveExecutable("claude"), "--dangerously-skip-permissions"];
    if (existsSync(pluginDir)) argv.push("--plugin-dir", pluginDir);
    if (effectiveModel) argv.push("--model", effectiveModel);
    if (agentDefs.body) argv.push("--append-system-prompt", agentDefs.body);
    // Always pass the task as the prompt — even for resumed sessions,
    // the caller's task is the follow-up instruction.
    argv.push(params.task);

    const script = buildLaunchScript({
      header: [
        `Claude Code subagent launch script for ${subagentName}`,
        `Generated: ${new Date().toISOString()}`,
      ],
      env: { PI_CLAUDE_SENTINEL: sentinelFile, ...groupEnv(sessionId) },
      path: process.env.PATH,
      // Rex starts blocks in $HOME unless told otherwise; run where the parent runs.
      cwd: effectiveCwd ?? ctx.cwd,
      argv,
      exitCodeFile,
      pidFile,
    });

    const block = await openSubagentBlock({ sessionId, name: subagentName, scriptFile, script, cwd: effectiveCwd ?? ctx.cwd });

    const running: RunningSubagent = {
      id,
      name: subagentName,
      task: params.task,
      agent: params.agent,
      blockId: block.blockId,
      layerId: block.layerId,
      startTime,
      sessionFile: subagentSessionFile,
      launchScriptFile: scriptFile,
      exitCodeFile,
      pidFile,
      cli: "claude",
      sentinelFile,
      interactive: effectiveInteractive,
      statusState: createStatusState({
        source: "claude",
        startTimeMs: startTime,
      }),
    };

    runningSubagents.set(id, running);
    return running;
  }

  // ── Pi CLI path ──

  const parts: string[] = [resolveExecutable("pi")];
  parts.push("--session", subagentSessionFile);
  parts.push("-e", join(SUBAGENTS_DIR, "subagent-done.ts"));

  // Resolve the config dir the child sees: a target-local .pi/agent/ wins,
  // else the propagated global dir. Captured once so the launch env and the
  // resume snapshot agree.
  const resolvedAgentDir =
    localAgentDir && existsSync(localAgentDir)
      ? localAgentDir
      : process.env.PI_CODING_AGENT_DIR ?? null;

  // Default-deny model: when an agent restricts its tools (or is granted the
  // spawning toolset), we disable global extension discovery and re-enable only
  // the extensions backing the whitelisted tools. Bare/fork spawns with no tool
  // restriction keep their full default toolset and all global extensions.
  const toolAllowlist = buildSubagentToolAllowlist(effectiveTools, { grantSpawning });

  // Snapshot the fully-resolved sandbox beside the session file so a later
  // `subagent_message({ name })` resume can replay the exact same
  // restriction instead of relaunching pi with all global extensions + tools.
  const loadout: SubagentLoadout = {
    agent: params.agent ?? null,
    toolAllowlist,
    model: effectiveModel ?? null,
    thinking: effectiveThinking ?? null,
    systemPromptMode: systemPromptMode ?? null,
    identity: identityInSystemPrompt ? identity : null,
    spawnable: agentDefs?.subagentAgents ?? null,
    autoExit: agentDefs?.autoExit ?? false,
    cwd: effectiveCwd ?? ctx.cwd,
    agentDir: resolvedAgentDir,
    childExtensions: toolAllowlist ? [...extConfig.childExtensions] : null,
  };

  // Apply model, identity, and the default-deny tool/extension restriction via
  // the shared helper (same code path resume uses — they can't drift). Throws
  // before anything is written when a listed tool has no backing extension.
  applySandboxToParts(parts, loadout, { artifactDir, name: subagentName });

  if (launchBehavior.seededSessionMode) {
    seedSubagentSessionFile({
      mode: launchBehavior.seededSessionMode,
      parentSessionFile: sessionFile,
      childSessionFile: subagentSessionFile,
      childCwd: targetCwdForSession,
    });
  }
  writeSubagentLoadout(subagentSessionFile, loadout);

  const activityFile = getSubagentActivityFile(artifactDir, id);
  mkdirSync(dirname(activityFile), { recursive: true });

  // Subagent identity + config dir propagation + spawn allowlist.
  const env: Record<string, string> = {};
  if (resolvedAgentDir) env.PI_CODING_AGENT_DIR = resolvedAgentDir;
  if (grantSpawning && agentDefs?.subagentAgents) env.PI_SUBAGENT_ALLOWED = agentDefs.subagentAgents.join(",");
  env.PI_SUBAGENT_NAME = subagentName;
  if (params.agent) env.PI_SUBAGENT_AGENT = params.agent;
  if (agentDefs?.autoExit) env.PI_SUBAGENT_AUTO_EXIT = "1";
  env.PI_SUBAGENT_SESSION = subagentSessionFile;
  env.PI_SUBAGENT_ID = id;
  env.PI_SUBAGENT_ACTIVITY_FILE = activityFile;
  Object.assign(env, groupEnv(sessionId));

  // Pass task and skill prompts to the sub-agent.
  // Only full-context fork mode gets a direct task argument because it already
  // inherits the parent conversation. Blank-session modes use artifact-backed
  // handoff so the wrapper instructions arrive as the initial user message.
  let taskArg: string;
  if (launchBehavior.taskDelivery === "direct") {
    taskArg = fullTask;
  } else {
    const artifactTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const artifactName = `context/${safeFileName(subagentName, "subagent")}-${artifactTimestamp}.md`;
    const artifactPath = join(artifactDir, artifactName);
    mkdirSync(dirname(artifactPath), { recursive: true });
    writeFileSync(artifactPath, fullTask, "utf8");
    taskArg = `@${artifactPath}`;
  }

  for (const promptArg of buildPiPromptArgs({
    effectiveSkills,
    taskDelivery: launchBehavior.taskDelivery,
    taskArg,
  })) {
    parts.push(promptArg);
  }

  const script = buildLaunchScript({
    header: [
      `Subagent launch script for ${subagentName}`,
      `Generated: ${new Date().toISOString()}`,
      `Session: ${subagentSessionFile}`,
    ],
    env,
    path: process.env.PATH,
    cwd: effectiveCwd ?? ctx.cwd,
    argv: parts,
    exitCodeFile,
    pidFile,
  });

  const block = await openSubagentBlock({ sessionId, name: subagentName, scriptFile, script, cwd: effectiveCwd ?? ctx.cwd });

  const running: RunningSubagent = {
    id,
    name: subagentName,
    task: params.task,
    agent: params.agent,
    blockId: block.blockId,
    layerId: block.layerId,
    startTime,
    sessionFile: subagentSessionFile,
    launchScriptFile: scriptFile,
    exitCodeFile,
    pidFile,
    activityFile,
    interactive: effectiveInteractive,
    statusState: createStatusState({
      source: "pi",
      startTimeMs: startTime,
    }),
  };

  runningSubagents.set(id, running);
  persistSessionState();
  return running;
}

const CLAUDE_SESSIONS_DIR = join(
  process.env.HOME ?? "/tmp",
  ".pi", "agent", "sessions", "claude-code",
);

function copyClaudeSession(sentinelFile: string): string | null {
  try {
    const transcriptFile = sentinelFile + ".transcript";
    if (!existsSync(transcriptFile)) return null;
    const transcriptPath = readFileSync(transcriptFile, "utf-8").trim();
    if (!transcriptPath || !existsSync(transcriptPath)) return null;
    mkdirSync(CLAUDE_SESSIONS_DIR, { recursive: true });
    const filename = transcriptPath.split("/").pop() ?? `claude-${Date.now()}.jsonl`;
    const dest = join(CLAUDE_SESSIONS_DIR, filename);
    copyFileSync(transcriptPath, dest);
    return filename;
  } catch {
    return null;
  }
}

/**
 * Detect an `ask_question` signal from a still-running subagent and notify the
 * orchestrator without ending the subagent. Each subagent has its own
 * `${sessionFile}.ask` file and its own watcher, so parallel questions from
 * multiple subagents are delivered independently. The file is deleted after
 * delivery so it fires once per question (a subagent may ask again later).
 */
function deliverPendingQuestion(running: RunningSubagent): void {
  const askFile = `${running.sessionFile}.ask`;
  let payload: any = null;
  try {
    if (!existsSync(askFile)) return;
    payload = JSON.parse(readFileSync(askFile, "utf-8"));
  } catch {
    // Malformed/partway-written file — drop it and move on.
  }
  try {
    unlinkSync(askFile);
  } catch {}
  if (!payload?.question) return;
  running.askedAt = Date.now();

  const name = running.name; // unique per session (deduped at spawn) — targets the reply
  const sessionId = existsSync(running.sessionFile) ? getSessionId(running.sessionFile) : null;
  const elapsed = Math.floor((Date.now() - running.startTime) / 1000);
  const question = sanitizeText(payload.question, { multiline: true }) || String(payload.question);
  const options = sanitizeAskOptions(payload.options);

  latestPi?.sendMessage(
    {
      customType: "subagent_question",
      content: formatSubagentQuestionMessage({ name, elapsed, question, options }),
      display: true,
      details: {
        name,
        agent: running.agent,
        question,
        ...(options.length > 0 ? { options } : {}),
        ...(sessionId ? { sessionId } : {}),
      },
    },
    { triggerTurn: true, deliverAs: "steer" },
  );
}

/** Suggested answers from an `.ask` file: sanitized, at most 4, never "Other". */
function sanitizeAskOptions(raw: unknown): { label: string; description?: string }[] {
  if (!Array.isArray(raw)) return [];
  const out: { label: string; description?: string }[] = [];
  for (const o of raw) {
    const label = sanitizeText((o as any)?.label ?? (typeof o === "string" ? o : ""));
    if (!label) continue;
    const description = sanitizeText((o as any)?.description);
    out.push(description ? { label, description } : { label });
    if (out.length === 4) break;
  }
  return out;
}

/** The `subagent_question` message the parent agent reads: the question, its suggestions, and what to do. */
function formatSubagentQuestionMessage(p: {
  name: string;
  elapsed: number;
  question: string;
  options: { label: string; description?: string }[];
}): string {
  const parts = [`Sub-agent "${p.name}" asks (${formatElapsed(p.elapsed)}):`, p.question];
  if (p.options.length > 0) {
    parts.push(
      "Suggested answers:\n" +
        p.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`).join("\n"),
    );
  }
  parts.push(
    "How to handle it:\n" +
      `1. If the user's instructions, this conversation or the code already settle it, or it is something you should handle yourself (for example a missing tool or file), answer with subagent_message({ name: "${p.name}", message: "…" }) and do not interrupt the user.\n` +
      `2. Otherwise call ask_user_question with subagent: "${p.name}". Use the suggested answers, improve them, or work out your own from context (recommended first). ` +
      `The user's answer goes straight to "${p.name}" word for word — do not send it again.\n` +
      "The subagent stays parked until it gets an answer.",
  );
  return parts.join("\n\n");
}

// ── ask_user_question: the picker flow ──

const ASK_USER_TOOL = "ask_user_question";
/** Pending picker records (subagent questions only), so an interrupted one is asked again once. */
const ASK_PICKERS_FILE = "ask-pickers.json";

interface PendingPicker {
  id: string;
  subagent: string;
  sessionFile: string;
  questions: AskQuestion[];
  openedAt: number;
  /** Already asked again once: never re-asked a second time. */
  reasked?: boolean;
}

type AskOutcome =
  | { kind: "answered"; answers: QuestionAnswer[]; delivered?: boolean; deliveryError?: string }
  | { kind: "dismissed" }
  | { kind: "settled"; reason: string }
  | { kind: "interrupted"; reason: string; willReask: boolean }
  | { kind: "unavailable"; reason: string }
  | { kind: "error"; reason: string };

/** Pickers open in this module, by record id. */
const openPickers = new Map<string, OpenPicker>();
/** One picker at a time: later questions wait for the earlier one to close. */
let pickerChain: Promise<unknown> = Promise.resolve();

function withPickerLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = pickerChain.then(fn, fn);
  pickerChain = run.catch(() => {});
  return run;
}

function pickersFile(): string | null {
  return persistArtifactDir ? join(persistArtifactDir, ASK_PICKERS_FILE) : null;
}

function readPendingPickers(): PendingPicker[] {
  const file = pickersFile();
  if (!file || !existsSync(file)) return [];
  try {
    const data = JSON.parse(readFileSync(file, "utf-8"));
    return Array.isArray(data) ? data.filter((p) => p && typeof p.id === "string") : [];
  } catch {
    return [];
  }
}

function writePendingPickers(list: PendingPicker[]): void {
  const file = pickersFile();
  if (!file) return;
  try {
    if (list.length === 0) {
      if (existsSync(file)) unlinkSync(file);
      return;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(list, null, 2));
  } catch {}
}

function findRunningForAsk(name: string, sessionFile?: string): RunningSubagent | undefined {
  return Array.from(runningSubagents.values()).find(
    (r) => r.name === name && (!sessionFile || resolve(r.sessionFile) === resolve(sessionFile)),
  );
}

function subagentIsAsking(running: RunningSubagent): boolean {
  return existsSync(askingMarkerPath(running.sessionFile));
}

/**
 * Why a subagent question no longer needs the user, or null while it does.
 * `watchMarker`: the subagent's "asking" marker was seen (or a question was
 * delivered from it), so its disappearance means it was answered elsewhere.
 */
function settledReason(name: string, sessionFile: string, watchMarker: boolean): string | null {
  const running = findRunningForAsk(name, sessionFile);
  if (!running) {
    const failed = failedSubagents.get(name);
    return failed
      ? `subagent "${name}" has stopped (${failed.reason})`
      : `subagent "${name}" is no longer running (it exited or its pane was closed)`;
  }
  if (watchMarker && !subagentIsAsking(running)) {
    return `subagent "${name}" already got an answer (it was answered in its own pane or by another message)`;
  }
  return null;
}

/**
 * Ask the user with the picker. With `subagent` set, the answer is steered
 * into that subagent word for word, and the picker closes by itself if the
 * question gets settled elsewhere first.
 */
async function runAskUser(
  ctx: ExtensionContext,
  params: { questions: unknown; subagent?: string },
  opts: { signal?: AbortSignal; reask?: boolean; steer?: SteerSender } = {},
): Promise<AskOutcome> {
  if (ctx.mode !== "tui" || !ctx.hasUI) {
    return { kind: "unavailable", reason: `no interactive terminal UI (mode: ${ctx.mode ?? "unknown"})` };
  }
  const normalized = normalizeQuestions(params.questions);
  if ("error" in normalized) return { kind: "error", reason: normalized.error };
  const questions = normalized.questions;
  const subagentName = params.subagent?.trim() || undefined;

  let sessionFile = "";
  let watchMarker = false;
  if (subagentName) {
    const running = findRunningForAsk(subagentName);
    if (!running) {
      const reason = settledReason(subagentName, "", false) ?? `no running subagent named "${subagentName}"`;
      return { kind: "settled", reason };
    }
    sessionFile = running.sessionFile;
    watchMarker = subagentIsAsking(running) || running.askedAt !== undefined;
  }

  return withPickerLock(async () => {
    if (opts.signal?.aborted) return { kind: "interrupted", reason: "the tool call was aborted", willReask: false };
    if (subagentName) {
      const reason = settledReason(subagentName, sessionFile, watchMarker);
      if (reason) return { kind: "settled", reason };
      if (subagentIsAsking(findRunningForAsk(subagentName, sessionFile)!)) watchMarker = true;
    }

    const id = Math.random().toString(16).slice(2, 10);
    if (subagentName) {
      writePendingPickers([
        ...readPendingPickers().filter((p) => !(p.subagent === subagentName && p.sessionFile === sessionFile)),
        { id, subagent: subagentName, sessionFile, questions, openedAt: Date.now(), ...(opts.reask ? { reasked: true } : {}) },
      ]);
    }
    const dropRecord = () => writePendingPickers(readPendingPickers().filter((p) => p.id !== id));

    const picker = openAskPicker(ctx.ui as any, { questions, asker: subagentName ?? "pi" });
    openPickers.set(id, picker);
    let settled: string | null = null;
    const watch = subagentName
      ? setInterval(() => {
          const reason = settledReason(subagentName, sessionFile, watchMarker);
          if (reason) {
            settled = reason;
            picker.close("settled");
          }
        }, 500)
      : null;
    const onAbort = () => picker.close("aborted");
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    let result: PickerResult;
    try {
      result = await picker.result;
    } finally {
      if (watch) clearInterval(watch);
      opts.signal?.removeEventListener("abort", onAbort);
      openPickers.delete(id);
    }

    if (result.kind === "closed") {
      if (result.reason === "settled" && settled) {
        dropRecord();
        return { kind: "settled", reason: settled };
      }
      // Aborted, shut down or UI reset: keep the record so it is asked again once.
      const willReask = !!subagentName && !opts.reask;
      if (!willReask) dropRecord();
      const why =
        result.reason === "aborted"
          ? "the tool call was aborted"
          : result.reason === "shutdown"
            ? "pi is shutting down or reloading"
            : result.reason === "ui-unavailable"
              ? "the interactive UI is not available"
              : "the picker was closed by a UI reset";
      return { kind: "interrupted", reason: why, willReask };
    }

    dropRecord();
    if (result.kind === "dismissed") return { kind: "dismissed" };

    const answers = result.answers;
    if (!subagentName) return { kind: "answered", answers };

    const still = findRunningForAsk(subagentName, sessionFile);
    if (!still) {
      return {
        kind: "answered",
        answers,
        delivered: false,
        deliveryError: `subagent "${subagentName}" finished before the answer could be delivered`,
      };
    }
    let err: unknown;
    try {
      const steer = await handleSubagentSteer(
        { name: subagentName, message: formatAnswerForSubagent(answers) },
        opts.steer,
      );
      err = (steer.details as any)?.error;
    } catch (e: any) {
      err = e?.message ?? String(e);
    }
    if (err) return { kind: "answered", answers, delivered: false, deliveryError: String(err) };
    return { kind: "answered", answers, delivered: true };
  });
}

/** Tool result for an outcome. Dismissal ends the turn (`terminate`). */
function askOutcomeResult(outcome: AskOutcome, subagent?: string) {
  const target = subagent ? `subagent "${subagent}"` : "";
  let text: string;
  switch (outcome.kind) {
    case "answered": {
      const body = formatAnswersForAgent(outcome.answers);
      if (!subagent) text = `The user answered:\n${body}`;
      else if (outcome.delivered) {
        text =
          `The user answered:\n${body}\n\nThis answer was ALREADY DELIVERED to ${target} word for word. ` +
          `Do not send it again with subagent_message. Its result arrives as usual when it finishes.`;
      } else {
        text =
          `The user answered:\n${body}\n\nThe answer was NOT delivered to ${target}: ${outcome.deliveryError}. ` +
          `It was not resumed. Decide whether to pass the answer on with subagent_message (which resumes a finished subagent) or tell the user.`;
      }
      break;
    }
    case "dismissed":
      text =
        "The user dismissed the question without answering. Dismissing is not an answer: do not guess one and do not ask again. " +
        "End your turn now and wait for the user's next message." +
        (subagent ? ` ${target[0].toUpperCase()}${target.slice(1)} is still waiting; the user can answer in chat or in its pane.` : "");
      break;
    case "settled":
      text = `No answer needed from the user: ${outcome.reason}. The picker was closed and nothing was sent.`;
      break;
    case "interrupted":
      text =
        `The question was interrupted before the user answered (${outcome.reason}).` +
        (outcome.willReask
          ? ` If ${target} is still waiting, the extension will ask the user again once by itself and deliver the answer — do not ask again.`
          : "");
      break;
    case "unavailable":
      text =
        `${ASK_USER_TOOL} is unavailable: ${outcome.reason}. Ask the user in plain text instead, ` +
        "or answer from context if you can.";
      break;
    case "error":
      text = `${ASK_USER_TOOL} error: ${outcome.reason}`;
      break;
  }
  return {
    content: [{ type: "text" as const, text }],
    details: { ...outcome, ...(subagent ? { subagent } : {}) } as AskOutcome & { subagent?: string },
    ...(outcome.kind === "dismissed" ? { terminate: true } : {}),
    ...(outcome.kind === "error" ? { isError: true } : {}),
  };
}

/**
 * Ask again, once, the subagent questions whose picker was interrupted (tool
 * abort, reload, restart) while the subagent is still waiting. Runs outside a
 * tool call: the answer is delivered and the parent gets a note, no new turn.
 */
function reaskInterruptedPickers(pi: ExtensionAPI, steer?: SteerSender): void {
  try {
    reaskInterruptedPickersUnsafe(pi, steer);
  } catch {
    // A stale ctx (after shutdown or reload) throws on access: nothing to ask then.
  }
}

function reaskInterruptedPickersUnsafe(pi: ExtensionAPI, steer?: SteerSender): void {
  if (!isMainSession() || !persistArtifactDir) return;
  const all = readPendingPickers();
  const stale = all.filter((p) => !openPickers.has(p.id));
  if (stale.length === 0) return;
  const ctx = latestCtx;
  if (!ctx || ctx.mode !== "tui") return;
  writePendingPickers(all.filter((p) => openPickers.has(p.id)));
  for (const p of stale) {
    if (p.reasked) continue;
    const running = findRunningForAsk(p.subagent, p.sessionFile);
    if (!running || !subagentIsAsking(running)) continue;
    void runAskUser(ctx, { questions: p.questions, subagent: p.subagent }, { reask: true, steer })
      .then((outcome) => {
        if (outcome.kind === "interrupted" || outcome.kind === "unavailable") return;
        const r = askOutcomeResult(outcome, p.subagent);
        pi.sendMessage(
          {
            customType: "ask_user_answer",
            content: `(Asked again after an interruption) ${r.content[0].text}`,
            display: true,
            details: { ...r.details, questions: p.questions },
          },
          { triggerTurn: false },
        );
      })
      .catch(() => {});
  }
}

// ── Exit detection ──

/** How a watched subagent ended (before its result is assembled). */
type WatchOutcome =
  | { kind: "exited"; exitCode: number }
  | { kind: "sentinel" }
  | { kind: "closed" }
  | { kind: "lost" }
  | { kind: "cancelled" }
  | { kind: "detached" };

function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolveSleep) => {
    if (signal.aborted) return resolveSleep(false);
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolveSleep(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolveSleep(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function abortOutcome(signal: AbortSignal): WatchOutcome {
  return signal.reason === "detach" ? { kind: "detached" } : { kind: "cancelled" };
}

/**
 * Wait for the subagent to end: `rex wait` on its block (exit code or pane
 * closed), the view watcher (pane closed by hand, even when Rex holds it for
 * undo), or the Claude sentinel file. Falls back to the exit-code sidecar and
 * the launch PID when Rex can't be reached; never waits on a dead process.
 */
async function waitForOutcome(running: RunningSubagent, signal: AbortSignal): Promise<WatchOutcome> {
  const local = new AbortController();
  const sig = AbortSignal.any([signal, local.signal]);
  const races: Promise<WatchOutcome>[] = [];

  races.push(
    (async (): Promise<WatchOutcome> => {
      let attempt = 0;
      for (;;) {
        const w = await waitForBlock(running.blockId, sig);
        if (w.kind === "aborted") return abortOutcome(signal);
        if (w.kind === "exited") return { kind: "exited", exitCode: w.exitCode };
        const recorded = readExitCodeFile(running.exitCodeFile);
        if (w.kind === "closed") return recorded !== null ? { kind: "exited", exitCode: recorded } : { kind: "closed" };
        if (w.kind === "missing") {
          if (recorded !== null) return { kind: "exited", exitCode: recorded };
          return Date.now() - running.startTime < 15_000 ? { kind: "closed" } : { kind: "lost" };
        }
        // Rex unreachable or rex wait failed: decide from what the script left behind.
        if (recorded !== null) return { kind: "exited", exitCode: recorded };
        if (launchProcessAlive(running.pidFile) === false) return { kind: "lost" };
        attempt++;
        if (!(await sleepUnlessAborted(Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5)), sig))) {
          return abortOutcome(signal);
        }
      }
    })(),
  );

  races.push(
    new Promise<WatchOutcome>((resolveClosed) => {
      running.onClosedByHand = () => resolveClosed({ kind: "closed" });
    }),
  );

  if (running.sentinelFile) {
    const sentinel = running.sentinelFile;
    races.push(
      (async (): Promise<WatchOutcome> => {
        while (await sleepUnlessAborted(1000, sig)) {
          if (existsSync(sentinel)) return { kind: "sentinel" };
        }
        return abortOutcome(signal);
      })(),
    );
  }

  try {
    return await Promise.race(races);
  } finally {
    running.onClosedByHand = undefined;
    local.abort();
  }
}

/** Read and remove the `.exit` error sidecar written by subagent-done.ts. */
function takeErrorSidecar(sessionFile: string): string | null {
  const exitFile = `${sessionFile}.exit`;
  try {
    if (!existsSync(exitFile)) return null;
    const data = JSON.parse(readFileSync(exitFile, "utf-8"));
    unlinkSync(exitFile);
    return interpretExitSidecar(data).errorMessage ?? null;
  } catch {
    try {
      unlinkSync(exitFile);
    } catch {}
    return null;
  }
}

/**
 * Interpret an `.exit` sidecar payload (written by the error path in
 * subagent-done.ts). Clean completions write no sidecar.
 *
 * Note: ask_question does NOT write a `.exit` sidecar — it keeps the session
 * open and signals the parent via a separate `.ask` file (see deliverPendingQuestion).
 */
function interpretExitSidecar(data: any): { reason: "done" | "error"; exitCode: number; errorMessage?: string } {
  if (data?.type === "error") {
    const errorMessage =
      typeof data.errorMessage === "string" && data.errorMessage.trim() !== ""
        ? data.errorMessage
        : "Subagent exited with stopReason=error (no errorMessage in sidecar).";
    return { reason: "error", exitCode: 1, errorMessage };
  }
  return { reason: "done", exitCode: 0 };
}

function piSummary(sessionFile: string, entryCountBefore: number | undefined, fallback: string): string {
  if (!existsSync(sessionFile)) return fallback;
  try {
    return findLastAssistantMessage(getNewEntries(sessionFile, entryCountBefore ?? 0)) ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * Turn an outcome into a result. Success closes the pane; a failure keeps it
 * open (tracked in failedSubagents) so the user can read it; a pane the user
 * closed is reported as cancelled; a vanished one as lost.
 */
async function finishSubagent(running: RunningSubagent, outcome: WatchOutcome): Promise<SubagentResult> {
  const { name, task, startTime, sessionFile } = running;
  const elapsed = Math.floor((Date.now() - startTime) / 1000);
  // Normally set by session_start / the spawn; fall back so a pane is never left behind.
  const gctx = groupContext ?? (process.env.REX_BLOCK ? getGroupContext(groupSessionId ?? "unknown-session") : null);
  runningSubagents.delete(running.id);

  const closePane = async () => {
    if (!gctx) return;
    try {
      await closeSubagentBlock(gctx, running.blockId);
    } catch {}
  };

  if (outcome.kind === "cancelled" || outcome.kind === "closed" || outcome.kind === "lost") {
    if (outcome.kind === "cancelled") await closePane();
    else if (gctx) forgetSubagentBlock(gctx, running.blockId);
    persistSessionState();
    const partial = running.cli === "claude" ? null : piSummary(sessionFile, running.entryCountBefore, "");
    const status = outcome.kind === "lost" ? "lost" : "cancelled";
    return {
      name,
      task,
      summary: partial ? `Last message before it stopped:\n\n${partial}` : "No result was produced.",
      exitCode: 1,
      elapsed,
      error: status,
      status,
      sessionFile,
      ...(running.resumedSessionId ? { sessionId: running.resumedSessionId } : {}),
    };
  }

  if (running.cli === "claude") {
    let summary = "";
    if (running.sentinelFile) {
      try {
        summary = readFileSync(running.sentinelFile, "utf-8").trim();
      } catch {}
    }
    if (!summary) {
      try {
        summary = (await readScreen(running.blockId, 200)).trimEnd();
      } catch {}
    }
    const exitCode = outcome.kind === "exited" ? outcome.exitCode : 0;
    if (!summary) {
      summary = exitCode !== 0 ? `Claude Code exited with code ${exitCode}` : "Claude Code exited without output";
    }
    let claudeSessionId: string | null = null;
    if (running.sentinelFile) {
      claudeSessionId = copyClaudeSession(running.sentinelFile);
      try { unlinkSync(running.sentinelFile); } catch {}
      try { unlinkSync(running.sentinelFile + ".transcript"); } catch {}
    }
    const failed = exitCode !== 0;
    if (failed) markFailed(running, `exit code ${exitCode}`);
    else await closePane();
    persistSessionState();
    return {
      name, task, summary, exitCode, elapsed,
      status: failed ? "failed" : "completed",
      ...(claudeSessionId ? { claudeSessionId } : {}),
    };
  }

  const exitCode = outcome.kind === "exited" ? outcome.exitCode : 0;
  const errorMessage = takeErrorSidecar(sessionFile);
  const fallback = errorMessage
    ? `Subagent error: ${errorMessage}`
    : exitCode !== 0
      ? running.entryCountBefore !== undefined
        ? `Resumed session exited with code ${exitCode}`
        : `Sub-agent exited with code ${exitCode}`
      : running.entryCountBefore !== undefined
        ? "Resumed session exited without new output"
        : "Sub-agent exited without output";
  const summary = piSummary(sessionFile, running.entryCountBefore, fallback);
  const stats = existsSync(sessionFile) ? summarizeSessionStats(sessionFile) : null;
  const subagentSessionId = running.resumedSessionId ?? (existsSync(sessionFile) ? getSessionId(sessionFile) : null);

  const failed = exitCode !== 0 || !!errorMessage;
  if (failed) markFailed(running, errorMessage ? "provider/agent error" : `exit code ${exitCode}`);
  else await closePane();
  persistSessionState();

  return {
    name,
    task,
    summary,
    sessionFile,
    ...(subagentSessionId ? { sessionId: subagentSessionId } : {}),
    exitCode: errorMessage && exitCode === 0 ? 1 : exitCode,
    elapsed,
    status: failed ? "failed" : "completed",
    ...(errorMessage ? { errorMessage } : {}),
    ...(stats ? { stats } : {}),
  };
}

function markFailed(running: RunningSubagent, reason: string): void {
  failedSubagents.set(running.name, {
    name: running.name,
    agent: running.agent,
    blockId: running.blockId,
    reason,
    finishedAt: Date.now(),
  });
}

/**
 * Watch a launched subagent until it ends, then assemble its result. Returns
 * null when watching stopped because this pi is reloading or exiting (the
 * subagent keeps running and is picked up again on the next session_start).
 */
async function watchSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult | null> {
  const combined = AbortSignal.any([signal, getModuleAbortSignal()]);
  const tick = setInterval(() => {
    observeRunningSubagent(running);
    deliverPendingQuestion(running);
  }, 1000);
  try {
    const outcome = await waitForOutcome(running, combined);
    if (outcome.kind === "detached") return null;
    return await finishSubagent(running, outcome);
  } catch (err: any) {
    runningSubagents.delete(running.id);
    persistSessionState();
    return {
      name: running.name,
      task: running.task,
      summary: `Subagent error: ${err?.message ?? String(err)}`,
      exitCode: 1,
      elapsed: Math.floor((Date.now() - running.startTime) / 1000),
      error: err?.message ?? String(err),
      status: "failed",
    };
  } finally {
    clearInterval(tick);
  }
}

// ── Persistence (main session only) ──

let persistArtifactDir: string | null = null;

function toPersisted(r: RunningSubagent): PersistedSubagent {
  return {
    id: r.id,
    name: r.name,
    task: r.task,
    agent: r.agent,
    blockId: r.blockId,
    layerId: r.layerId ?? null,
    sessionFile: r.sessionFile,
    startTime: r.startTime,
    activityFile: r.activityFile,
    launchScriptFile: r.launchScriptFile,
    exitCodeFile: r.exitCodeFile ?? "",
    pidFile: r.pidFile ?? "",
    cli: r.cli,
    sentinelFile: r.sentinelFile,
    interactive: r.interactive,
    entryCountBefore: r.entryCountBefore,
    resumedSessionId: r.resumedSessionId,
  };
}

function fromPersisted(p: PersistedSubagent): RunningSubagent {
  return {
    id: p.id,
    name: p.name,
    task: p.task,
    agent: p.agent,
    blockId: p.blockId,
    layerId: p.layerId,
    startTime: p.startTime,
    sessionFile: p.sessionFile,
    launchScriptFile: p.launchScriptFile,
    exitCodeFile: p.exitCodeFile || undefined,
    pidFile: p.pidFile || undefined,
    activityFile: p.activityFile,
    cli: p.cli,
    sentinelFile: p.sentinelFile,
    interactive: p.interactive,
    entryCountBefore: p.entryCountBefore,
    resumedSessionId: p.resumedSessionId,
    statusState: createStatusState({ source: p.cli === "claude" ? "claude" : "pi", startTimeMs: p.startTime }),
  };
}

/** Write every running/failed subagent of the main session to disk. */
function persistSessionState(): void {
  if (!isMainSession() || !persistArtifactDir) return;
  const group: GroupState = groupContext?.group ?? createGroupState();
  writeSessionState(persistArtifactDir, {
    version: 1,
    group: { layerId: group.layerId, mode: group.mode, restoreBounds: group.restoreBounds },
    running: [...runningSubagents.values()].map(toPersisted),
    failed: [...failedSubagents.values()].map<PersistedFailed>((f) => ({ ...f })),
  });
}

// ── Result delivery ──

function deliverResult(
  pi: ExtensionAPI,
  running: Pick<RunningSubagent, "name" | "task" | "agent">,
  result: SubagentResult,
  opts: { triggerTurn: boolean },
): void {
  const presentation = resolveResultPresentation(result, running.name);
  pi.sendMessage(
    {
      customType: "subagent_result",
      content: presentation,
      display: true,
      details: {
        name: running.name,
        task: running.task,
        agent: running.agent,
        exitCode: result.exitCode,
        elapsed: result.elapsed,
        status: result.status,
        sessionFile: result.sessionFile,
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
        ...(result.claudeSessionId ? { claudeSessionId: result.claudeSessionId } : {}),
        ...(result.stats ? { stats: result.stats } : {}),
      },
    },
    { triggerTurn: opts.triggerTurn, deliverAs: "steer" },
  );
}

/** Start watching a running subagent in the background and deliver its result once. */
function startWatching(pi: ExtensionAPI, running: RunningSubagent, opts?: { triggerTurn?: boolean }): void {
  const watcherAbort = new AbortController();
  running.abortController = watcherAbort;
  startWidgetRefresh();
  startStatusRefresh(pi);
  ensureViewWatch();

  watchSubagent(running, watcherAbort.signal)
    .then((result) => {
      updateWidget(); // reflect removal from Map immediately
      if (!result) return; // detached: reload/exit, picked up again later
      deliverResult(pi, running, result, { triggerTurn: opts?.triggerTurn ?? true });
    })
    .catch((err) => {
      updateWidget();
      pi.sendMessage(
        {
          customType: "subagent_result",
          content: `Sub-agent "${running.name}" error: ${err?.message ?? String(err)}`,
          display: true,
          details: { name: running.name, task: running.task, error: err?.message },
        },
        { triggerTurn: opts?.triggerTurn ?? true, deliverAs: "steer" },
      );
    });
}

// ── View watcher: panes closed by hand ──

let viewWatch: RexEventStream | null = null;
let viewCheckTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Follow Rex view changes so a pane the user closes is noticed at once, even
 * when Rex holds the closed block for undo (rex wait only returns once it is
 * freed). Also forgets failed panes the user closed.
 */
function ensureViewWatch(): void {
  if (viewWatch || !process.env.REX_BLOCK) return;
  viewWatch = new RexEventStream(process.env.REX_BLOCK, (event) => {
    if (event.type !== "session_view_changed" && event.type !== "block_closed") return;
    scheduleViewCheck(300);
  });
  viewWatch.start();
  (globalThis as any)[VIEW_WATCH_KEY] = viewWatch;
}

function stopViewWatch(): void {
  viewWatch?.stop();
  viewWatch = null;
  if (viewCheckTimer) clearTimeout(viewCheckTimer);
  viewCheckTimer = null;
  (globalThis as any)[VIEW_WATCH_KEY] = null;
}

function scheduleViewCheck(delayMs: number): void {
  if (viewCheckTimer) clearTimeout(viewCheckTimer);
  viewCheckTimer = setTimeout(() => {
    viewCheckTimer = null;
    void checkViewForClosedPanes().catch(() => {});
  }, delayMs);
}

async function checkViewForClosedPanes(): Promise<void> {
  if (runningSubagents.size === 0 && failedSubagents.size === 0) {
    stopViewWatch();
    return;
  }
  const view = await getView(process.env.REX_BLOCK!);
  const placed = placedBlockIds(view);
  let recheck = false;
  for (const running of runningSubagents.values()) {
    if (placed.has(running.blockId)) {
      running.missingSince = undefined;
      continue;
    }
    // Require two consecutive checks so a block in the middle of being placed
    // is never mistaken for a closed one.
    if (running.missingSince === undefined) {
      running.missingSince = Date.now();
      recheck = true;
    } else {
      running.onClosedByHand?.();
    }
  }
  let failedChanged = false;
  for (const [name, f] of failedSubagents) {
    if (!placed.has(f.blockId)) {
      failedSubagents.delete(name);
      if (groupContext) forgetSubagentBlock(groupContext, f.blockId);
      failedChanged = true;
    }
  }
  if (failedChanged) {
    persistSessionState();
    updateWidget();
  }
  if (recheck) scheduleViewCheck(1000);
}

// ── Reattach after /reload or a pi restart ──

/**
 * Pick up the main session's subagents again: keep watching those still in
 * Rex, deliver results that arrived while pi was away (exactly once: the
 * entry leaves the state file before delivery), and report vanished ones as
 * lost. After /reload a result may trigger a turn; after a restart it is
 * shown without starting one.
 */
async function reattachSubagents(pi: ExtensionAPI, reason: string): Promise<void> {
  if (!persistArtifactDir) return;
  const state = readSessionState(persistArtifactDir);
  if (!state) return;
  const gctx = groupContext;
  if (gctx) gctx.group = { ...state.group };
  failedSubagents.clear();
  for (const f of state.failed) failedSubagents.set(f.name, f);

  const triggerAway = reason === "reload";
  const deliveries: Array<() => void> = [];

  for (const p of state.running) {
    if (runningSubagents.has(p.id)) continue;
    const running = fromPersisted(p);
    const exists = await blockExists(p.blockId).catch(() => null);
    const exitCode = readExitCodeFile(p.exitCodeFile);
    const alive = launchProcessAlive(p.pidFile);
    const decision = classifyReattach({ blockExists: exists, exitCode, processAlive: alive });

    if (decision === "watch") {
      runningSubagents.set(running.id, running);
      // Finished while away → follow the away rule; still running → normal delivery.
      startWatching(pi, running, { triggerTurn: exitCode !== null ? triggerAway : true });
      continue;
    }
    runningSubagents.set(running.id, running); // finishSubagent removes it
    const result = await finishSubagent(
      running,
      decision === "finished" ? { kind: "exited", exitCode: exitCode! } : { kind: "lost" },
    );
    deliveries.push(() => deliverResult(pi, running, result, { triggerTurn: triggerAway }));
  }

  persistSessionState();
  if (runningSubagents.size > 0 || failedSubagents.size > 0) {
    startWidgetRefresh();
    ensureViewWatch();
    scheduleViewCheck(500);
  }
  for (const deliver of deliveries) deliver();
}

const AskOptionSchema = Type.Object({
  label: Type.String({
    description:
      "The answer as the user will see it: 1-5 words. Add ' (Recommended)' at the end of the first option's label when you recommend it.",
  }),
  description: Type.Optional(
    Type.String({ description: "One short line: what choosing this means or its trade-off." }),
  ),
});

const AskUserQuestionParams = Type.Object({
  questions: Type.Array(
    Type.Object({
      question: Type.String({
        description: "The full question, with enough context to answer it without reading the conversation. End with '?'.",
      }),
      header: Type.String({
        description: "Very short label (1-3 words, max 12 characters) used as the picker title and tab, e.g. 'Storage'.",
      }),
      options: Type.Array(AskOptionSchema, {
        minItems: 2,
        maxItems: 4,
        description:
          "2-4 distinct answers, recommended first. Do NOT include an 'Other' option: the picker always adds one for a typed answer.",
      }),
      multiSelect: Type.Optional(
        Type.Boolean({ description: "Allow choosing several options (default false). Use only when the answers are not exclusive." }),
      ),
    }),
    { minItems: 1, maxItems: 4, description: "1-4 questions. Several questions are shown as tabs." },
  ),
  subagent: Type.Optional(
    Type.String({
      description:
        "Name of the subagent whose ask_question you are passing on. The user's answer is then delivered to it automatically, word for word.",
    }),
  ),
});

/** A tool with this name from another extension, if any (we then stay out of its way). */
function foreignAskUserTool(pi: ExtensionAPI): string | null {
  try {
    const tool = pi.getAllTools().find((t) => t.name === ASK_USER_TOOL);
    if (!tool) return null;
    const path = (tool as any).sourceInfo?.path ?? "";
    return path && resolve(path).startsWith(SUBAGENTS_DIR) ? null : path || "another extension";
  } catch {
    return null;
  }
}

function registerAskUserQuestion(pi: ExtensionAPI): void {
  // Subagents never get it, whatever their tool list: they ask the parent with ask_question.
  if (!isMainSession()) return;
  const conflict = foreignAskUserTool(pi);
  if (conflict) {
    pi.on("session_start", (_e, ctx) => {
      ctx.ui?.notify?.(
        `pi-rex-subagents: "${ASK_USER_TOOL}" is already provided by ${conflict}; the subagent question picker is disabled.`,
        "warning",
      );
    });
    return;
  }
  // Another extension loaded after this one could still take the name: report it.
  pi.on("session_start", (_e, ctx) => {
    const other = foreignAskUserTool(pi);
    if (other) {
      ctx.ui?.notify?.(`pi-rex-subagents: "${ASK_USER_TOOL}" is also registered by ${other}. Remove one of them.`, "warning");
    }
  });

  pi.registerTool({
    name: ASK_USER_TOOL,
    label: "Ask User",
    description:
      "Ask the user one to four multiple-choice questions in a picker (2-4 suggested answers each, plus an 'Other' field the picker adds for a typed answer). " +
      "Use it instead of asking the user in prose, but only for decisions that are really the user's and would change the work: " +
      "preferences, requirements or trade-offs you cannot settle from their instructions, the conversation or the code. " +
      "Never use it to ask 'should I continue?' or to confirm something you can decide yourself. " +
      "Put the recommended option first, with ' (Recommended)' at the end of its label. Never add an 'Other' option. " +
      "When passing on a subagent's ask_question, set `subagent` to its name: the answer is delivered to it automatically, so do not send it again. " +
      "If the user dismisses the picker, do not guess and do not ask again: end your turn and wait for their message.",
    promptSnippet:
      "Ask the user multiple-choice clarifying questions in a picker (instead of prose); pass on a subagent's question with `subagent` so the answer reaches it directly.",
    promptGuidelines: [
      "Use ask_user_question instead of asking the user a clarifying question in prose, and only for decisions that are really the user's and would change the work.",
      "Never use ask_user_question to ask 'should I continue?', for permission to proceed, or for anything the user's instructions, the conversation or the code already settle.",
      "In ask_user_question, put the recommended option first with ' (Recommended)' at the end of its label, and never include an 'Other' option (the picker adds it).",
      "When a subagent asks a question (subagent_question), answer it yourself with subagent_message if you can; otherwise call ask_user_question with `subagent` set, and do not relay the user's answer again.",
      "If ask_user_question reports that the user dismissed the question, do not guess an answer and do not ask again: end your turn.",
    ],
    parameters: AskUserQuestionParams,
    executionMode: "sequential",

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const subagent = params.subagent?.trim() || undefined;
      const outcome = await runAskUser(ctx, { questions: params.questions, subagent }, { signal });
      return askOutcomeResult(outcome, subagent);
    },

    renderCall(args, theme) {
      const qs = Array.isArray((args as any)?.questions) ? ((args as any).questions as any[]) : [];
      const asker = sanitizeText((args as any)?.subagent) || "pi";
      const headers = qs.map((q) => sanitizeText(q?.header)).filter(Boolean).join(", ");
      let text =
        theme.fg("accent", "? ") +
        theme.fg("toolTitle", theme.bold(`${asker} asks`)) +
        (headers ? theme.fg("dim", ` · ${headers}`) : "");
      if (qs.length === 1) {
        const first = firstLine(sanitizeText(qs[0]?.question, { multiline: true }));
        if (first) text += "\n" + theme.fg("muted", `  ${first}`);
      }
      return new Text(text, 0, 0);
    },

    renderResult(result, _opts, theme) {
      const d = result.details as (AskOutcome & { subagent?: string }) | undefined;
      if (!d || !(d as any).kind) {
        const first = result.content[0] as { text?: unknown } | undefined;
        return new Text(theme.fg("dim", typeof first?.text === "string" ? first.text : ""), 0, 0);
      }
      switch (d.kind) {
        case "answered": {
          const lines = d.answers.map(
            (a) =>
              theme.fg("success", "✓ ") +
              theme.fg("accent", `${a.header}: `) +
              theme.fg("text", answerSummary(a, { oneLine: true })),
          );
          if (d.subagent) {
            lines.push(
              d.delivered
                ? theme.fg("dim", `  → delivered to ${d.subagent}`)
                : theme.fg("warning", `  → not delivered to ${d.subagent}: ${d.deliveryError ?? "unknown error"}`),
            );
          }
          return new Text(lines.join("\n"), 0, 0);
        }
        case "dismissed":
          return new Text(
            theme.fg("warning", "✕ dismissed") +
              theme.fg("dim", d.subagent ? ` — ${d.subagent} is still waiting` : " — no answer"),
            0,
            0,
          );
        case "settled":
          return new Text(theme.fg("dim", `○ closed: ${d.reason}`), 0, 0);
        case "interrupted":
          return new Text(
            theme.fg("warning", `○ interrupted: ${d.reason}`) + (d.willReask ? theme.fg("dim", " — will ask again once") : ""),
            0,
            0,
          );
        case "unavailable":
          return new Text(theme.fg("warning", `○ unavailable: ${d.reason}`), 0, 0);
        default:
          return new Text(theme.fg("error", `✗ ${(d as any).reason ?? "error"}`), 0, 0);
      }
    },
  });

  // Notes for pickers asked again after an interruption (outside a tool call).
  pi.registerMessageRenderer("ask_user_answer", (message, _options, theme) => {
    const d = message.details as any;
    if (!d?.kind) return undefined;
    return {
      invalidate() {},
      render(width: number): string[] {
        const who = d.subagent ? `${d.subagent} asks` : "pi asks";
        const lines = [theme.fg("accent", "? ") + theme.fg("toolTitle", theme.bold(who)) + theme.fg("dim", " (asked again)")];
        if (d.kind === "answered") {
          for (const a of d.answers ?? []) {
            lines.push(theme.fg("success", "✓ ") + theme.fg("accent", `${a.header}: `) + answerSummary(a, { oneLine: true }));
          }
          lines.push(theme.fg(d.delivered ? "dim" : "warning", d.delivered ? `  → delivered to ${d.subagent}` : `  → not delivered: ${d.deliveryError ?? ""}`));
        } else if (d.kind === "dismissed") {
          lines.push(theme.fg("warning", "✕ dismissed"));
        } else {
          lines.push(theme.fg("dim", `○ ${d.reason ?? d.kind}`));
        }
        return ["", ...lines.map((l) => truncateToWidth(` ${l}`, width, "…"))];
      },
    };
  });
}

export const __test__ = {
  resetGroupContext() {
    groupContext = null;
    groupSessionId = null;
  },
  setLatestCtx(ctx: ExtensionContext | null) {
    latestCtx = ctx;
  },
  updateWidget,
  borderLine,
  renderSubagentWidgetLines,
  loadAgentDefaults,
  discoverAgentDefinitions,
  resolveEffectiveSessionMode,
  resolveLaunchBehavior,
  resolveEffectiveInteractive,
  buildSubagentToolAllowlist,
  applySandboxToParts,
  buildPiPromptArgs,
  buildLaunchScript,
  formatWidgetRightLabel,
  observeRunningSubagent,
  getToolExtensionPath,
  resolveToolExtensions,
  resolveRunningByName,
  uniqueRunningName,
  reservedNames,
  steerSubagent,
  handleSubagentSteer,
  resolveResultPresentation,
  resolveResumeLaunchBehavior,
  interpretExitSidecar,
  finishSubagent,
  runningSubagents,
  failedSubagents,
  formatElapsed,
  formatTokens,
  formatContextUsage,
  contextWindowFor,
  formatUsageSegments,
  widgetIcon,
  deliverPendingQuestion,
  formatSubagentQuestionMessage,
  runAskUser,
  askOutcomeResult,
  reaskInterruptedPickers,
  readPendingPickers,
  openPickers,
  setPersistArtifactDir(dir: string | null) {
    persistArtifactDir = dir;
  },
  setLatestPi(api: ExtensionAPI | null) {
    latestPi = api;
  },
  resetPickerChain() {
    pickerChain = Promise.resolve();
  },
};

export default function subagentsExtension(pi: ExtensionAPI) {
  latestPi = pi;
  // Capture the UI context for widget updates
  pi.on("session_start", (event, ctx) => {
    latestCtx = ctx;
    // pi runs multiple sessions in one process. A prior session's shutdown
    // aborts the shared module poll-abort controller; install a fresh one so
    // subagents spawned in this session aren't watched against a dead signal.
    // See https://github.com/HazAT/pi-interactive-subagents/issues/5
    const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
    if (!prevAbort || prevAbort.signal.aborted) {
      (globalThis as any)[POLL_ABORT_KEY] = new AbortController();
    }

    // Not in Rex: load normally; the tools explain how to set up Rex.
    if (!isRexAvailable()) return;
    const sessionId = ctx.sessionManager.getSessionId();
    getGroupContext(sessionId);
    if (!isMainSession()) return; // nested subagents don't reattach
    persistArtifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);
    void pruneOwnedBlocks(getStateDir()).catch(() => {});
    const reason = (event as any)?.reason ?? "startup";
    // Defer so pi finishes starting the session before results are delivered.
    setTimeout(() => {
      void reattachSubagents(pi, reason)
        .catch((err) => {
          latestCtx?.ui?.notify?.(`Subagents: could not reattach: ${err?.message ?? String(err)}`, "warning");
        })
        // A picker interrupted by a reload or restart is asked again, once.
        .then(() => reaskInterruptedPickers(pi));
    }, 0);
  });

  // A picker closed by an aborted tool call is asked again once pi is idle.
  pi.on("agent_settled", () => {
    if (isMainSession()) setTimeout(() => reaskInterruptedPickers(pi), 0);
  });

  // On shutdown the main session only stops watching: its subagents keep
  // running and are reattached by the next session_start (/reload, restart).
  // A subagent that itself exits still closes its own children, as before.
  pi.on("session_shutdown", async (_event, _ctx) => {
    if (widgetInterval) {
      clearInterval(widgetInterval);
      widgetInterval = null;
      (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
    }
    if (statusInterval) {
      clearInterval(statusInterval);
      statusInterval = null;
      (globalThis as any)[STATUS_INTERVAL_KEY] = null;
    }
    stopViewWatch();
    // Close open pickers first; their records stay so they are asked again once.
    for (const picker of openPickers.values()) picker.close("shutdown");

    if (isMainSession()) {
      persistSessionState();
      const moduleAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
      if (moduleAbort) moduleAbort.abort("detach");
      for (const agent of runningSubagents.values()) agent.abortController?.abort("detach");
      runningSubagents.clear();
      failedSubagents.clear();
      persistArtifactDir = null;
      return;
    }

    const children = [...runningSubagents.values()];
    const failedPanes = [...failedSubagents.values()];
    for (const agent of children) agent.abortController?.abort("detach");
    runningSubagents.clear();
    failedSubagents.clear();
    const gctx = groupContext;
    if (gctx) {
      const closes = [...children.map((c) => c.blockId), ...failedPanes.map((f) => f.blockId)].map((id) =>
        closeSubagentBlock(gctx, id).catch(() => {}),
      );
      await Promise.race([Promise.allSettled(closes), new Promise((r) => setTimeout(r, 5000))]);
    }
  });

  // The spawning tools are always registered here. Whether a child process can
  // actually see/use them is governed by the parent's `--tools` allowlist and
  // by which extensions are loaded into the child (default-deny --no-extensions
  // + explicit -e). See launchSubagent().

  // ── subagent tool ──
  pi.registerTool({
      name: "subagent",
      label: "Subagent",
      description:
        "Spawn a sub-agent in its own Rex pane (a floating layer beside this session). " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT call subagents_list or any other tool to 'check' status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      promptSnippet:
        "Spawn a sub-agent in its own Rex pane (a floating layer beside this session). " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT call subagents_list or any other tool to 'check' status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      parameters: SubagentParams,

      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        // Prevent self-spawning (e.g. planner spawning another planner)
        const currentAgent = process.env.PI_SUBAGENT_AGENT;
        if (params.agent && currentAgent && params.agent === currentAgent) {
          return {
            content: [
              {
                type: "text",
                text: `You are the ${currentAgent} agent — do not start another ${currentAgent}. You were spawned to do this work yourself. Complete the task directly.`,
              },
            ],
            details: { error: "self-spawn blocked" },
          };
        }

        // Strict whitelist at every depth. The caller's permitted set is:
        //   • a restricted subagent (PI_SUBAGENT_ALLOWED) → only its pinned agents;
        //   • a top-level session → every discoverable agent, i.e. exactly what
        //     `subagents_list` shows.
        // Every spawn must name an agent in that set. The lone exception is a
        // top-level `fork: true` clone, which has no role and inherits the
        // caller's own already-trusted toolset. Without this guard a missing or
        // unknown `agent` silently launches an unrestricted, full-toolset child.
        const permittedAgents = SUBAGENT_ALLOWLIST
          ? [...SUBAGENT_ALLOWLIST]
          : discoverAgentDefinitions().map((a) => a.name);
        const permittedSet = new Set(permittedAgents);
        const permittedList = permittedAgents.join(", ") || "(none)";

        if (!params.agent) {
          return {
            content: [
              {
                type: "text",
                text:
                  `You must specify which agent to spawn via the "agent" field. ` +
                  `Available agents: ${permittedList}.`,
              },
            ],
            details: { error: "agent required" },
          };
        } else if (!permittedSet.has(params.agent)) {
          return {
            content: [
              {
                type: "text",
                text:
                  `You may not spawn the "${params.agent}" agent — it is not ` +
                  `${SUBAGENT_ALLOWLIST ? "in your allowlist" : "a known agent"}. ` +
                  `Available agents: ${permittedList}.`,
              },
            ],
            details: {
              error: SUBAGENT_ALLOWLIST ? "agent not in allowlist" : "unknown agent",
            },
          };
        }

        // Validate prerequisites (need Rex + a session file to derive the
        // artifact dir that hosts this session's name registry).
        if (!isRexAvailable()) {
          return rexUnavailableResult();
        }

        if (!ctx.sessionManager.getSessionFile()) {
          return {
            content: [
              {
                type: "text",
                text: "Error: no session file. Start pi with a persistent session to use subagents.",
              },
            ],
            details: { error: "no session file" },
          };
        }

        // This spawner session's artifact dir hosts its persistent name
        // registry (artifacts/<parentSessionId>/subagent-registry.json).
        const parentArtifactDir = getArtifactDir(
          ctx.sessionManager.getSessionDir(),
          ctx.sessionManager.getSessionId(),
        );

        // Default the cosmetic pane label to the agent name when omitted,
        // disambiguating against running subagents, in-flight reservations, and
        // every name already in the registry — so names stay unique across the
        // whole session, running or finished. Reserve the chosen name
        // synchronously (before any await) so parallel spawns don't collide.
        let reservedName: string | null = null;
        if (!params.name?.trim()) {
          const registryNames = new Set(Object.keys(readNameRegistry(parentArtifactDir)));
          params.name = uniqueRunningName(params.agent, registryNames);
          reservedName = params.name;
          reservedNames.add(reservedName);
        }

        // A failed subagent with this name still has its pane open: a fresh
        // spawn under the same name replaces it.
        const stale = failedSubagents.get(params.name);
        if (stale) {
          failedSubagents.delete(params.name);
          await closeSubagentBlock(getGroupContext(ctx.sessionManager.getSessionId()), stale.blockId).catch(() => {});
        }

        // Launch the subagent (opens its Rex pane running the launch script).
        // Release the name reservation once it registers in runningSubagents
        // (or launch fails) — from then on uniqueRunningName tracks it.
        let running;
        try {
          running = await launchSubagent(params, ctx);
        } catch (err: any) {
          const message = err?.message ?? String(err);
          return {
            content: [{ type: "text", text: `Failed to start subagent "${params.name}": ${message}` }],
            details: { error: message, name: params.name },
          };
        } finally {
          if (reservedName) reservedNames.delete(reservedName);
        }

        // Persist name → session so subagent_message({ name }) can resume this
        // subagent after it finishes (and after a pi restart). Done at launch,
        // not completion, so the handle exists even if the parent dies mid-run.
        registerName(parentArtifactDir, running.name, {
          sessionFile: running.sessionFile,
          sessionId: getSessionId(running.sessionFile),
        });

        // Fire-and-forget: watch in the background (separate AbortController —
        // the tool's signal completes when we return) and deliver the result.
        startWatching(pi, running);

        // Return immediately
        return {
          content: [
            {
              type: "text",
              text:
                `Sub-agent "${params.name}" launched and is now running in the background. ` +
                `Do NOT generate or assume any results — you have no idea what the sub-agent will do or produce. ` +
                `The results will be delivered to you automatically as a steer message when the sub-agent finishes. ` +
                `Until then, move on to other work or tell the user you're waiting.`,
            },
          ],
          details: {
            id: running.id,
            name: params.name,
            task: params.task,
            agent: params.agent,
            sessionFile: running.sessionFile,
            launchScriptFile: running.launchScriptFile,
            status: "started",
          },
        };
      },

      renderCall(args, theme) {
        const partialArgs = args as Record<string, unknown>;
        const agentName =
          typeof partialArgs.agent === "string" && partialArgs.agent ? partialArgs.agent : "";
        const name =
          typeof partialArgs.name === "string" && partialArgs.name
            ? partialArgs.name
            : agentName || "(unnamed)";
        const task = typeof partialArgs.task === "string" ? partialArgs.task : "";
        // Only show the agent tag separately when a distinct cosmetic name was given.
        const agent =
          agentName && name !== agentName ? theme.fg("dim", ` (${agentName})`) : "";
        const cwdHint = typeof partialArgs.cwd === "string" && partialArgs.cwd
          ? theme.fg("dim", ` in ${partialArgs.cwd}`)
          : "";
        let text =
          "○ " +
          theme.fg("toolTitle", theme.bold(name)) +
          agent +
          cwdHint;

        // Show a one-line task preview. renderCall is called repeatedly as the
        // LLM generates tool arguments, so args.task grows token by token.
        // We keep it compact here — Ctrl+O on renderResult expands the full content.
        if (task) {
          const firstLine = task.split("\n").find((l: string) => l.trim()) ?? "";
          const preview = firstLine.length > 100 ? firstLine.slice(0, 100) + "…" : firstLine;
          if (preview) {
            text += "\n" + theme.fg("toolOutput", preview);
          }
          const totalLines = task.split("\n").length;
          if (totalLines > 1) {
            text += theme.fg("muted", ` (${totalLines} lines)`);
          }
        }

        return new Text(text, 0, 0);
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const name = details?.name ?? "(unnamed)";

        // "Started" result — tool returned immediately
        if (details?.status === "started") {
          return new Text(
            theme.fg("accent", "⟳") +
              " " +
              theme.fg("toolTitle", theme.bold(name)) +
              theme.fg("dim", " — started"),
            0,
            0,
          );
        }

        // Fallback (shouldn't happen)
        const first = result.content[0] as { text?: unknown } | undefined;
        const text = typeof first?.text === "string" ? first.text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },
    });

  // ── ask_user_question tool (main session only) ──
  registerAskUserQuestion(pi);

  // ── subagents_list tool ──
  pi.registerTool({
      name: "subagents_list",
      label: "List Subagents",
      description:
        "List all available subagent definitions. " +
        "Scans project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
        "Project-local agents override global ones with the same name.",
      promptSnippet:
        "List all available subagent definitions. " +
        "Scans project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
        "Project-local agents override global ones with the same name.",
      parameters: Type.Object({}),

      async execute() {
        const list = discoverAgentDefinitions().filter((agent) => !agent.disableModelInvocation);

        if (list.length === 0) {
          return {
            content: [{ type: "text", text: "No subagent definitions found." }],
            details: { agents: [] },
          };
        }

        const lines = list.map((a) => {
          const badge = a.source === "project" ? " (project)" : "";
          const desc = a.description ? ` — ${a.description}` : "";
          const model = a.model ? ` [${a.model}]` : "";
          return `• ${a.name}${badge}${model}${desc}`;
        });

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: { agents: list },
        };
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const agents = details?.agents ?? [];
        if (agents.length === 0) {
          return new Text(theme.fg("dim", "No subagent definitions found."), 0, 0);
        }
        const lines = agents.map((a: any) => {
          const badge = a.source === "project" ? theme.fg("accent", " (project)") : "";
          const desc = a.description ? theme.fg("dim", ` — ${a.description}`) : "";
          const model = a.model ? theme.fg("dim", ` [${a.model}]`) : "";
          return `  ${theme.fg("toolTitle", theme.bold(a.name))}${badge}${model}${desc}`;
        });
        return new Text(lines.join("\n"), 0, 0);
      },
    });



  // ── subagent_message tool ──
  pi.registerTool({
      name: "subagent_message",
      label: "Message Subagent",
      description:
        "Send a message to a subagent by name. Names are unique within your session and persist after a subagent finishes, " +
        "so the SAME name works whether the subagent is running or finished: if it is still running, your message steers its live session; " +
        "if it has finished, your message resumes that session and continues it. " +
        "`name` and `message` are both required. " +
        "Steering a running subagent returns immediately with a local acknowledgement and does NOT, by itself, emit a new result. " +
        "Resuming is a fire-and-forget async call: when the resumed sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up. " +
        "DO NOT poll, sleep, tail logs, or read session files to detect completion — the harness handles delivery. " +
        "DO NOT fabricate or assume results. After calling, either end your turn or work on other independent tasks.",
      promptSnippet:
        "Message a subagent by name: steers it if running, resumes it if finished (same name either way). " +
        "`name` and `message` are required. Steering returns immediately; resuming delivers its result later as a steer message. " +
        "Do not poll or fabricate results.",
      parameters: Type.Object({
        name: Type.String({
          description:
            "Exact display name of the subagent. Steers it if it is still running; resumes its session if it has finished.",
        }),
        message: Type.String({
          description:
            "The message to deliver: a follow-up instruction for a running subagent, or the next task for a resumed session.",
        }),
      }),

      renderCall(args, theme) {
        const target = args.name ?? "(unknown)";
        return new Text(
          "○ " + theme.fg("toolTitle", theme.bold(target)) + theme.fg("dim", " — message"),
          0,
          0,
        );
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;

        if (details?.status === "steered") {
          return new Text(
            theme.fg("success", "✓") +
              " " +
              theme.fg("toolTitle", theme.bold(details.name ?? "subagent")) +
              theme.fg("dim", " — message delivered"),
            0,
            0,
          );
        }

        if (details?.status === "started") {
          return new Text(
            theme.fg("accent", "⟳") +
              " " +
              theme.fg("toolTitle", theme.bold(details.name ?? "Resume")) +
              theme.fg("dim", " — resumed"),
            0,
            0,
          );
        }

        // Fallback / error
        const first = result.content[0] as { text?: unknown } | undefined;
        const text = typeof first?.text === "string" ? first.text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },

      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const requestedName = params.name?.trim();
        if (!requestedName) {
          const err = "Provide the subagent's `name` to steer (if running) or resume (if finished).";
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        if (!isRexAvailable()) {
          return rexUnavailableResult();
        }

        // ── Steer a running subagent ──
        // A name that matches a currently-running subagent always steers it.
        const runningMatch = Array.from(runningSubagents.values()).find((r) => r.name === requestedName);
        if (runningMatch) {
          return handleSubagentSteer({ name: requestedName, message: params.message });
        }

        // ── Resume a finished session by name ──
        const message = params.message;
        const name = requestedName; // identity preservation: the resumed run reclaims its name
        const { autoExit, interactive } = resolveResumeLaunchBehavior();
        const startTime = Date.now();
        const id = Math.random().toString(16).slice(2, 10);

        // Resolve the name to its session file via this session's registry.
        const parentArtifactDir = getArtifactDir(
          ctx.sessionManager.getSessionDir(),
          ctx.sessionManager.getSessionId(),
        );
        const entry = resolveNameInRegistry(parentArtifactDir, requestedName);
        if (!entry) {
          const known = Object.keys(readNameRegistry(parentArtifactDir));
          const err =
            `No subagent named "${requestedName}" in this session. ` +
            (known.length > 0
              ? `Known subagents: ${known.join(", ")}.`
              : "No subagents have been spawned in this session yet.");
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        const sessionPath = entry.sessionFile;
        if (!sessionPath || !existsSync(sessionPath)) {
          const err =
            `Subagent "${requestedName}" is registered but its session file is gone ` +
            `(${sessionPath}). It cannot be resumed. Spawn a fresh subagent instead.`;
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        // Guard: never resume a session that is still running — two processes
        // mutating the same .jsonl corrupts it. Steer it by name instead.
        for (const r of runningSubagents.values()) {
          if (resolve(r.sessionFile) === resolve(sessionPath)) {
            const err = `Subagent "${requestedName}" is still running as "${r.name}". Your message will steer it; resending as a steer.`;
            return handleSubagentSteer({ name: r.name, message: params.message });
          }
        }

        // Reconstruct the sandbox from the snapshot written at spawn time.
        // Without it we cannot safely resume: relaunching bare would load every
        // global extension + the full toolset. Refuse rather than escalate.
        const loadout = readSubagentLoadout(sessionPath);
        if (!loadout) {
          const err =
            `Cannot safely resume "${requestedName}": no sandbox snapshot found for this session ` +
            `(it predates sandboxed resume, or its .loadout.json sidecar was removed). ` +
            `Resuming would relaunch with all global extensions and the full toolset, so this is refused. ` +
            `Re-run the task as a fresh subagent instead.`;
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        const resumedSessionId = entry.sessionId ?? getSessionId(sessionPath) ?? requestedName;

        // Record entry count before resuming so we can extract new messages.
        // Count lines cheaply (no per-line JSON.parse) so resuming a large
        // transcript doesn't block the UI.
        const entryCountBefore = countSessionEntryLines(sessionPath);

        const sessionId = ctx.sessionManager.getSessionId();
        const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);
        const gctx = getGroupContext(sessionId);

        // Build pi resume command (raw argv; quoted when the script is written).
        const parts = [resolveExecutable("pi"), "--session", sessionPath];
        // Load subagent-done extension so the agent can self-terminate if needed
        parts.push("-e", join(SUBAGENTS_DIR, "subagent-done.ts"));

        // Replay the model, identity, and default-deny tool/extension sandbox.
        try {
          applySandboxToParts(parts, loadout, { artifactDir, name });
        } catch (err: any) {
          const msg = err?.message ?? String(err);
          return { content: [{ type: "text" as const, text: msg }], details: { error: msg } };
        }

        const activityFile = getSubagentActivityFile(artifactDir, id);
        mkdirSync(dirname(activityFile), { recursive: true });

        let resumeMsgFile: string | undefined;
        if (params.message) {
          const msgTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
          resumeMsgFile = join(artifactDir, "subagent-resume", `${safeFileName(name, "resume")}-${msgTimestamp}.md`);
          mkdirSync(dirname(resumeMsgFile), { recursive: true });
          writeFileSync(resumeMsgFile, message, "utf8");
          parts.push(`@${resumeMsgFile}`);
        }

        // Replay the snapshot's config dir + spawn whitelist so the resumed
        // process resolves the same agents/extensions and keeps the same
        // nested-spawn restriction it originally ran with.
        const env: Record<string, string> = {};
        const resumeAgentDir = loadout.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? null;
        if (resumeAgentDir) env.PI_CODING_AGENT_DIR = resumeAgentDir;
        if (loadout.spawnable && loadout.spawnable.length > 0) env.PI_SUBAGENT_ALLOWED = loadout.spawnable.join(",");
        if (loadout.agent) env.PI_SUBAGENT_AGENT = loadout.agent;
        env.PI_SUBAGENT_NAME = name;
        env.PI_SUBAGENT_SESSION = sessionPath;
        env.PI_SUBAGENT_ID = id;
        env.PI_SUBAGENT_ACTIVITY_FILE = activityFile;
        if (autoExit) env.PI_SUBAGENT_AUTO_EXIT = "1";
        Object.assign(env, groupEnv(sessionId));

        const { exitCodeFile, pidFile } = runSidecars(artifactDir, id);
        const launchScriptFile = join(
          artifactDir,
          "subagent-scripts",
          `${safeFileName(name, "resume")}-resume-${Date.now()}.sh`,
        );
        const script = buildLaunchScript({
          header: [
            `Subagent resume script for ${name}`,
            `Generated: ${new Date().toISOString()}`,
            `Session: ${sessionPath}`,
            ...(resumeMsgFile ? [`Resume message file: ${resumeMsgFile}`] : []),
          ],
          env,
          path: process.env.PATH,
          // Resume in the subagent's original cwd so its tools operate where they did before.
          cwd: loadout.cwd ?? ctx.cwd,
          argv: parts,
          exitCodeFile,
          pidFile,
        });

        // Resuming a failed subagent replaces its old (kept-open) pane.
        const stale = failedSubagents.get(name);
        if (stale) {
          failedSubagents.delete(name);
          await closeSubagentBlock(gctx, stale.blockId).catch(() => {});
        }

        let block: { blockId: string; layerId: string | null };
        try {
          block = await openSubagentBlock({ sessionId, name, scriptFile: launchScriptFile, script, cwd: loadout.cwd ?? ctx.cwd });
        } catch (err: any) {
          const msg = `Failed to open a Rex pane to resume "${name}": ${err?.message ?? String(err)}`;
          return { content: [{ type: "text" as const, text: msg }], details: { error: msg } };
        }

        // Register as a running subagent for widget tracking
        const running: RunningSubagent = {
          id,
          name,
          task: message,
          agent: loadout.agent ?? undefined,
          blockId: block.blockId,
          layerId: block.layerId,
          startTime,
          sessionFile: sessionPath,
          launchScriptFile,
          exitCodeFile,
          pidFile,
          activityFile,
          interactive,
          entryCountBefore,
          resumedSessionId,
          statusState: createStatusState({
            source: "pi",
            startTimeMs: startTime,
          }),
        };
        runningSubagents.set(id, running);
        persistSessionState();

        // Fire-and-forget watcher; the result is steered back when it ends.
        startWatching(pi, running);

        return {
          content: [{ type: "text", text: `Session "${name}" resumed.` }],
          details: {
            id,
            name,
            sessionId: resumedSessionId,
            sessionFile: sessionPath,
            launchScriptFile,
            status: "started",
          },
        };
      },
    });

  // ── Rex view commands ──

  const VIEW_ACTIONS: ViewAction[] = ["minimize", "restore", "enlarge", "dock", "float"];

  pi.registerCommand("subagents-view", {
    description: "Arrange subagent panes: /subagents-view minimize|restore|enlarge|dock|float",
    getArgumentCompletions: (prefix: string) => {
      const items = VIEW_ACTIONS.filter((a) => a.startsWith(prefix.trim())).map((a) => ({ value: a, label: a }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      const action = args.trim() as ViewAction;
      if (!VIEW_ACTIONS.includes(action)) {
        ctx.ui.notify(`Usage: /subagents-view ${VIEW_ACTIONS.join("|")}`, "warning");
        return;
      }
      const gctx = commandGroupContext(ctx);
      if (!gctx) return;
      try {
        const message = await applyViewAction(gctx, action);
        persistSessionState();
        ctx.ui.notify(message, "info");
      } catch (err: any) {
        ctx.ui.notify(`/subagents-view ${action} failed: ${err?.message ?? String(err)}`, "error");
      }
    },
  });

  /** Move keyboard focus into the Subagents box. */
  function focusWidget(ctx: ExtensionContext): void {
    if (runningSubagents.size === 0 && failedSubagents.size === 0) {
      ctx.ui.notify("No subagent panes are open.", "info");
      return;
    }
    if (!widget) updateWidget();
    if (widget) widget.focus();
    else ctx.ui.notify("Usage: /subagent-focus <name>", "warning");
  }

  pi.registerShortcut(FOCUS_SHORTCUT, {
    description: "Select a subagent in the Subagents box",
    handler: focusWidget,
  });

  pi.registerCommand("subagent-focus", {
    description: "Focus a subagent's pane (restores the layer if minimized): /subagent-focus [name], no name selects in the Subagents box",
    getArgumentCompletions: (prefix: string) => {
      const names = [
        ...[...runningSubagents.values()].map((r) => r.name),
        ...[...failedSubagents.keys()],
      ];
      const items = [...new Set(names)]
        .filter((n) => n.startsWith(prefix.trim()))
        .map((n) => ({ value: n, label: n, description: failedSubagents.has(n) ? "failed" : "running" }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      const name = args.trim();
      if (name) await focusSubagentByName(name, ctx);
      else focusWidget(ctx);
    },
  });

  pi.registerCommand("subagents-clear", {
    description: "Close the panes of failed subagents",
    handler: async (_args, ctx) => {
      if (failedSubagents.size === 0) {
        ctx.ui.notify("No failed subagent panes to clear.", "info");
        return;
      }
      const gctx = commandGroupContext(ctx);
      if (!gctx) return;
      const failed = [...failedSubagents.values()];
      failedSubagents.clear();
      await Promise.allSettled(failed.map((f) => closeSubagentBlock(gctx, f.blockId)));
      persistSessionState();
      updateWidget();
      ctx.ui.notify(`Closed ${failed.length} failed subagent pane${failed.length === 1 ? "" : "s"}.`, "info");
    },
  });

  // /subagent command — spawn a subagent by name
  pi.registerCommand("subagent", {
    description: "Spawn a subagent: /subagent <agent> <task>",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed) {
        ctx.ui.notify("Usage: /subagent <agent> [task]", "warning");
        return;
      }

      const spaceIdx = trimmed.indexOf(" ");
      const agentName = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
      const task = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

      const defs = loadAgentDefaults(agentName);
      if (!defs) {
        ctx.ui.notify(
          `Agent "${agentName}" not found in ~/.pi/agent/agents/ or .pi/agents/`,
          "error",
        );
        return;
      }

      const taskText = task || `You are the ${agentName} agent. Wait for instructions.`;
      const displayName = agentName[0].toUpperCase() + agentName.slice(1);
      const toolCall = `Use subagent with agent: "${agentName}", name: "${displayName}", task: ${JSON.stringify(taskText)}`;
      pi.sendUserMessage(toolCall);
    },
  });

  // ── subagent_result message renderer ──
  pi.registerMessageRenderer("subagent_result", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      invalidate() {},
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const exitCode = details.exitCode ?? 0;
        const errorMessage = typeof details.errorMessage === "string" ? details.errorMessage : "";
        const failed = exitCode !== 0 || !!errorMessage;
        const elapsed = details.elapsed != null ? formatElapsed(details.elapsed) : "?";
        const bgFn = failed
          ? (text: string) => theme.bg("toolErrorBg", text)
          : (text: string) => theme.bg("toolSuccessBg", text);
        const stats = (details.stats ?? null) as SessionStats | null;
        const icon = failed
          ? theme.fg("error", "✗")
          : theme.fg("success", "✓");
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const modelTag = stats?.model ? theme.fg("dim", ` (${stats.model})`) : "";
        const titleSegment = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag}${modelTag} ${theme.fg("dim", "—")} `;

        // Success: icon already conveys "completed", so show "N tools · duration"
        // like the in-process extension. Failure: surface the failure reason.
        let header: string;
        if (failed) {
          const reason =
            details.status === "cancelled"
              ? "cancelled (pane closed)"
              : details.status === "lost"
                ? "lost (pane gone)"
                : errorMessage
                  ? "failed (provider/agent error)"
                  : `failed (exit ${exitCode})`;
          header = `${titleSegment}${theme.fg("error", reason)} ${theme.fg("dim", `· ${elapsed}`)}`;
        } else {
          const toolPart = stats ? `${stats.toolCount} tools · ${elapsed}` : elapsed;
          header = `${titleSegment}${theme.fg("dim", toolPart)}`;
        }

        // Usage line: ↑in ↓out R… W… $cost · context-gauge (color-coded by %).
        let usageLine: string | null = null;
        if (stats) {
          const segs = formatUsageSegments(stats).map((s) => theme.fg("dim", s));
          if (stats.contextTokens > 0) {
            const window = contextWindowFor(stats.model);
            const ctxStr = formatContextUsage(stats.contextTokens, window);
            const pct = window ? (stats.contextTokens / window) * 100 : 0;
            const coloredCtx =
              pct > 90 ? theme.fg("error", ctxStr) : pct > 70 ? theme.fg("warning", ctxStr) : theme.fg("dim", ctxStr);
            segs.push(coloredCtx);
          }
          if (segs.length > 0) usageLine = segs.join(theme.fg("dim", " "));
        }

        const rawContent = typeof message.content === "string" ? message.content : "";

        // Clean summary (remove follow-up ref and leading label for display)
        const summary = rawContent
          .replace(/\n\nFollow up with subagent_message[\s\S]+$/, "")
          .replace(`Sub-agent "${name}" completed (${elapsed}).\n\n`, "")
          .replace(`Sub-agent "${name}" failed (exit code ${exitCode}).\n\n`, "")
          .replace(/^Sub-agent "[^"]*" was (cancelled|lost)[^\n]*\n\n/, "")
          .replace(
            new RegExp(
              `^Sub-agent "${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" failed after ${elapsed} \\(provider/agent error — auto-retry exhausted\\)\\.\\n\\n`,
            ),
            "",
          );

        // Build content for the box
        const contentLines = [header];
        if (usageLine) contentLines.push(usageLine);

        if (options.expanded) {
          // Full view: complete summary + session info
          if (summary) {
            for (const line of summary.split("\n")) {
              contentLines.push(line.slice(0, width - 6));
            }
          }
          if (details.name || details.sessionFile) {
            contentLines.push("");
            if (details.name) {
              contentLines.push(
                theme.fg(
                  "dim",
                  `Follow up:  subagent_message({ name: "${details.name}", message: "…" })`,
                ),
              );
            }
            if (details.sessionFile) {
              contentLines.push(theme.fg("muted", `Session file: ${details.sessionFile}`));
            }
          }
        } else {
          // Collapsed: preview + expand hint
          if (summary) {
            const previewLines = summary.split("\n").slice(0, 5);
            for (const line of previewLines) {
              contentLines.push(theme.fg("dim", line.slice(0, width - 6)));
            }
            const totalLines = summary.split("\n").length;
            if (totalLines > 5) {
              contentLines.push(theme.fg("muted", `… ${totalLines - 5} more lines`));
            }
          }
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        // Render via Box for background + padding, with blank line above for separation
        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_status message renderer ──
  pi.registerMessageRenderer("subagent_status", (message, options, theme) => {
    const details = message.details as any;
    const lines = Array.isArray(details?.lines) ? details.lines : [];
    const overflow = typeof details?.overflow === "number" ? details.overflow : 0;
    if (lines.length === 0 && overflow === 0) return undefined;

    return {
      invalidate() {},
      render(width: number): string[] {
        const lineWidth = Math.max(0, width - 6);
        const contentLines = [
          `${theme.fg("accent", "•")} ${theme.fg("toolTitle", theme.bold("Subagent status"))}`,
          ...lines.map((line: string) => theme.fg("dim", truncateToWidth(line, lineWidth))),
        ];

        if (overflow > 0) {
          contentLines.push(theme.fg("muted", `+${overflow} more running.`));
        }
        if (!options.expanded) {
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_question message renderer ──
  pi.registerMessageRenderer("subagent_question", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      invalidate() {},
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const bgFn = (text: string) => theme.bg("toolSuccessBg", text);

        const icon = theme.fg("accent", "?");
        const header = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", "— asks a question")}`;

        const contentLines = [header];

        const question = sanitizeText(details.question, { multiline: true });
        const opts: { label: string; description?: string }[] = Array.isArray(details.options)
          ? details.options
          : [];
        const lineWidth = Math.max(1, width - 6);
        if (options.expanded) {
          contentLines.push("");
          contentLines.push(question);
          if (opts.length > 0) {
            contentLines.push("");
            opts.forEach((o, i) => {
              const label = sanitizeText(o?.label);
              const desc = sanitizeText(o?.description);
              contentLines.push(`${theme.fg("accent", `${i + 1}.`)} ${label}${desc ? theme.fg("dim", ` — ${desc}`) : ""}`);
            });
          }
          contentLines.push("");
          contentLines.push(
            theme.fg(
              "dim",
              `Answer: subagent_message({ name: "${name}", … }) if settled, else ask_user_question({ subagent: "${name}", … })`,
            ),
          );
        } else {
          contentLines.push(theme.fg("dim", truncateToWidth(firstLine(question), lineWidth, "…")));
          if (opts.length > 0) {
            const list = opts.map((o, i) => `${i + 1}. ${sanitizeText(o?.label)}`).join("  ");
            contentLines.push(theme.fg("muted", truncateToWidth(list, lineWidth, "…")));
          }
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

}
