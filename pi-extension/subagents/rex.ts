/**
 * Rex surface layer — the only terminal this extension supports.
 *
 * Every call to Rex goes through this file, via the `rex` CLI with argument
 * arrays (never shell strings) and async child processes. index.ts works in
 * terms of "subagent blocks" and a "group" (one floating layer per main pi
 * session, or a docked group in the tiled layout); this file maps that onto
 * Rex sessions, windows, layers, splits and blocks.
 *
 * Blocks are always tracked by their full ID. Labels are cosmetic.
 * See docs/rex-notes.md for the request/response shapes this relies on.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Bounds, LayoutDirection } from "./config.ts";
import { withFileLock, type OwnedBlockRecord, listOwnedBlocks, registerOwnedBlock, unregisterOwnedBlock } from "./state.ts";

export const TERMINAL_FLAVOR = "com.superlogical.terminal.shell";

// ── Runner (swappable for tests) ─────────────────────────────────────────────

export interface RexResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type RexRunner = (args: string[], opts?: { timeoutMs?: number }) => Promise<RexResult>;

/** Path to the rex binary: Rex puts it in REX_BIN_DIR; fall back to PATH. */
export function rexBinary(): string {
  const dir = process.env.REX_BIN_DIR;
  if (dir) {
    const candidate = join(dir, "rex");
    if (existsSync(candidate)) return candidate;
  }
  return "rex";
}

const defaultRunner: RexRunner = (args, opts) =>
  new Promise((resolve) => {
    execFile(
      rexBinary(),
      args,
      { timeout: opts?.timeoutMs ?? 20_000, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        const code = error ? (typeof (error as any).code === "number" ? (error as any).code : 1) : 0;
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? (error?.message ?? "")) });
      },
    );
  });

let runner: RexRunner = defaultRunner;

/** Test hook: replace the rex runner. Returns a restore function. */
export function __setRexRunner(next: RexRunner): () => void {
  const prev = runner;
  runner = next;
  return () => {
    runner = prev;
  };
}

export class RexError extends Error {
  readonly code: number;
  readonly stderr: string;
  constructor(message: string, code: number, stderr: string) {
    super(message);
    this.code = code;
    this.stderr = stderr;
  }
}

async function rex(args: string[], opts?: { timeoutMs?: number }): Promise<RexResult> {
  return runner(args, opts);
}

function cleanStderr(stderr: string): string {
  return stderr.replace(/^Error:\s*/m, "").trim();
}

/** `rex api call -s <target> <method> <json>`; throws RexError on failure. */
export async function apiCall<T = any>(target: string, method: string, params: Record<string, unknown>): Promise<T> {
  const r = await rex(["api", "call", "-s", target, method, JSON.stringify(params)]);
  if (r.code !== 0) {
    throw new RexError(`rex ${method} failed: ${cleanStderr(r.stderr) || `exit ${r.code}`}`, r.code, r.stderr);
  }
  const out = r.stdout.trim();
  return (out ? JSON.parse(out) : null) as T;
}

// ── Availability ─────────────────────────────────────────────────────────────

let binaryChecked: boolean | null = null;

function hasRexBinary(): boolean {
  if (binaryChecked !== null) return binaryChecked;
  const bin = rexBinary();
  if (bin !== "rex") return (binaryChecked = true);
  const path = process.env.PATH ?? "";
  binaryChecked = path.split(":").some((dir) => dir && existsSync(join(dir, "rex")));
  return binaryChecked;
}

/** True when this pi runs inside a Rex terminal and the rex CLI is reachable. */
export function isRexAvailable(): boolean {
  return !!process.env.REX_BLOCK && hasRexBinary();
}

export function rexSetupHint(): string {
  if (!process.env.REX_BLOCK) {
    return "Subagents run in Rex panes, but this pi is not running inside a Rex terminal (REX_BLOCK is not set). " +
      "Start pi from a Rex pane (https://www.superlogical.com/rex) and try again.";
  }
  return "Subagents run in Rex panes, but the `rex` CLI was not found (checked $REX_BIN_DIR and PATH). " +
    "Make sure the Rex server is installed and `rex whoami` works in this terminal.";
}

// ── Session view model ──────────────────────────────────────────────────────

export interface LayoutNode {
  rect?: number[];
  block_id?: string;
  split?: {
    split_id: string;
    direction: "horizontal" | "vertical";
    ratio: number;
    before: LayoutNode;
    after: LayoutNode;
  };
}

