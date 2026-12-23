/**
 * Unit tests for the Rex port: rex.ts (with Rex mocked by FakeRex), state.ts,
 * config.ts, launch scripts, the question status in subagent-done.ts, and how
 * finished subagents are wrapped up.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  __setRexRunner,
  __setWaitSpawner,
  applyViewAction,
  blockLayout,
  computeEvenOps,
  createGroupState,
  focusSubagentBlock,
  layerRootAnchor,
  layoutLeaves,
  ownedSubtreeRoot,
  parseWaitOutput,
  pasteAndSubmit,
  planSpawn,
  pruneOwnedBlocks,
  rebalanceNow,
  sanitizeLabel,
  spawnSubagentBlock,
  closeSubagentBlock,
  waitForBlock,
  type GroupContext,
  type LayoutNode,
} from "../pi-extension/subagents/rex.ts";
import {
  classifyReattach,
  launchProcessAlive,
  listOwnedBlocks,
  readExitCodeFile,
  readSessionState,
  registerOwnedBlock,
  unregisterOwnedBlock,
  withFileLock,
  writeSessionState,
} from "../pi-extension/subagents/state.ts";
import { DEFAULT_CONFIG, parseExtensionConfig } from "../pi-extension/subagents/config.ts";
import subagentDoneExtension, {
  __setStatusWriter,
  formatQuestionClear,
  formatQuestionStatus,
  QUESTION_STATUS_ID,
} from "../pi-extension/subagents/subagent-done.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { FakeRex } from "./fake-rex.ts";
import { SubagentWidget } from "../pi-extension/subagents/widget.ts";

const testApi = (subagentsModule as any).__test__;

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "rex-subagents-test-"));
}

function makeCtx(stateDir: string, overrides: Partial<GroupContext> = {}): GroupContext {
  return {
    groupKey: "group-1",
    stateDir,
    isMain: true,
    group: createGroupState(),
    direction: "columns",
    bounds: [0.05, 0.05, 0.9, 0.85],
    enlargedBounds: [0.01, 0.01, 0.98, 0.98],
    parentBlockId: "block:main",
    ...overrides,
  };
}

const DOWN = "\x1b[B";

/** Just enough of pi's UI to mount a widget and track keyboard focus. */
function fakeUi() {
  const typed: string[] = [];
  const editor: any = { focused: true, render: () => [], invalidate() {}, handleInput: (d: string) => typed.push(d) };
  const tui: any = {
    focus: editor,
    getFocusedComponent() { return this.focus; },
    setFocus(c: any) {
      if (this.focus) this.focus.focused = false;
      this.focus = c;
      if (c) c.focused = true;
    },
    requestRender() {},
  };
  let mounted: any;
  const notes: string[] = [];
  const ctx: any = {
    hasUI: true,
    sessionManager: { getSessionId: () => "box-session" },
    ui: {
      notify: (m: string) => notes.push(m),
      setWidget(_k: string, factory: any) {
        mounted?.dispose?.();
        mounted = factory?.(tui);
      },
    },
  };
  return { ctx, tui, editor, typed, notes, widget: () => mounted };
}

describe("SubagentWidget", () => {
  function setup(list = ["a", "b", "c"]) {
    const ui = fakeUi();
    const names = [...list];
    const opened: string[] = [];
    let selected: number | null = null;
    const box = new SubagentWidget(ui.tui, {
      names: () => names,
      render: (_w, s) => { selected = s; return []; },
      onOpen: (n) => opened.push(n),
    });
    const sel = () => { box.render(80); return selected; };
    const mouse = (type: string, y: number, extra = {}) => {
      const r = box.handleMouse({ type, button: "left", x: 5, y, width: 80, height: names.length + 2, ...extra } as any);
      if (r?.focus) ui.tui.setFocus(box);
      return r;
    };
    return { ...ui, names, opened, box, sel, mouse };
  }

  it("shows no selection until focused, wraps, and leaves on Escape", () => {
    const t = setup();
    assert.equal(t.sel(), null);
    t.box.focus();
    assert.equal(t.sel(), 0);
    t.box.handleInput("\x1b[A");
    assert.equal(t.sel(), 2);
    t.box.handleInput(DOWN);
    assert.equal(t.sel(), 0);
    t.box.handleInput("\x1b");
    assert.equal(t.tui.focus, t.editor);
    assert.deepEqual([t.opened, t.typed], [[], []]);
  });

  it("sends other keys to the editor instead of swallowing them", () => {
    const t = setup();
    t.box.focus();
    t.box.handleInput("h");
    assert.equal(t.tui.focus, t.editor);
    assert.deepEqual(t.typed, ["h"]);
  });

  it("keeps the same subagent selected when another one finishes", () => {
    const t = setup();
    t.box.focus();
    t.box.handleInput(DOWN);
    t.names.shift();
    assert.equal(t.sel(), 0);
    t.box.handleInput("\r");
    assert.deepEqual(t.opened, ["b"]);
  });

  it("clicking a row opens it; clicking the border only focuses", () => {
    const t = setup();
    t.mouse("press", 0);
    t.mouse("click", 0);
    assert.equal(t.tui.focus, t.box);
    assert.deepEqual(t.opened, []);
    t.mouse("move", 3, { button: "none" });
    assert.equal(t.sel(), 2);
    t.mouse("wheel", 1, { button: "none", wheelDelta: -3 });
    assert.equal(t.sel(), 1);
    t.mouse("press", 3);
    t.mouse("release", 3);
    t.mouse("click", 3);
    assert.deepEqual(t.opened, ["c"]);
    assert.equal(t.tui.focus, t.editor);
    assert.equal(t.mouse("wheel", 1, { wheelDelta: 1 }), undefined, "unfocused: the transcript scrolls");
  });
});

