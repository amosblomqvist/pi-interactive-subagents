/**
 * Integration tests for the full subagent lifecycle in Rex.
 *
 * These spawn REAL pi sessions with REAL LLM calls (Claude Haiku by default),
 * in a scratch Rex session that is killed afterwards. Each test opens a tab
 * running a parent pi with this working tree's extension, gives it a task that
 * uses the subagent tools, and checks the outcome through marker files, the
 * Rex view and program status.
 *
 * Cost: a few cents per run. Duration: a few minutes.
 *
 *   npm run test:integration   (from a Rex terminal)
 *
 * Configuration:
 *   PI_TEST_MODEL     — model for the parent pi (default: anthropic/claude-haiku-5-5)
 *   PI_TEST_TIMEOUT   — per-wait timeout in ms (default: 180000)
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  api,
  blockExists,
  cleanupTestEnv,
  createTestEnv,
  floatingLayers,
  leaves,
  PI_TIMEOUT,
  readScreen,
  rex,
  rexAvailable,
  rexJson,
  startPi,
  trackTempFile,
  uniqueId,
  waitFor,
  waitForFile,
  deliveredResults,
  waitForScreen,
  type TestEnv,
} from "./harness.ts";

if (!rexAvailable()) {
  console.log("⚠️  Not inside Rex — skipping subagent lifecycle integration tests.");
}

describe("subagent-lifecycle", { skip: !rexAvailable(), timeout: PI_TIMEOUT * 4 }, () => {
  let env: TestEnv;

  before(() => {
    env = createTestEnv("subagent-lifecycle");
  });

  after(() => {
    cleanupTestEnv(env);
  });

  it("spawns a subagent that writes a file, delivers its result, and closes its pane", async () => {
    const id = uniqueId();
    const marker = `/tmp/pi-integ-echo-${id}.txt`;
    trackTempFile(env, marker);
    const sid = `echo${id}`;
    startPi(
      env,
      [
        `Call the subagent tool with agent "test-echo", name "echo-${id}",`,
        `task "Run this bash command: echo PASS_${id} > ${marker}".`,
        `After the result arrives, reply INTEGRATION_COMPLETE.`,
      ].join(" "),
      { sessionId: sid },
    );
    const content = await waitForFile(marker, PI_TIMEOUT, /PASS/);
    assert.ok(content.includes(`PASS_${id}`));
    const results = await waitFor(() => {
      const r = deliveredResults(sid).filter((m) => m.details?.name === `echo-${id}`);
      return r.length ? r : null;
    }, PI_TIMEOUT, "the result to be delivered");
    assert.equal(results.length, 1, "delivered exactly once");
    assert.equal(results[0].details.status, "completed");
    await waitFor(() => floatingLayers(env).length === 0, 30_000, "the subagent layer to close");
  });

  it("spawns two subagents in parallel into one floating layer", async () => {
    const id = uniqueId();
    const fileA = `/tmp/pi-integ-para-${id}-a.txt`;
    const fileB = `/tmp/pi-integ-para-${id}-b.txt`;
    trackTempFile(env, fileA);
    trackTempFile(env, fileB);
    const parent = startPi(
      env,
      [
        `Call the subagent tool TWICE in parallel in this single turn, both with agent "test-echo":`,
        `name "para-a-${id}" task "Run: echo DONE_A > ${fileA}; sleep 10",`,
        `name "para-b-${id}" task "Run: echo DONE_B > ${fileB}; sleep 10".`,
        `Then end your turn.`,
      ].join(" "),
    );
    const layer = await waitFor(() => {
      const l = floatingLayers(env).find((x) => x.blocks.length === 2);
      return l ?? null;
    }, PI_TIMEOUT, "both subagents in one layer");
    assert.deepEqual(layer.blocks.map((b: any) => b.label).sort(), [`para-a-${id}`, `para-b-${id}`]);
    const parentWindow = api(env.sessionId, "session.view", {}).windows.find((w: any) =>
      leaves(w.layers[0].layout).includes(parent),
    );
    assert.equal(parentWindow.focused_block_id, parent, "spawning never moves focus");
    await Promise.all([waitForFile(fileA, PI_TIMEOUT, /DONE_A/), waitForFile(fileB, PI_TIMEOUT, /DONE_B/)]);
  });

  it("a question shows as blocked in Rex and the reply reaches the subagent", async () => {
    const id = uniqueId();
    const sid = `ask${id}`;
    const parent = startPi(
      env,
      [
        `Call the subagent tool with agent "test-ask", name "ask-${id}", task "Ask: What is the code word?".`,
        `When it asks, do NOT answer: say WAITING and end your turn.`,
      ].join(" "),
      { sessionId: sid },
    );
    const blockId = await waitFor(() => {
      for (const l of floatingLayers(env)) {
        const b = l.blocks.find((x: any) => x.label === `ask-${id}`);
        if (b) return b.block_id as string;
      }
      return null;
    }, PI_TIMEOUT, "the asking subagent");
    const record = await waitFor(() => {
      const r = rexJson(["block", "call", "-s", blockId, "-b", blockId, "program_status"]);
      return r.records.find((x: any) => x.id === "pi-subagent.question") ?? null;
    }, PI_TIMEOUT, "the blocked/question record");
    assert.equal(record.state, "blocked");
    assert.equal(record.kind, "question");
    assert.equal(record.msg, "What is the code word?");

    api(parent, "block.event", {
      block_id: parent,
      event: { type: "paste", payload: { text: `Answer ask-${id} with: pineapple. When its result arrives, reply ASK_DONE plus its final message.` } },
    });
    rex(["send-key", "-s", parent, "-b", parent, "enter"]);
    await waitFor(() => {
      if (!blockExists(blockId)) return true;
      const r = rexJson(["block", "call", "-s", blockId, "-b", blockId, "program_status"]);
      return !r.records.some((x: any) => x.id === "pi-subagent.question");
    }, 60_000, "the question record to clear");
    const result = await waitFor(
      () => deliveredResults(sid).find((m) => m.details?.name === `ask-${id}`) ?? null,
      PI_TIMEOUT,
      "the asker's result",
    );
    assert.match(String(result.content), /pineapple/i, "the reply reached the subagent");
  });

  it("a failed subagent keeps its pane open", async () => {
    const id = uniqueId();
    const parent = startPi(
      env,
      `Call the subagent tool with agent "test-fail", name "fail-${id}", task "Run exactly this bash command: kill -9 $PPID". End your turn.`,
    );
    await waitForScreen(parent, new RegExp(`fail-${id}[\\s\\S]*failed \\(exit`), PI_TIMEOUT);
    const pane = floatingLayers(env).flatMap((l) => l.blocks).find((b: any) => b.label === `fail-${id}`);
    assert.ok(pane && blockExists(pane.block_id), "failed pane stays open");
    assert.match(readScreen(parent), /\/subagents-clear/);
  });
});