export interface ViewLayer {
  layer_id: string;
  kind: "tiled" | "floating" | string;
  bounds?: number[];
  state?: "minimized" | "normal" | null;
  layout?: LayoutNode | null;
  blocks?: Array<{ block_id: string; label?: string }>;
}

export interface ViewWindow {
  window_id: string;
  focused_block_id?: string | null;
  layers: ViewLayer[];
}

export interface SessionView {
  revision: number;
  session_id: string;
  active_window_id?: string | null;
  windows: ViewWindow[];
}

export async function getView(target: string): Promise<SessionView> {
  return apiCall<SessionView>(target, "session.view", {});
}

export function layoutLeaves(node: LayoutNode | null | undefined): string[] {
  if (!node) return [];
  if (node.block_id) return [node.block_id];
  if (node.split) return [...layoutLeaves(node.split.before), ...layoutLeaves(node.split.after)];
  return [];
}

export interface BlockLocation {
  window: ViewWindow;
  layer: ViewLayer;
}

export function findBlock(view: SessionView, blockId: string): BlockLocation | null {
  for (const window of view.windows ?? []) {
    for (const layer of window.layers ?? []) {
      if (layoutLeaves(layer.layout).includes(blockId) || layer.blocks?.some((b) => b.block_id === blockId)) {
        return { window, layer };
      }
    }
  }
  return null;
}

export function findLayer(view: SessionView, layerId: string): { window: ViewWindow; layer: ViewLayer } | null {
  for (const window of view.windows ?? []) {
    for (const layer of window.layers ?? []) {
      if (layer.layer_id === layerId) return { window, layer };
    }
  }
  return null;
}

/** All block IDs visible in some window. */
export function placedBlockIds(view: SessionView): Set<string> {
  const ids = new Set<string>();
  for (const w of view.windows ?? []) for (const l of w.layers ?? []) for (const id of layoutLeaves(l.layout)) ids.add(id);
  return ids;
}

/** ID to anchor a new split on so it spans the whole layer: the top split, or the lone block. */
export function layerRootAnchor(layer: ViewLayer): string | null {
  const root = layer.layout;
  if (!root) return null;
  if (root.split) return root.split.split_id;
  return root.block_id ?? null;
}

function nodeId(node: LayoutNode): string | null {
  return node.split?.split_id ?? node.block_id ?? null;
}

/**
 * The largest subtree that contains `blockId` and whose leaves are all in
 * `owned`. Used to anchor a docked group or a nested spawn without touching
 * blocks this extension doesn't own.
 */
export function ownedSubtreeRoot(
  root: LayoutNode | null | undefined,
  blockId: string,
  owned: Set<string>,
): LayoutNode | null {
  if (!root) return null;
  // Path from root to the block.
  const path: LayoutNode[] = [];
  const walk = (node: LayoutNode): boolean => {
    path.push(node);
    if (node.block_id === blockId) return true;
    if (node.split && (walk(node.split.before) || walk(node.split.after))) return true;
    path.pop();
    return false;
  };
  if (!walk(root)) return null;
  for (const node of path) {
    const leaves = layoutLeaves(node);
    if (leaves.length > 0 && leaves.every((id) => owned.has(id))) return node;
  }
  return null;
}

export interface EvenOp {
  direction: "horizontal" | "vertical";
  before_block_id: string;
  after_block_id: string;
  ratio: number;
  current: number;
}

/**
 * resize_pane calls that even out every maximal subtree made only of `owned`
 * blocks: each split gets `leaves(before) / leaves(split)`, so N blocks
 * arranged by successive splits end up the same size. Splits that contain
 * any block we don't own (the main pi pane, a user's pane) are left alone.
 */
export function computeEvenOps(root: LayoutNode | null | undefined, owned: Set<string>): EvenOp[] {
  const ops: EvenOp[] = [];
  const evenAll = (node: LayoutNode) => {
    if (!node.split) return;
    const before = layoutLeaves(node.split.before);
    const after = layoutLeaves(node.split.after);
    ops.push({
      direction: node.split.direction,
      before_block_id: before[before.length - 1],
      after_block_id: after[0],
      ratio: before.length / (before.length + after.length),
      current: node.split.ratio,
    });
    evenAll(node.split.before);
    evenAll(node.split.after);
  };
  const visit = (node: LayoutNode) => {
    const leaves = layoutLeaves(node);
    if (leaves.length === 0) return;
    if (leaves.every((id) => owned.has(id))) {
      evenAll(node);
      return;
    }
    if (node.split) {
      visit(node.split.before);
      visit(node.split.after);
    }
  };
  if (root) visit(root);
  return ops;
}