const spec = (label: string) => ({ label, command: ["/bin/bash", "/tmp/x.sh"] });

// ── pure layout helpers ─────────────────────────────────────────────────────

describe("rex.ts layout helpers", () => {
  const three: LayoutNode = {
    split: {
      split_id: "split:outer",
      direction: "horizontal",
      ratio: 0.5,
      before: {
        split: {
          split_id: "split:inner",
          direction: "horizontal",
          ratio: 0.5,
          before: { block_id: "A" },
          after: { block_id: "B" },
        },
      },
      after: { block_id: "C" },
    },
  };

  it("lists leaves in layout order and finds the layer root anchor", () => {
    assert.deepEqual(layoutLeaves(three), ["A", "B", "C"]);
    assert.equal(layerRootAnchor({ layer_id: "l", kind: "floating", layout: three }), "split:outer");
    assert.equal(layerRootAnchor({ layer_id: "l", kind: "floating", layout: { block_id: "A" } }), "A");
    assert.equal(layerRootAnchor({ layer_id: "l", kind: "floating", layout: null }), null);
  });

  it("evens out three columns: 2/3 then 1/2", () => {
    const ops = computeEvenOps(three, new Set(["A", "B", "C"]));
    assert.deepEqual(
      ops.map((o) => [o.before_block_id, o.after_block_id, Number(o.ratio.toFixed(4))]),
      [["B", "C", 0.6667], ["A", "B", 0.5]],
    );
  });

  it("never touches a split that contains a block it doesn't own", () => {
    const tiled: LayoutNode = {
      split: {
        split_id: "s0",
        direction: "horizontal",
        ratio: 0.5,
        before: { block_id: "MAIN" },
        after: three,
      },
    };
    const ops = computeEvenOps(tiled, new Set(["A", "B", "C"]));
    assert.ok(ops.every((o) => o.before_block_id !== "MAIN" && o.after_block_id !== "MAIN"));
    assert.equal(ops.length, 2);
    // Only part of the group owned → only the owned subtree.
    assert.deepEqual(computeEvenOps(three, new Set(["A", "B"])).map((o) => o.ratio), [0.5]);
  });

  it("finds the largest owned subtree around a block", () => {
    const tiled: LayoutNode = { split: { split_id: "s0", direction: "horizontal", ratio: 0.5, before: { block_id: "MAIN" }, after: three } };
    assert.equal(ownedSubtreeRoot(tiled, "B", new Set(["A", "B", "C"]))?.split?.split_id, "split:outer");
    assert.equal(ownedSubtreeRoot(tiled, "B", new Set(["B"]))?.block_id, "B");
    assert.equal(ownedSubtreeRoot(tiled, "Z", new Set(["Z"])), null);
  });

  it("parses rex wait output: exit codes, closed panes, missing blocks, errors", () => {
    assert.deepEqual(parseWaitOutput(0, '{"exit_code":0}\n', ""), { kind: "exited", exitCode: 0 });
    assert.deepEqual(parseWaitOutput(3, '{"exit_code":3,"error":"exit status 3"}\n', "Error: exit status 3"), { kind: "exited", exitCode: 3 });
    assert.deepEqual(parseWaitOutput(1, '{"block_id":"block:x"}\n', "Error: block …x closed"), { kind: "closed" });
    assert.deepEqual(parseWaitOutput(3, "", 'Error: block or window target "block:x" not found'), { kind: "missing" });
    assert.equal(parseWaitOutput(1, "", "Error: connection refused").kind, "error");
  });

  it("builds a terminal block that keeps its pane and carries no env", () => {
    const layout = blockLayout({ label: "scout\u0007 x", command: ["/bin/bash", "/s.sh"], cwd: "/w", interactive: true }) as any;
    assert.equal(layout.block.flavor, "com.superlogical.terminal.shell");
    assert.equal(layout.block.label, "scout x");
    assert.deepEqual(layout.block.options.exit, { on_completion: false });
    assert.equal(layout.block.options.env, undefined, "never put env (or secrets) in block options");
    assert.equal(sanitizeLabel("x".repeat(300)).length, 128);
  });
});

// ── spawning with a fake Rex ────────────────────────────────────────────────

