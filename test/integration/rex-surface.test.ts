/**
 * Integration tests for the Rex surface layer (rex.ts) against a real Rex
 * server, in a scratch session. No LLM calls — fast and free.
 *
 *   npm run test:integration   (from a Rex terminal)
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  applyViewAction,
  closeSubagentBlock,
  createGroupState,
  focusSubagentBlock,
  pasteAndSubmit,
  rebalanceNow,
  spawnSubagentBlock,
  waitForBlock,
  type GroupContext,
} from "../../pi-extension/subagents/rex.ts";
import {
  api,
  cleanupTestEnv,
  createTestEnv,
  floatingLayers,
  leaves,
  openTab,
  readScreen,
  rex,
  rexAvailable,
  sleep,
  view,
  waitForScreen,
  type TestEnv,
} from "./harness.ts";

if (!rexAvailable()) {
  console.log("⚠️  Not inside Rex — skipping rex-surface integration tests (run from a Rex terminal).");
}

describe("rex-surface", { skip: !rexAvailable(), timeout: 120_000 }, () => {
  let env: TestEnv;
  let main: string;
  let ctx: GroupContext;
  let stateDir: string;

  before(async () => {
    env = createTestEnv("rex-surface");
    main = openTab(env, "main", ["/bin/sh", "-c", "exec sleep 86400"]);
    stateDir = mkdtempSync(join(tmpdir(), "rex-surface-state-"));
    ctx = {
      groupKey: `surface-${Date.now()}`,
      stateDir,
      isMain: true,
      group: createGroupState(),
      direction: "columns",
      bounds: [0.05, 0.05, 0.9, 0.85],
      enlargedBounds: [0.01, 0.01, 0.98, 0.98],
      parentBlockId: main,
    };
    await sleep(500);
  });

  after(() => {
    cleanupTestEnv(env);
    rmSync(stateDir, { recursive: true, force: true });
  });

  const focused = () => {
    const v = view(env);
    return v.windows.find((w: any) => leaves(w.layers[0].layout).includes(main))?.focused_block_id;
  };

  it("three parallel spawns share one floating layer, in equal columns, without moving focus", async () => {
    const before = focused();
    const blocks = await Promise.all(
      ["a", "b", "c"].map((n) =>
        spawnSubagentBlock(ctx, { label: `col-${n}`, command: ["/bin/sh", "-c", `echo COL_${n}; exec sleep 600`] }, { name: n }),
      ),
    );
    const layers = floatingLayers(env);
    assert.equal(layers.length, 1);
    assert.deepEqual(leaves(layers[0].layout).sort(), blocks.map((b) => b.blockId).sort());
    assert.equal(focused(), before, "focus unchanged");
    await rebalanceNow(ctx);
    const widths = (function w(node: any, f = 1): number[] {
      return node.block_id ? [f] : [...w(node.split.before, f * node.split.ratio), ...w(node.split.after, f * (1 - node.split.ratio))];
    })(floatingLayers(env)[0].layout);
    for (const x of widths) assert.ok(Math.abs(x - 1 / 3) < 0.01, `equal columns: ${widths}`);
    const labels = floatingLayers(env)[0].blocks.map((b: any) => b.label).sort();
    assert.deepEqual(labels, ["col-a", "col-b", "col-c"]);
  });

  it("minimize, restore, enlarge, dock and float act on the group", async () => {
    await applyViewAction(ctx, "minimize");
    assert.equal(floatingLayers(env)[0].state, "minimized");
    await applyViewAction(ctx, "restore");
    assert.ok(!floatingLayers(env)[0].state);
    const b0 = floatingLayers(env)[0].bounds;
    await applyViewAction(ctx, "enlarge");
    assert.deepEqual(floatingLayers(env)[0].bounds, ctx.enlargedBounds);
    await applyViewAction(ctx, "enlarge");
    assert.deepEqual(floatingLayers(env)[0].bounds, b0);
    await applyViewAction(ctx, "dock");
    assert.equal(floatingLayers(env).length, 0);
    const tiled = view(env).windows.flatMap((w: any) => w.layers.filter((l: any) => l.kind === "tiled" && leaves(l.layout).includes(main)))[0];
    assert.equal(leaves(tiled.layout).length, 4);
    await applyViewAction(ctx, "float");
    assert.equal(floatingLayers(env).length, 1);
    assert.equal(leaves(floatingLayers(env)[0].layout).length, 3);
  });

  it("startMinimized opens a new layer minimized without moving focus", async () => {
    const before = focused();
    const other = { ...ctx, groupKey: `${ctx.groupKey}-min`, group: createGroupState(), startMinimized: true };
    const known = new Set(floatingLayers(env).map((l: any) => l.layer_id));
    const { blockId } = await spawnSubagentBlock(other, { label: "min", command: ["/bin/sh", "-c", "sleep 60"] }, { name: "min" });
    const layer = floatingLayers(env).find((l: any) => !known.has(l.layer_id));
    assert.equal(layer?.state, "minimized");
    assert.equal(focused(), before);
    await closeSubagentBlock(other, blockId);
  });

  it("focus restores a minimized layer and focuses the pane", async () => {
    const target = leaves(floatingLayers(env)[0].layout)[1];
    await applyViewAction(ctx, "minimize");
    await focusSubagentBlock(ctx, target);
    assert.ok(!floatingLayers(env)[0].state);
    assert.equal(focused(), target);
    api(env.sessionId, "session.focus_block", { block_id: main });
  });

  it("reports exit codes from kept-open panes, even after the fact", async () => {
    const { blockId } = await spawnSubagentBlock(ctx, { label: "exit", command: ["/bin/sh", "-c", "exit 4"] }, { name: "exit" });
    assert.deepEqual(await waitForBlock(blockId), { kind: "exited", exitCode: 4 });
    await sleep(300);
    assert.deepEqual(await waitForBlock(blockId), { kind: "exited", exitCode: 4 }, "late wait still sees the exit");
    await closeSubagentBlock(ctx, blockId);
  });

  it("a pane closed by hand reports closed", async () => {
    const { blockId } = await spawnSubagentBlock(ctx, { label: "close", command: ["/bin/sh", "-c", "exec sleep 600"] }, { name: "close" });
    const waiting = waitForBlock(blockId);
    await sleep(300);
    rex(["block", "close", "-s", blockId, blockId]);
    assert.deepEqual(await waiting, { kind: "closed" });
  });

  it("pastes a multi-line message as one paste and presses Enter", async () => {
    const { blockId } = await spawnSubagentBlock(
      ctx,
      { label: "reader", command: ["/bin/bash", "-c", "read -r -d '' -t 30 X; printf 'GOT[%s]' \"$X\"; exec sleep 600"] },
      { name: "reader" },
    );
    await sleep(500);
    await pasteAndSubmit(blockId, "line one\nline two");
    await waitForScreen(blockId, /line two/, 10_000);
    assert.match(readScreen(blockId), /line one[\s\S]*line two/);
  });
});