// ── Block primitives ────────────────────────────────────────────────────────

export interface BlockSpec {
  /** Display label (the subagent's name). */
  label: string;
  /** Program and arguments, e.g. ["/bin/bash", "/path/launch.sh"]. */
  command: string[];
  cwd?: string;
  /** Read the user's interactive shell files before running command. */
  interactive?: boolean;
}

/** Labels: ≤128 chars, no control characters (Rex rejects both). */
export function sanitizeLabel(label: string): string {
  const clean = label.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  return (clean || "subagent").slice(0, 128);
}

export function blockLayout(spec: BlockSpec): Record<string, unknown> {
  const options: Record<string, unknown> = {
    command: spec.command,
    // Keep the pane after the program exits: on success the extension closes it,
    // on failure it stays so the user can read it.
    exit: { on_completion: false },
  };
  if (spec.cwd) options.cwd = spec.cwd;
  if (spec.interactive) options.interactive = true;
  return { block: { flavor: TERMINAL_FLAVOR, label: sanitizeLabel(spec.label), options } };
}

export async function createLayer(params: {
  target: string;
  windowId: string;
  bounds: Bounds;
  spec: BlockSpec;
}): Promise<{ layerId: string; blockId: string }> {
  const r = await apiCall<{ layer_id: string; block_ids: string[] }>(params.target, "session.new_layer", {
    window_id: params.windowId,
    bounds: params.bounds,
    focus: false,
    layout: blockLayout(params.spec),
  });
  return { layerId: r.layer_id, blockId: r.block_ids[0] };
}

export async function createSplit(params: {
  target: string;
  anchorId: string;
  direction: "horizontal" | "vertical";
  side?: "before" | "after";
  ratio?: number;
  spec: BlockSpec;
}): Promise<{ blockId: string }> {
  const req: Record<string, unknown> = {
    anchor_id: params.anchorId,
    direction: params.direction,
    side: params.side ?? "after",
    focus: false,
    layout: blockLayout(params.spec),
  };
  if (params.ratio) req.ratio = params.ratio;
  const r = await apiCall<{ block_ids: string[] }>(params.target, "session.new_split", req);
  return { blockId: r.block_ids[0] };
}

/** Close a block. Resolves even if it is already gone. */
export async function closeBlock(blockId: string): Promise<void> {
  try {
    await apiCall(blockId, "block.close", { block_id: blockId });
  } catch (error) {
    if (error instanceof RexError && /not.?found|no such/i.test(error.stderr + error.message)) return;
    throw error;
  }
}

export async function blockExists(blockId: string): Promise<boolean> {
  const r = await rex(["block", "inspect", "-s", blockId, blockId, "--json"]);
  if (r.code === 0) return true;
  if (/not.?found/i.test(r.stderr) || r.code === 3) return false;
  throw new RexError(`rex block inspect failed: ${cleanStderr(r.stderr)}`, r.code, r.stderr);
}

export interface ParentLocation {
  /** The parent pi's own block (REX_BLOCK). */
  blockId: string;
  sessionId: string;
  windowId: string | null;
}

export async function resolveParent(blockId = process.env.REX_BLOCK ?? ""): Promise<ParentLocation> {
  if (!blockId) throw new Error(rexSetupHint());
  const r = await rex(["block", "inspect", "-s", blockId, blockId, "--json"]);
  if (r.code !== 0) {
    throw new RexError(
      `Can't find this pi's Rex pane (${blockId}): ${cleanStderr(r.stderr) || `exit ${r.code}`}`,
      r.code,
      r.stderr,
    );
  }
  const info = JSON.parse(r.stdout);
  return { blockId, sessionId: info.session_id, windowId: info.block?.window_id ?? null };
}

/** Steer: paste text as one bracketed paste, then press Enter. Newlines are kept. */
export async function pasteAndSubmit(blockId: string, text: string): Promise<void> {
  await apiCall(blockId, "block.event", { block_id: blockId, event: { type: "paste", payload: { text } } });
  const r = await rex(["send-key", "-s", blockId, "-b", blockId, "enter"]);
  if (r.code !== 0) throw new RexError(`rex send-key failed: ${cleanStderr(r.stderr)}`, r.code, r.stderr);
}