describe("rex.ts spawning (FakeRex)", () => {
  let fake: FakeRex;
  let restore: () => void;
  let stateDir: string;

  beforeEach(() => {
    fake = new FakeRex();
    restore = __setRexRunner(fake.runner);
    stateDir = tmp();
  });
  afterEach(() => {
    restore();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("plans a new layer first, then splits at the layer root", () => {
    const ctx = makeCtx(stateDir);
    const view: any = (fake as any).api("session.view", {});
    assert.deepEqual(planSpawn(view, ctx, new Set()), { kind: "layer", windowId: "window:1" });
  });

  it("puts three parallel spawns in ONE floating layer, without focus or touching the main pane", async () => {
    fake.delayMs = 5;
    const ctx = makeCtx(stateDir);
    const results = await Promise.all([
      spawnSubagentBlock(ctx, spec("scout"), { name: "scout" }),
      spawnSubagentBlock(ctx, spec("scout-2"), { name: "scout-2" }),
      spawnSubagentBlock(ctx, spec("scout-3"), { name: "scout-3" }),
    ]);
    assert.equal(fake.calls.filter((c) => c.method === "session.new_layer").length, 1);
    assert.equal(fake.calls.filter((c) => c.method === "session.new_split").length, 2);
    for (const c of fake.calls.filter((c) => c.method.startsWith("session.new_"))) assert.equal(c.params.focus, false);
    assert.equal(fake.focused, "block:main", "focus stays on the main pane");
    const layers = fake.floatingLayers();
    assert.equal(layers.length, 1);
    assert.deepEqual(fake.leaves(layers[0].layout).sort(), results.map((r) => r.blockId).sort());
    assert.equal(ctx.group.layerId, layers[0].layer_id);
    // Tiled layer untouched: still only the main pane.
    assert.deepEqual(fake.leaves(fake.windows[0].layers[0].layout), ["block:main"]);
    // Labels are the subagent names.
    assert.deepEqual(results.map((r) => fake.labels.get(r.blockId)), ["scout", "scout-2", "scout-3"]);
    // Owned registry knows all three.
    assert.equal(listOwnedBlocks(stateDir).length, 3);

    await rebalanceNow(ctx);
    const rects = (function widths(node: any, w = 1): number[] {
      if (node.block_id) return [w];
      return [...widths(node.split.before, w * node.split.ratio), ...widths(node.split.after, w * (1 - node.split.ratio))];
    })(layers[0].layout);
    for (const r of rects) assert.ok(Math.abs(r - 1 / 3) < 1e-6, `equal columns, got ${rects}`);
    assert.ok(!fake.calls.some((c) => c.method === "session.resize_pane" && JSON.stringify(c.params).includes("block:main")));
  });

  it("creates a new layer again after the last pane closed", async () => {
    const ctx = makeCtx(stateDir);
    const a = await spawnSubagentBlock(ctx, spec("a"), { name: "a" });
    await closeSubagentBlock(ctx, a.blockId);
    assert.equal(fake.floatingLayers().length, 0, "empty layer goes away");
    await spawnSubagentBlock(ctx, spec("b"), { name: "b" });
    assert.equal(fake.calls.filter((c) => c.method === "session.new_layer").length, 2);
  });

  it("a nested spawn splits into the layer its parent subagent is in", async () => {
    const main = makeCtx(stateDir);
    const worker = await spawnSubagentBlock(main, spec("worker"), { name: "worker" });
    const nested = makeCtx(stateDir, { isMain: false, parentBlockId: worker.blockId });
    const scout = await spawnSubagentBlock(nested, spec("scout"), { name: "scout" });
    assert.equal(fake.floatingLayers().length, 1);
    assert.deepEqual(fake.leaves(fake.floatingLayers()[0].layout), [worker.blockId, scout.blockId]);
  });

  it("minimize/restore keep programs' layer and leave new spawns minimized", async () => {
    const ctx = makeCtx(stateDir);
    await spawnSubagentBlock(ctx, spec("a"), { name: "a" });
    assert.match(await applyViewAction(ctx, "minimize"), /minimized/);
    assert.equal(fake.floatingLayers()[0].state, "minimized");
    await spawnSubagentBlock(ctx, spec("b"), { name: "b" });
    assert.equal(fake.floatingLayers().length, 1);
    assert.equal(fake.floatingLayers()[0].state, "minimized", "spawn keeps it minimized");
    await applyViewAction(ctx, "restore");
    assert.equal(fake.floatingLayers()[0].state, null);
  });

  it("startMinimized minimizes a new layer once, without moving focus", async () => {
    const ctx = makeCtx(stateDir, { startMinimized: true });
    const a = await spawnSubagentBlock(ctx, spec("a"), { name: "a" });
    assert.equal(fake.floatingLayers()[0].state, "minimized");
    assert.equal(fake.focused, "block:main");
    await focusSubagentBlock(ctx, a.blockId);
    await spawnSubagentBlock(ctx, spec("b"), { name: "b" });
    assert.equal(fake.floatingLayers()[0].state, null, "a later spawn does not hide a restored layer");
  });

  it("the box opens the selected subagent's pane from the keyboard", async () => {
    const saved = { b: process.env.REX_BLOCK, s: process.env.REX_SESSION, d: process.env.PI_REX_SUBAGENTS_STATE_DIR };
    process.env.REX_BLOCK = "block:main";
    process.env.REX_SESSION ??= "session:test";
    process.env.PI_REX_SUBAGENTS_STATE_DIR = stateDir;
    testApi.resetGroupContext();
    const ui = fakeUi();
    try {
      const group = makeCtx(stateDir, { startMinimized: true });
      for (const n of ["a", "b"]) {
        const { blockId } = await spawnSubagentBlock(group, spec(n), { name: n });
        testApi.runningSubagents.set(n, {
          id: n, name: n, agent: "scout", blockId, startTime: Date.now(),
          statusState: createStatusState({ source: "pi", startTimeMs: Date.now() }),
        });
      }
      const target = testApi.runningSubagents.get("b").blockId;
      const shortcuts = new Map<string, any>();
      (subagentsModule as any).default({
        on() {}, registerTool() {}, registerMessageRenderer() {}, registerCommand() {}, getAllTools() { return []; },
        registerShortcut(k: string, o: any) { shortcuts.set(k, o); },
      });
      testApi.setLatestCtx(ui.ctx);
      shortcuts.get("ctrl+alt+s").handler(ui.ctx);
      const box = ui.widget();
      assert.equal(ui.tui.focus, box);
      testApi.updateWidget();
      assert.equal(ui.widget(), box, "a refresh keeps the focused component");
      assert.ok(box.render(80).every((l: string) => visibleWidth(l) === 80));
      assert.match(box.render(80)[1], /\x1b\[7m→/);
      box.handleInput(DOWN);
      assert.match(box.render(80)[2], /\x1b\[7m→/);
      box.handleInput("\r");
      assert.equal(ui.tui.focus, ui.editor, "the editor has focus again");
      for (let i = 0; i < 50 && fake.focused !== target; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(fake.focused, target);
      assert.equal(fake.floatingLayers()[0].state, null);
      assert.deepEqual(ui.notes, []);
      // All done while focused: the box goes away and focus is not lost.
      box.focus();
      testApi.runningSubagents.clear();
      testApi.updateWidget();
      assert.equal(ui.widget(), undefined);
      assert.equal(ui.tui.focus, ui.editor);
    } finally {
      testApi.runningSubagents.clear();
      testApi.updateWidget();
      testApi.setLatestCtx(null);
      testApi.resetGroupContext();
      for (const [k, v] of [["REX_BLOCK", saved.b], ["REX_SESSION", saved.s], ["PI_REX_SUBAGENTS_STATE_DIR", saved.d]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("enlarge toggles between the enlarged and the previous bounds", async () => {
    const ctx = makeCtx(stateDir);
    await spawnSubagentBlock(ctx, spec("a"), { name: "a" });
    const before = [...fake.floatingLayers()[0].bounds];
    await applyViewAction(ctx, "enlarge");
    assert.deepEqual(fake.floatingLayers()[0].bounds, ctx.enlargedBounds);
    await applyViewAction(ctx, "enlarge");
    assert.deepEqual(fake.floatingLayers()[0].bounds, before);
  });

  it("dock moves the group beside the main pane; spawns join it; float puts them back", async () => {
    const ctx = makeCtx(stateDir);
    const a = await spawnSubagentBlock(ctx, spec("a"), { name: "a" });
    const b = await spawnSubagentBlock(ctx, spec("b"), { name: "b" });
    await applyViewAction(ctx, "dock");
    assert.equal(fake.floatingLayers().length, 0);
    assert.deepEqual(fake.leaves(fake.windows[0].layers[0].layout), ["block:main", a.blockId, b.blockId]);
    assert.equal(ctx.group.mode, "docked");

    const c = await spawnSubagentBlock(ctx, spec("c"), { name: "c" });
    assert.deepEqual(fake.leaves(fake.windows[0].layers[0].layout), ["block:main", a.blockId, b.blockId, c.blockId]);
    assert.equal(fake.calls.filter((x) => x.method === "session.new_layer").length, 1);

    await applyViewAction(ctx, "float");
    assert.equal(fake.floatingLayers().length, 1);
    assert.deepEqual(fake.leaves(fake.floatingLayers()[0].layout).sort(), [a.blockId, b.blockId, c.blockId].sort());
    assert.deepEqual(fake.leaves(fake.windows[0].layers[0].layout), ["block:main"]);
    assert.equal(fake.focused, "block:main");
  });

  it("float gathers a popped-out pane back into the group layer", async () => {
    const ctx = makeCtx(stateDir);
    const a = await spawnSubagentBlock(ctx, spec("a"), { name: "a" });
    const b = await spawnSubagentBlock(ctx, spec("b"), { name: "b" });
    // The user pops b out into its own layer.
    (fake as any).api("session.move_block", { block_id: b.blockId, anchor_block_id: "block:main" });
    (fake as any).api("session.float_block", { block_id: b.blockId, bounds: [0.5, 0.5, 0.3, 0.3] });
    assert.equal(fake.floatingLayers().length, 2);
    await applyViewAction(ctx, "float");
    assert.equal(fake.floatingLayers().length, 1);
    assert.deepEqual(fake.leaves(fake.floatingLayers()[0].layout), [a.blockId, b.blockId]);
  });

  it("focus restores a minimized layer and focuses the pane", async () => {
    const ctx = makeCtx(stateDir);
    const a = await spawnSubagentBlock(ctx, spec("a"), { name: "a" });
    await applyViewAction(ctx, "minimize");
    await focusSubagentBlock(ctx, a.blockId);
    assert.equal(fake.floatingLayers()[0].state, null);
    assert.equal(fake.focused, a.blockId);
  });

  it("prunes ownership records of blocks that no longer exist", async () => {
    const ctx = makeCtx(stateDir);
    const a = await spawnSubagentBlock(ctx, spec("a"), { name: "a" });
    registerOwnedBlock(stateDir, { blockId: "block:gone", group: "other", name: "x", pid: 1, createdAt: 0 });
    assert.equal(await pruneOwnedBlocks(stateDir, 0), 1);
    assert.deepEqual(listOwnedBlocks(stateDir).map((r) => r.blockId), [a.blockId]);
  });

  it("steers with one paste plus Enter, keeping newlines", async () => {
    await pasteAndSubmit("block:x", "line one\nline two");
    assert.deepEqual(fake.pastes, [{ blockId: "block:x", text: "line one\nline two" }]);
    assert.deepEqual(fake.keys, [{ blockId: "block:x", key: "enter" }]);
  });
});

// ── rex wait ────────────────────────────────────────────────────────────────

describe("rex.ts waitForBlock", () => {
  function fakeChild(): any {
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      setImmediate(() => child.emit("close", null));
    };
    return child;
  }

  it("returns the exit code reported by rex wait --json", async () => {
    let args: string[] = [];
    const child = fakeChild();
    const restore = __setWaitSpawner((a) => ((args = a), child));
    try {
      const p = waitForBlock("block:7");
      child.stdout.emit("data", '{"exit_code":2,"error":"exit status 2"}\n');
      child.emit("close", 2);
      assert.deepEqual(await p, { kind: "exited", exitCode: 2 });
      assert.deepEqual(args, ["wait", "block:7", "-s", "block:7", "--json"]);
    } finally {
      restore();
    }
  });

  it("kills rex wait and reports aborted when the signal aborts", async () => {
    const child = fakeChild();
    const restore = __setWaitSpawner(() => child);
    try {
      const ac = new AbortController();
      const p = waitForBlock("block:7", ac.signal);
      ac.abort("detach");
      assert.deepEqual(await p, { kind: "aborted" });
      assert.equal(child.killed, true);
    } finally {
      restore();
    }
  });
});

// ── state.ts ────────────────────────────────────────────────────────────────

describe("state.ts", () => {
  it("classifies reattach decisions", () => {
    assert.equal(classifyReattach({ blockExists: true, exitCode: null, processAlive: true }), "watch");
    assert.equal(classifyReattach({ blockExists: true, exitCode: 0, processAlive: false }), "watch");
    assert.equal(classifyReattach({ blockExists: true, exitCode: null, processAlive: false }), "lost");
    assert.equal(classifyReattach({ blockExists: false, exitCode: 0, processAlive: false }), "finished");
    assert.equal(classifyReattach({ blockExists: false, exitCode: null, processAlive: null }), "lost");
    assert.equal(classifyReattach({ blockExists: null, exitCode: null, processAlive: true }), "watch");
  });

  it("reads exit-code and pid sidecars", () => {
    const d = tmp();
    try {
      assert.equal(readExitCodeFile(join(d, "none")), null);
      writeFileSync(join(d, "c"), "3\n");
      assert.equal(readExitCodeFile(join(d, "c")), 3);
      writeFileSync(join(d, "pid"), String(process.pid));
      assert.equal(launchProcessAlive(join(d, "pid")), true);
      writeFileSync(join(d, "pid"), "999999");
      assert.equal(launchProcessAlive(join(d, "pid")), false);
      assert.equal(launchProcessAlive(join(d, "missing")), null);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("tracks owned blocks and round-trips session state", () => {
    const d = tmp();
    try {
      registerOwnedBlock(d, { blockId: "block:a", group: "g", name: "a", pid: 1, createdAt: 1 });
      registerOwnedBlock(d, { blockId: "block:b", group: "h", name: "b", pid: 1, createdAt: 1 });
      assert.deepEqual(listOwnedBlocks(d).map((r) => r.blockId).sort(), ["block:a", "block:b"]);
      unregisterOwnedBlock(d, "block:a");
      assert.deepEqual(listOwnedBlocks(d).map((r) => r.blockId), ["block:b"]);

      writeSessionState(d, {
        version: 1,
        group: { layerId: "layer:1", mode: "docked", restoreBounds: null },
        running: [{ id: "x", name: "scout", task: "t", blockId: "block:x", layerId: "layer:1", sessionFile: "/s.jsonl", startTime: 5, exitCodeFile: "/e", pidFile: "/p", interactive: false, entryCountBefore: 4 }],
        failed: [{ name: "w", blockId: "block:w", reason: "exit code 1", finishedAt: 9 }],
      });
      const back = readSessionState(d)!;
      assert.equal(back.group.mode, "docked");
      assert.equal(back.running[0].entryCountBefore, 4);
      assert.equal(back.failed[0].name, "w");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("serializes work under the file lock", async () => {
    const d = tmp();
    try {
      const order: string[] = [];
      const job = (name: string) =>
        withFileLock(d, "k", async () => {
          order.push(`${name}:start`);
          await new Promise((r) => setTimeout(r, 20));
          order.push(`${name}:end`);
        });
      await Promise.all([job("a"), job("b")]);
      assert.deepEqual(order, ["a:start", "a:end", "b:start", "b:end"]);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

// ── config.ts ───────────────────────────────────────────────────────────────

describe("config.ts", () => {
  it("defaults to columns and a floating layer with sane bounds", () => {
    const cfg = parseExtensionConfig({ status: { enabled: true } });
    assert.equal(cfg.layout.direction, "columns");
    assert.deepEqual(cfg.layout.bounds, DEFAULT_CONFIG.layout.bounds);
    assert.deepEqual(cfg.childExtensions, []);
    assert.equal(cfg.layout.startMinimized, false);
  });

  it("validates layout.startMinimized", () => {
    assert.equal(parseExtensionConfig({ layout: { startMinimized: true } }).layout.startMinimized, true);
    assert.throws(() => parseExtensionConfig({ layout: { startMinimized: "yes" } }), /startMinimized must be a boolean/);
  });

  it("accepts layout, childExtensions and toolExtensions", () => {
    const cfg = parseExtensionConfig(
      {
        layout: { direction: "rows", bounds: [0, 0.5, 1, 0.5] },
        childExtensions: ["~/ext/auth.ts", "npm:@x/pi-auth"],
        toolExtensions: { web_fetch: "/opt/web-fetch/index.ts" },
      },
      "test",
      "/base",
    );
    assert.equal(cfg.layout.direction, "rows");
    assert.deepEqual(cfg.layout.bounds, [0, 0.5, 1, 0.5]);
    assert.ok(cfg.childExtensions[0].endsWith("/ext/auth.ts") && !cfg.childExtensions[0].startsWith("~"));
    assert.equal(cfg.childExtensions[1], "npm:@x/pi-auth");
    assert.equal(cfg.toolExtensions.web_fetch, "/opt/web-fetch/index.ts");
  });

  it("rejects bad values with a clear message", () => {
    assert.throws(() => parseExtensionConfig({ layout: { direction: "grid" } }), /layout.direction/);
    assert.throws(() => parseExtensionConfig({ layout: { bounds: [0.5, 0.5, 0.8, 0.8] } }), /fit inside the window/);
    assert.throws(() => parseExtensionConfig({ layout: { size: 1 } }), /unsupported key/);
    assert.throws(() => parseExtensionConfig({ childExtensions: "x" }), /childExtensions/);
  });

  it("the committed example config parses", () => {
    const raw = JSON.parse(readFileSync(new URL("../config.json.example", import.meta.url), "utf8"));
    assert.doesNotThrow(() => parseExtensionConfig(raw));
  });
});

// ── launch scripts ──────────────────────────────────────────────────────────

describe("launch scripts", () => {
  it("unsets OSC7577_TOKEN, exports env, records PID and exit code", () => {
    const d = tmp();
    try {
      const script = testApi.buildLaunchScript({
        header: ["Subagent launch script for scout", "line\nbreak"],
        env: { PI_SUBAGENT_NAME: "scout's", OUT: join(d, "out.txt") },
        path: process.env.PATH,
        cwd: d,
        argv: ["/bin/sh", "-c", 'printf "%s|%s|%s" "$PI_SUBAGENT_NAME" "${OSC7577_TOKEN-unset}" "$PWD" > "$OUT"; exit 7'],
        exitCodeFile: join(d, "x.code"),
        pidFile: join(d, "x.pid"),
      });
      assert.match(script, /^#!\/bin\/bash\n/);
      assert.match(script, /\nunset OSC7577_TOKEN\n/);
      assert.ok(!script.includes("line\nbreak"), "header lines can't break out of comments");
      const path = join(d, "launch.sh");
      writeFileSync(path, script, { mode: 0o755 });
      const r = spawnSync("/bin/bash", [path], { env: { ...process.env, OSC7577_TOKEN: "secret" } });
      assert.equal(r.status, 7);
      const [name, token, pwd] = readFileSync(join(d, "out.txt"), "utf8").split("|");
      assert.equal(name, "scout's");
      assert.equal(token, "unset", "children must not see OSC7577_TOKEN");
      assert.equal(execFileSync("realpath", [pwd]).toString().trim(), execFileSync("realpath", [d]).toString().trim());
      assert.equal(readExitCodeFile(join(d, "x.code")), 7);
      assert.ok(Number(readFileSync(join(d, "x.pid"), "utf8")) > 0);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

// ── question status (subagent-done.ts) ──────────────────────────────────────

describe("ask_question program status", () => {
  function decode(seq: string): Record<string, string> {
    assert.ok(seq.startsWith("\x1b]7501;") && seq.endsWith("\x1b\\"));
    const body = seq.slice("\x1b]7501;".length, -2);
    return Object.fromEntries(body.split(":").map((p) => p.split("=").length > 1 ? [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)] : [p, ""]));
  }

  it("reports blocked/question with its own id and the first line as msg", () => {
    const seq = formatQuestionStatus("\nWhich DB\tshould I use?\nDetails: postgres vs sqlite", "worker");
    const kv = decode(seq);
    assert.equal(kv.state, "blocked");
    assert.equal(kv.kind, "question");
    assert.equal(kv.id, QUESTION_STATUS_ID);
    assert.match(kv.id, /^[A-Za-z0-9_.+-]{1,32}$/);
    assert.equal(Buffer.from(kv.msg, "base64").toString("utf8"), "Which DB should I use?");
    assert.equal(Buffer.from(kv.title, "base64").toString("utf8"), "Question from worker");
    for (const v of Object.values(kv)) assert.match(v, /^[A-Za-z0-9_.,+/=-]*$/, "values stay in the protocol's charset");
    assert.equal(decode(formatQuestionClear()).state, "clear");
  });

  it("respects the size limits for very long questions", () => {
    const seq = formatQuestionStatus("é".repeat(5000), "n".repeat(500));
    const kv = decode(seq);
    assert.ok(Buffer.byteLength(seq) <= 4096);
    assert.ok(kv.msg.length <= 2732);
    assert.ok(Buffer.from(kv.msg, "base64").length <= 2048);
    assert.ok(Buffer.from(kv.title, "base64").length <= 192);
    assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(Buffer.from(kv.msg, "base64").toString("utf8")));
  });

  function setup() {
    const handlers = new Map<string, Array<(...a: any[]) => any>>();
    const tools: any[] = [];
    const writes: string[] = [];
    const restoreWriter = __setStatusWriter((s) => writes.push(s));
    const dir = tmp();
    const saved = { s: process.env.PI_SUBAGENT_SESSION, a: process.env.PI_SUBAGENT_AUTO_EXIT, n: process.env.PI_SUBAGENT_NAME };
    process.env.PI_SUBAGENT_SESSION = join(dir, "s.jsonl");
    process.env.PI_SUBAGENT_AUTO_EXIT = "1";
    process.env.PI_SUBAGENT_NAME = "scout";
    subagentDoneExtension({
      on(e: string, h: any) {
        if (!handlers.has(e)) handlers.set(e, []);
        handlers.get(e)!.push(h);
      },
      registerTool(t: any) { tools.push(t); },
      registerShortcut() {}, registerCommand() {}, getAllTools() { return []; },
    } as any);
    const emit = (e: string, ...args: any[]) => (handlers.get(e) ?? []).forEach((h) => h(...args));
    const cleanup = () => {
      restoreWriter();
      for (const [k, v] of [["PI_SUBAGENT_SESSION", saved.s], ["PI_SUBAGENT_AUTO_EXIT", saved.a], ["PI_SUBAGENT_NAME", saved.n]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    };
    return { emit, tools, writes, dir, cleanup };
  }

  it("shows the question as blocked and clears it as soon as the answer arrives", async () => {
    const { emit, tools, writes, cleanup } = setup();
    try {
      emit("agent_start");
      await tools.find((t) => t.name === "ask_question").execute("c", { question: "Pick one?\nmore" }, undefined, undefined, {});
      assert.equal(writes.length, 1);
      assert.match(writes[0], /state=blocked:kind=question/);
      emit("input");
      assert.equal(writes.length, 2);
      assert.match(writes[1], /state=clear/);
      emit("agent_start"); // already cleared: no duplicate clear
      assert.equal(writes.length, 2);
    } finally {
      cleanup();
    }
  });

  it("auto-exit is decided at agent_settled, not agent_end", () => {
    const { emit, cleanup } = setup();
    try {
      let shutdown = 0;
      const ctx = { shutdown() { shutdown++; } };
      emit("agent_start");
      emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [] }] }, ctx);
      assert.equal(shutdown, 0, "agent_end alone must not exit (pi may retry or compact)");
      emit("agent_settled", { aborted: true }, ctx);
      assert.equal(shutdown, 0, "an abort leaves the session open");
      emit("agent_start");
      emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [] }] }, ctx);
      emit("agent_settled", { aborted: false }, ctx);
      assert.equal(shutdown, 1);
    } finally {
      cleanup();
    }
  });

  it("an error run writes the .exit sidecar before exiting", () => {
    const { emit, dir, cleanup } = setup();
    try {
      let shutdown = 0;
      emit("agent_start");
      emit("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: "529 overloaded", content: [] }] });
      emit("agent_settled", { aborted: false }, { shutdown() { shutdown++; } });
      assert.equal(shutdown, 1);
      const sidecar = JSON.parse(readFileSync(join(dir, "s.jsonl.exit"), "utf8"));
      assert.equal(sidecar.type, "error");
      assert.equal(sidecar.errorMessage, "529 overloaded");
    } finally {
      cleanup();
    }
  });

  it("running children keep the session open", () => {
    const key = Symbol.for("pi-subagents/running-children-count");
    const prev = (globalThis as any)[key];
    (globalThis as any)[key] = () => 2;
    const { emit, cleanup } = setup();
    try {
      let shutdown = 0;
      emit("agent_start");
      emit("agent_end", { messages: [] });
      emit("agent_settled", { aborted: false }, { shutdown() { shutdown++; } });
      assert.equal(shutdown, 0);
    } finally {
      (globalThis as any)[key] = prev;
      cleanup();
    }
  });
});

// ── finishing subagents ─────────────────────────────────────────────────────

describe("finishing subagents", () => {
  let fake: FakeRex;
  let restore: () => void;
  let d: string;
  const savedBlock = process.env.REX_BLOCK;
  const savedState = process.env.PI_REX_SUBAGENTS_STATE_DIR;

  beforeEach(() => {
    fake = new FakeRex();
    restore = __setRexRunner(fake.runner);
    d = tmp();
    process.env.REX_BLOCK = "block:main";
    process.env.PI_REX_SUBAGENTS_STATE_DIR = d;
    testApi.failedSubagents.clear();
    testApi.runningSubagents.clear();
    testApi.resetGroupContext();
  });
  afterEach(() => {
    restore();
    rmSync(d, { recursive: true, force: true });
    if (savedBlock === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = savedBlock;
    if (savedState === undefined) delete process.env.PI_REX_SUBAGENTS_STATE_DIR;
    else process.env.PI_REX_SUBAGENTS_STATE_DIR = savedState;
    testApi.failedSubagents.clear();
    testApi.runningSubagents.clear();
  });

  async function spawnRunning(name: string, sessionLines: object[] = []) {
    const ctx = makeCtx(d);
    const block = await spawnSubagentBlock(ctx, spec(name), { name });
    const sessionFile = join(d, `${name}.jsonl`);
    writeFileSync(sessionFile, sessionLines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return {
      id: name, name, task: "t", blockId: block.blockId, startTime: Date.now() - 2000, sessionFile,
      interactive: false, statusState: { source: "pi" },
    };
  }

  const assistant = (text: string) => ({ type: "message", id: "a", message: { role: "assistant", content: [{ type: "text", text }] } });

  it("success collects the result and closes the pane", async () => {
    const running = await spawnRunning("ok", [{ type: "session", id: "s1" }, assistant("all done")]);
    testApi.runningSubagents.set(running.id, running);
    const result = await testApi.finishSubagent(running, { kind: "exited", exitCode: 0 });
    assert.equal(result.status, "completed");
    assert.equal(result.summary, "all done");
    assert.ok(fake.closed.has(running.blockId));
    assert.equal(testApi.runningSubagents.size, 0);
  });

  it("failure keeps the pane open and marks it failed (counts as finished)", async () => {
    const running = await spawnRunning("bad", [{ type: "session", id: "s2" }]);
    testApi.runningSubagents.set(running.id, running);
    const result = await testApi.finishSubagent(running, { kind: "exited", exitCode: 2 });
    assert.equal(result.status, "failed");
    assert.equal(result.exitCode, 2);
    assert.ok(!fake.closed.has(running.blockId), "failed pane stays open");
    assert.equal(testApi.failedSubagents.get("bad").blockId, running.blockId);
    assert.equal(testApi.runningSubagents.size, 0, "a failed subagent no longer counts as running");
    assert.match(testApi.resolveResultPresentation(result, "bad"), /failed \(exit code 2\)/);
  });

  it("an error sidecar fails the run even with exit code 0", async () => {
    const running = await spawnRunning("err", [{ type: "session", id: "s3" }]);
    writeFileSync(`${running.sessionFile}.exit`, JSON.stringify({ type: "error", errorMessage: "overloaded" }));
    const result = await testApi.finishSubagent(running, { kind: "exited", exitCode: 0 });
    assert.equal(result.status, "failed");
    assert.equal(result.errorMessage, "overloaded");
    assert.ok(!fake.closed.has(running.blockId));
    assert.ok(!existsSync(`${running.sessionFile}.exit`));
  });

  it("a pane closed by hand is reported as cancelled", async () => {
    const running = await spawnRunning("gone");
    const result = await testApi.finishSubagent(running, { kind: "closed" });
    assert.equal(result.status, "cancelled");
    assert.match(testApi.resolveResultPresentation(result, "gone"), /was cancelled/);
    assert.ok(!listOwnedBlocks(d).some((r) => r.blockId === running.blockId));
  });

  it("a vanished pane with no recorded exit is reported as lost and stays resumable", async () => {
    const running = await spawnRunning("lost");
    const result = await testApi.finishSubagent(running, { kind: "lost" });
    assert.equal(result.status, "lost");
    const text = testApi.resolveResultPresentation(result, "lost");
    assert.match(text, /was lost/);
    assert.match(text, /subagent_message\(\{ name: "lost"/);
  });

  it("the widget shows failed subagents", () => {
    const lines = testApi.renderSubagentWidgetLines([], 60, [{ name: "bad", agent: "worker", blockId: "b", reason: "exit code 1", finishedAt: 0 }]);
    assert.ok(lines.some((l: string) => l.includes("failed bad")));
    assert.ok(lines[0].includes("1 failed"));
  });
});

describe("view actions with no panes", () => {
  it("dock/float with nothing open still switch the mode for the next spawn", async () => {
    const fake = new FakeRex();
    const restore = __setRexRunner(fake.runner);
    const d = tmp();
    try {
      const ctx = makeCtx(d);
      assert.match(await applyViewAction(ctx, "dock"), /new subagents will open docked/);
      assert.equal(ctx.group.mode, "docked");
      const a = await spawnSubagentBlock(ctx, spec("a"), { name: "a" });
      assert.deepEqual(fake.leaves(fake.windows[0].layers[0].layout), ["block:main", a.blockId]);
      await closeSubagentBlock(ctx, a.blockId);
      await applyViewAction(ctx, "float");
      assert.equal(ctx.group.mode, "floating");
      await spawnSubagentBlock(ctx, spec("b"), { name: "b" });
      assert.equal(fake.floatingLayers().length, 1);
    } finally {
      restore();
      rmSync(d, { recursive: true, force: true });
    }
  });
});