/** Last `lines` lines of a terminal's screen and scrollback. */
export async function readScreen(blockId: string, lines = 200): Promise<string> {
  const r = await rex(["capture", "-s", blockId, "-b", blockId, "--trim"]);
  if (r.code !== 0) throw new RexError(`rex capture failed: ${cleanStderr(r.stderr)}`, r.code, r.stderr);
  return r.stdout.split("\n").slice(-Math.max(1, lines)).join("\n");
}

export async function focusBlock(target: string, blockId: string): Promise<void> {
  await apiCall(target, "session.focus_block", { block_id: blockId });
}

export async function setLayerState(target: string, layerId: string, state: "normal" | "minimized"): Promise<void> {
  await apiCall(target, "session.set_layer_state", { layer_id: layerId, state });
}

export async function resizeLayer(target: string, layerId: string, bounds: Bounds | number[]): Promise<void> {
  await apiCall(target, "session.resize_layer", { layer_id: layerId, bounds });
}

export async function moveBlock(
  target: string,
  blockId: string,
  anchorBlockId: string,
  direction: "horizontal" | "vertical",
  side: "before" | "after" = "after",
  ratio?: number,
): Promise<void> {
  const req: Record<string, unknown> = { block_id: blockId, anchor_block_id: anchorBlockId, direction, side };
  if (ratio) req.ratio = ratio;
  await apiCall(target, "session.move_block", req);
}

export async function floatBlock(target: string, blockId: string, bounds: Bounds): Promise<string> {
  const r = await apiCall<{ layer_id: string }>(target, "session.float_block", { block_id: blockId, bounds });
  return r.layer_id;
}

// ── Waiting for a block ─────────────────────────────────────────────────────

export type WaitOutcome =
  | { kind: "exited"; exitCode: number }
  | { kind: "closed" }
  | { kind: "missing" }
  | { kind: "aborted" }
  | { kind: "error"; code: number; message: string };

/** Interpret `rex wait --json` output (see docs/rex-notes.md items 6 and 8). */
export function parseWaitOutput(code: number, stdout: string, stderr: string): WaitOutcome {
  const line = stdout.trim().split("\n").filter(Boolean).pop();
  if (line) {
    try {
      const payload = JSON.parse(line);
      if (payload && typeof payload.exit_code === "number") {
        return { kind: "exited", exitCode: payload.exit_code };
      }
      if (payload && typeof payload.block_id === "string") return { kind: "closed" };
    } catch {
      // fall through
    }
  }
  if (code === 3 || /not found/i.test(stderr)) return { kind: "missing" };
  if (/\bclosed\b/i.test(stderr)) return { kind: "closed" };
  return { kind: "error", code, message: cleanStderr(stderr) || `rex wait exited with ${code}` };
}

export type WaitSpawner = (args: string[]) => ChildProcess;
let waitSpawner: WaitSpawner = (args) => spawn(rexBinary(), args, { stdio: ["ignore", "pipe", "pipe"] });

export function __setWaitSpawner(next: WaitSpawner): () => void {
  const prev = waitSpawner;
  waitSpawner = next;
  return () => {
    waitSpawner = prev;
  };
}

/**
 * Wait until the block's program exits or the block closes, via a long-lived
 * `rex wait --json`. Works after the fact too (a kept-open pane remembers its
 * exit). Kills the rex process when `signal` aborts.
 */
export function waitForBlock(blockId: string, signal?: AbortSignal): Promise<WaitOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ kind: "aborted" });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = waitSpawner(["wait", blockId, "-s", blockId, "--json"]);
    const finish = (outcome: WaitOutcome) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {}
      finish({ kind: "aborted" });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    child.on("error", (err) => finish({ kind: "error", code: -1, message: err.message }));
    child.on("close", (code) => finish(parseWaitOutput(code ?? 1, stdout, stderr)));
  });
}

/** How the terminal's program last exited, or null while it runs / unknown. */
export async function lastExit(blockId: string): Promise<number | null> {
  const r = await rex(["block", "call", "-s", blockId, "-b", blockId, "process"]);
  if (r.code !== 0) return null;
  try {
    const p = JSON.parse(r.stdout);
    return typeof p?.last_exit?.exit_code === "number" ? p.last_exit.exit_code : null;
  } catch {
    return null;
  }
}

// ── Events stream (view changes) ────────────────────────────────────────────

export interface RexEvent {
  type: string;
  payload?: any;
}

/**
 * Follows `rex events -s <target> --json` and calls `onEvent` with each
 * session event. Restarts with backoff if the stream ends while running.
 */
export class RexEventStream {
  private child: ChildProcess | null = null;
  private stopped = true;
  private backoff = 1000;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly target: string;
  private readonly onEvent: (event: RexEvent) => void;

  constructor(target: string, onEvent: (event: RexEvent) => void) {
    this.target = target;
    this.onEvent = onEvent;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.spawn();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    try {
      this.child?.kill("SIGTERM");
    } catch {}
    this.child = null;
  }

  private spawn(): void {
    if (this.stopped) return;
    let buf = "";
    const child = waitSpawner(["events", "-s", this.target, "--json"]);
    this.child = child;
    child.stdout?.on("data", (d) => {
      this.backoff = 1000;
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          const ev = msg?.payload?.event ?? msg;
          if (ev?.type) this.onEvent({ type: ev.type, payload: ev.payload });
        } catch {}
      }
    });
    child.on("error", () => {});
    child.on("close", () => {
      if (this.child !== child) return;
      this.child = null;
      if (this.stopped) return;
      this.timer = setTimeout(() => this.spawn(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30_000);
    });
  }
}

// ── Group management (layout) ───────────────────────────────────────────────

export type GroupMode = "floating" | "docked";

export interface GroupState {
  /** The floating layer that holds this group (floating mode). */
  layerId: string | null;
  mode: GroupMode;
  /** Bounds to go back to when toggling /subagents-view enlarge off. */
  restoreBounds: number[] | null;
}

export function createGroupState(): GroupState {
  return { layerId: null, mode: "floating", restoreBounds: null };
}

export interface GroupContext {
  /** Key shared by a main pi session and every nested subagent under it. */
  groupKey: string;
  /** Directory for the shared ownership registry and locks. */
  stateDir: string;
  /** True for a top-level pi; false inside a subagent (nested spawn). */
  isMain: boolean;
  /** Mutable group state; the caller persists it. */
  group: GroupState;
  direction: LayoutDirection;
  bounds: Bounds;
  enlargedBounds: Bounds;
  /** Minimize a newly created group layer right away. */
  startMinimized?: boolean;
  /** Parent's own block ID (REX_BLOCK). */
  parentBlockId: string;
}

function splitDir(direction: LayoutDirection): "horizontal" | "vertical" {
  return direction === "rows" ? "vertical" : "horizontal";
}

/** Docked subagents stack beside the main pane in the other direction. */
function dockedDir(direction: LayoutDirection): "horizontal" | "vertical" {
  return direction === "rows" ? "horizontal" : "vertical";
}

function groupOwned(ctx: GroupContext): Set<string> {
  return new Set(listOwnedBlocks(ctx.stateDir).filter((r) => r.group === ctx.groupKey).map((r) => r.blockId));
}

// One in-process chain per state dir + a cross-process lock file, so parallel
// spawns (in this pi or a nested one) never race to create two layers.
let layoutChain: Promise<unknown> = Promise.resolve();

export function withLayoutLock<T>(ctx: Pick<GroupContext, "stateDir" | "groupKey">, fn: () => Promise<T>): Promise<T> {
  const run = layoutChain.then(
    () => withFileLock(join(ctx.stateDir, "locks"), `layout-${ctx.groupKey}`, fn),
    () => withFileLock(join(ctx.stateDir, "locks"), `layout-${ctx.groupKey}`, fn),
  );
  layoutChain = run.catch(() => {});
  return run;
}

/**
 * Plan where a new subagent block goes. Pure: decides from the view.
 *  - nested spawn: into the layer (or docked group) the spawning subagent is in
 *  - main, floating: a new column in the group's layer, or a new layer
 *  - main, docked: into the docked group, or beside the main pane
 */
export type SpawnPlan =
  | { kind: "layer"; windowId: string }
  | { kind: "split"; anchorId: string; direction: "horizontal" | "vertical"; ratio?: number; layerId: string | null };

export function planSpawn(view: SessionView, ctx: GroupContext, owned: Set<string>): SpawnPlan {
  const parent = findBlock(view, ctx.parentBlockId);
  if (!parent) throw new Error(`This pi's pane (${ctx.parentBlockId}) is not in any Rex window.`);

  if (!ctx.isMain) {
    if (parent.layer.kind === "floating") {
      const anchor = layerRootAnchor(parent.layer) ?? ctx.parentBlockId;
      return { kind: "split", anchorId: anchor, direction: splitDir(ctx.direction), layerId: parent.layer.layer_id };
    }
    const sub = ownedSubtreeRoot(parent.layer.layout, ctx.parentBlockId, owned);
    const anchor = (sub && nodeId(sub)) ?? ctx.parentBlockId;
    return { kind: "split", anchorId: anchor, direction: dockedDir(ctx.direction), layerId: parent.layer.layer_id };
  }

  if (ctx.group.mode === "docked") {
    const tiled = parent.window.layers.find((l) => l.kind === "tiled");
    const docked = tiled ? layoutLeaves(tiled.layout).filter((id) => owned.has(id)) : [];
    if (tiled && docked.length > 0) {
      const sub = ownedSubtreeRoot(tiled.layout, docked[0], owned);
      const anchor = (sub && nodeId(sub)) ?? docked[docked.length - 1];
      return { kind: "split", anchorId: anchor, direction: dockedDir(ctx.direction), layerId: tiled.layer_id };
    }
    return {
      kind: "split",
      anchorId: ctx.parentBlockId,
      direction: "horizontal",
      ratio: 0.5,
      layerId: tiled?.layer_id ?? null,
    };
  }

  const existing = ctx.group.layerId ? findLayer(view, ctx.group.layerId) : null;
  if (existing && existing.window.window_id === parent.window.window_id) {
    const anchor = layerRootAnchor(existing.layer);
    if (anchor) {
      return { kind: "split", anchorId: anchor, direction: splitDir(ctx.direction), layerId: existing.layer.layer_id };
    }
  }
  return { kind: "layer", windowId: parent.window.window_id };
}

/**
 * Create a subagent block in the group without moving focus or touching the
 * main pane. Serialized with every other layout change.
 */
export async function spawnSubagentBlock(
  ctx: GroupContext,
  spec: BlockSpec,
  meta: { name: string },
): Promise<{ blockId: string; layerId: string | null }> {
  const result = await withLayoutLock(ctx, async () => {
    const view = await getView(ctx.parentBlockId);
    const plan = planSpawn(view, ctx, groupOwned(ctx));
    let blockId: string;
    let layerId: string | null;
    if (plan.kind === "layer") {
      const created = await createLayer({ target: ctx.parentBlockId, windowId: plan.windowId, bounds: ctx.bounds, spec });
      blockId = created.blockId;
      layerId = created.layerId;
      if (ctx.isMain) {
        ctx.group.layerId = layerId;
        ctx.group.restoreBounds = null;
      }
      if (ctx.startMinimized) {
        // Best effort: the block is already running, so never fail the spawn over this.
        await setLayerState(ctx.parentBlockId, created.layerId, "minimized").catch(() => {});
      }
    } else {
      blockId = (await createSplit({
        target: ctx.parentBlockId,
        anchorId: plan.anchorId,
        direction: plan.direction,
        ratio: plan.ratio,
        spec,
      })).blockId;
      layerId = plan.layerId;
    }
    registerOwnedBlock(ctx.stateDir, {
      blockId,
      group: ctx.groupKey,
      name: meta.name,
      pid: process.pid,
      createdAt: Date.now(),
    });
    return { blockId, layerId };
  });
  scheduleRebalance(ctx);
  return result;
}

/** Close a subagent block (best effort), forget it, and re-even the rest. */
export async function closeSubagentBlock(ctx: GroupContext, blockId: string): Promise<void> {
  unregisterOwnedBlock(ctx.stateDir, blockId);
  try {
    await closeBlock(blockId);
  } finally {
    scheduleRebalance(ctx);
  }
}

/**
 * Forget ownership records whose blocks no longer exist anywhere (for example
 * after a Rex session was killed). Best effort; never throws.
 */
export async function pruneOwnedBlocks(stateDir: string, minAgeMs = 60_000): Promise<number> {
  let pruned = 0;
  for (const rec of listOwnedBlocks(stateDir)) {
    if (Date.now() - rec.createdAt < minAgeMs) continue;
    const exists = await blockExists(rec.blockId).catch(() => true);
    if (!exists) {
      unregisterOwnedBlock(stateDir, rec.blockId);
      pruned++;
    }
  }
  return pruned;
}

/** Stop tracking a block (closed by the user, or lost) without closing anything. */
export function forgetSubagentBlock(ctx: GroupContext, blockId: string): void {
  unregisterOwnedBlock(ctx.stateDir, blockId);
  scheduleRebalance(ctx);
}

let rebalanceTimer: ReturnType<typeof setTimeout> | null = null;

/** Debounced, best-effort re-even of this group's blocks. Never throws. */
export function scheduleRebalance(ctx: GroupContext, delayMs = 150): void {
  if (rebalanceTimer) clearTimeout(rebalanceTimer);
  rebalanceTimer = setTimeout(() => {
    rebalanceTimer = null;
    void rebalanceNow(ctx).catch(() => {});
  }, delayMs);
  (rebalanceTimer as any).unref?.();
}

export async function rebalanceNow(ctx: GroupContext): Promise<void> {
  await withLayoutLock(ctx, async () => {
    const view = await getView(ctx.parentBlockId);
    const owned = groupOwned(ctx);
    const placed = placedBlockIds(view);
    // Drop registry entries for blocks that no longer exist anywhere.
    for (const rec of listOwnedBlocks(ctx.stateDir)) {
      if (rec.group === ctx.groupKey && !placed.has(rec.blockId) && Date.now() - rec.createdAt > 10_000) {
        if (!(await blockExists(rec.blockId).catch(() => true))) unregisterOwnedBlock(ctx.stateDir, rec.blockId);
      }
    }
    for (const window of view.windows ?? []) {
      for (const layer of window.layers ?? []) {
        for (const op of computeEvenOps(layer.layout, owned)) {
          if (Math.abs(op.current - op.ratio) < 0.01) continue;
          try {
            await apiCall(ctx.parentBlockId, "session.resize_pane", {
              direction: op.direction,
              before_block_id: op.before_block_id,
              after_block_id: op.after_block_id,
              ratio: op.ratio,
            });
          } catch {
            // cosmetic; never fail a spawn or exit over it
          }
        }
      }
    }
  });
}

// ── /subagents-view and /subagent-focus ─────────────────────────────────────

export type ViewAction = "minimize" | "restore" | "enlarge" | "dock" | "float";

/** Floating layers that hold at least one of the group's blocks (plus the group layer). */
function groupFloatingLayers(view: SessionView, ctx: GroupContext, owned: Set<string>): ViewLayer[] {
  const layers = new Map<string, ViewLayer>();
  for (const w of view.windows ?? []) {
    for (const l of w.layers ?? []) {
      if (l.kind !== "floating") continue;
      if (l.layer_id === ctx.group.layerId || layoutLeaves(l.layout).some((id) => owned.has(id))) {
        layers.set(l.layer_id, l);
      }
    }
  }
  return [...layers.values()];
}

/** The group's blocks in layout order: group layer first, then the rest. */
function orderedGroupBlocks(view: SessionView, ctx: GroupContext, owned: Set<string>): string[] {
  const ordered: string[] = [];
  const main = ctx.group.layerId ? findLayer(view, ctx.group.layerId) : null;
  if (main) ordered.push(...layoutLeaves(main.layer.layout).filter((id) => owned.has(id)));
  for (const w of view.windows ?? []) {
    for (const l of w.layers ?? []) {
      for (const id of layoutLeaves(l.layout)) if (owned.has(id) && !ordered.includes(id)) ordered.push(id);
    }
  }
  return ordered;
}

export async function applyViewAction(ctx: GroupContext, action: ViewAction): Promise<string> {
  const message = await withLayoutLock(ctx, async () => {
    const view = await getView(ctx.parentBlockId);
    const owned = groupOwned(ctx);
    const blocks = orderedGroupBlocks(view, ctx, owned);
    if (blocks.length === 0) {
      if (action === "dock" || action === "float") {
        ctx.group.mode = action === "dock" ? "docked" : "floating";
        return `No subagent panes are open; new subagents will open ${action === "dock" ? "docked beside the main pane" : "in a floating layer"}.`;
      }
      return "No subagent panes are open.";
    }
    const layers = groupFloatingLayers(view, ctx, owned);

    switch (action) {
      case "minimize":
      case "restore": {
        if (layers.length === 0) return "Subagents are docked; there is no floating layer to " + action + ".";
        for (const l of layers) await setLayerState(ctx.parentBlockId, l.layer_id, action === "minimize" ? "minimized" : "normal");
        return action === "minimize" ? "Subagents minimized." : "Subagents restored.";
      }
      case "enlarge": {
        const target = (ctx.group.layerId && findLayer(view, ctx.group.layerId)?.layer) || layers[0];
        if (!target) return "Subagents are docked; there is no floating layer to enlarge.";
        if (target.state === "minimized") await setLayerState(ctx.parentBlockId, target.layer_id, "normal");
        if (ctx.group.restoreBounds) {
          await resizeLayer(ctx.parentBlockId, target.layer_id, ctx.group.restoreBounds);
          ctx.group.restoreBounds = null;
          return "Subagent layer back to its previous size.";
        }
        ctx.group.restoreBounds = target.bounds ?? ctx.bounds;
        await resizeLayer(ctx.parentBlockId, target.layer_id, ctx.enlargedBounds);
        return "Subagent layer enlarged (run enlarge again to go back).";
      }
      case "dock": {
        const parent = findBlock(view, ctx.parentBlockId);
        const tiled = parent?.window.layers.find((l) => l.kind === "tiled");
        const alreadyDocked = tiled ? layoutLeaves(tiled.layout).filter((id) => owned.has(id)) : [];
        const toMove = blocks.filter((id) => !alreadyDocked.includes(id));
        if (toMove.length === 0) {
          ctx.group.mode = "docked";
          return "Subagents are already docked.";
        }
        let last = alreadyDocked[alreadyDocked.length - 1] ?? null;
        for (const id of toMove) {
          if (!last) await moveBlock(ctx.parentBlockId, id, ctx.parentBlockId, "horizontal", "after", 0.5);
          else await moveBlock(ctx.parentBlockId, id, last, dockedDir(ctx.direction), "after");
          last = id;
        }
        ctx.group.mode = "docked";
        ctx.group.layerId = null;
        ctx.group.restoreBounds = null;
        return `Docked ${toMove.length} subagent pane${toMove.length === 1 ? "" : "s"} beside the main pane.`;
      }
      case "float": {
        const groupLayer = ctx.group.layerId ? findLayer(view, ctx.group.layerId) : null;
        const inGroupLayer = new Set(groupLayer ? layoutLeaves(groupLayer.layer.layout) : []);
        const toMove = blocks.filter((id) => !inGroupLayer.has(id));
        if (toMove.length === 0) {
          ctx.group.mode = "floating";
          return "Subagents are already in one floating layer.";
        }
        let last: string | null = groupLayer ? layoutLeaves(groupLayer.layer.layout).filter((id) => owned.has(id)).pop() ?? null : null;
        for (const id of toMove) {
          if (!last) {
            const loc = findBlock(view, id);
            if (loc?.layer.kind === "floating" && layoutLeaves(loc.layer.layout).length === 1) {
              ctx.group.layerId = loc.layer.layer_id; // already alone in a floating layer: adopt it
              await resizeLayer(ctx.parentBlockId, loc.layer.layer_id, ctx.bounds).catch(() => {});
            } else if (loc?.layer.kind === "floating") {
              // Move it out of a shared floating layer by docking first, then floating.
              await moveBlock(ctx.parentBlockId, id, ctx.parentBlockId, "horizontal", "after");
              ctx.group.layerId = await floatBlock(ctx.parentBlockId, id, ctx.bounds);
            } else {
              ctx.group.layerId = await floatBlock(ctx.parentBlockId, id, ctx.bounds);
            }
          } else {
            await moveBlock(ctx.parentBlockId, id, last, splitDir(ctx.direction), "after");
          }
          last = id;
        }
        ctx.group.mode = "floating";
        ctx.group.restoreBounds = null;
        return `Moved ${toMove.length} subagent pane${toMove.length === 1 ? "" : "s"} into one floating layer.`;
      }
    }
  });
  scheduleRebalance(ctx);
  return message;
}

/** Restore the block's layer if minimized, then focus the block. */
export async function focusSubagentBlock(ctx: GroupContext, blockId: string): Promise<void> {
  const view = await getView(ctx.parentBlockId);
  const loc = findBlock(view, blockId);
  if (!loc) throw new Error("That subagent's pane is not in any window.");
  if (loc.layer.kind === "floating" && loc.layer.state === "minimized") {
    await setLayerState(ctx.parentBlockId, loc.layer.layer_id, "normal");
  }
  await focusBlock(ctx.parentBlockId, blockId);
}

export type { OwnedBlockRecord };
