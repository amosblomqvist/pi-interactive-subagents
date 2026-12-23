import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CURSOR_MARKER, KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import {
  AskPicker,
  answerSummary,
  formatAnswerForSubagent,
  formatAnswersForAgent,
  normalizeQuestions,
  openAskPicker,
  sanitizeText,
  stripRecommended,
  type AskQuestion,
  type PickerResult,
} from "../pi-extension/subagents/ask-user.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import subagentsExtension from "../pi-extension/subagents/index.ts";
import { initTheme } from "@earendil-works/pi-coding-agent";

initTheme();

const T = (subagentsModule as any).__test__;

// ── helpers ──

const KEYS = new KeybindingsManager(TUI_KEYBINDINGS);
const plainTheme = { fg: (_t: string, s: string) => s, bg: (_t: string, s: string) => s, bold: (s: string) => s };
const ansiTheme = {
  fg: (_t: string, s: string) => `\x1b[38;5;75m${s}\x1b[39m`,
  bg: (_t: string, s: string) => `\x1b[48;5;236m${s}\x1b[49m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[22m`,
};
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b_pi:c\x07/g, "");

function fakeTui(rows = 40) {
  return { requestRender() {}, terminal: { rows, columns: 120 } } as any;
}

const KEY = {
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  enter: "\r",
  esc: "\x1b",
  tab: "\t",
  shiftTab: "\x1b[Z",
  space: " ",
};

const STORAGE: AskQuestion = {
  question: "Where should the session cache live?",
  header: "Storage",
  multiSelect: false,
  options: [
    { label: "SQLite file (Recommended)", description: "Survives restarts, no server to run" },
    { label: "In memory", description: "Fastest, lost when the app stops" },
    { label: "Redis", description: "Shared between machines, needs a server" },
  ],
};

function makePicker(questions: AskQuestion[], opts: { rows?: number; theme?: any; asker?: string; ready?: boolean } = {}) {
  const clock = { t: 1_000_000 };
  const results: PickerResult[] = [];
  const picker = new AskPicker({
    questions,
    asker: opts.asker ?? "worker",
    theme: opts.theme ?? plainTheme,
    keys: KEYS,
    tui: fakeTui(opts.rows),
    done: (r) => results.push(r),
    now: () => clock.t,
  });
  if (opts.ready !== false) clock.t += 1000;
  const type = (...keys: string[]) => {
    for (const k of keys) picker.handleInput(k);
  };
  return { picker, results, clock, type };
}

function text(picker: AskPicker, width = 80): string {
  return picker.render(width).map(strip).join("\n");
}

// ── sanitizing ──

describe("sanitizeText", () => {
  it("strips ANSI escapes, OSC hyperlinks, control characters and bidi overrides", () => {
    const raw = "\x1b[31mRed\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x07 a\x07b\x00c \u202Eevil\u202C";
    const out = sanitizeText(raw);
    assert.equal(out, "Red link a b c evil");
    assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(out));
  });

  it("keeps newlines only in multiline mode and turns tabs into spaces", () => {
    assert.equal(sanitizeText("a\r\nb\tc\n\n\n\nd", { multiline: true }), "a\nb  c\n\nd");
    assert.equal(sanitizeText("a\nb\tc"), "a b c");
    assert.equal(sanitizeText(undefined), "");
    assert.equal(sanitizeText(42 as any), "42");
  });

  it("keeps accents and wide characters", () => {
    assert.equal(sanitizeText("Café 東京 é"), "Café 東京 é");
  });
});

describe("normalizeQuestions", () => {
  it("rejects empty, too many, textless or optionless questions", () => {
    assert.ok("error" in normalizeQuestions([]));
    assert.ok("error" in normalizeQuestions(undefined));
    assert.ok("error" in normalizeQuestions([1, 2, 3, 4, 5].map(() => STORAGE)));
    assert.ok("error" in normalizeQuestions([{ ...STORAGE, question: "  " }]));
    assert.ok("error" in normalizeQuestions([{ ...STORAGE, options: [{ label: "Other" }] }]));
  });

  it("drops model-made Other options, moves the recommended one first, caps at 4, sanitizes", () => {
    const r = normalizeQuestions([
      {
        question: "Pick\x1b[2J one?",
        header: "A very long header that keeps going on",
        options: [
          { label: "A" },
          { label: "Other (please specify)" },
          { label: "B (Recommended)", description: "best\x07" },
          { label: "C" },
          { label: "D" },
          { label: "E" },
          { label: "a" },
        ],
      },
    ]);
    assert.ok("questions" in r);
    const q = r.questions[0];
    assert.equal(q.question, "Pick one?");
    assert.ok(visibleWidth(q.header) <= 24);
    assert.deepEqual(q.options.map((o) => o.label), ["B (Recommended)", "A", "C", "D"]);
    assert.equal(q.options[0].description, "best");
    assert.equal(q.multiSelect, false);
  });

  it("falls back to Q1 when there is no header", () => {
    const r = normalizeQuestions([{ question: "x?", options: [{ label: "a" }, { label: "b" }], multiSelect: true }]);
    assert.ok("questions" in r);
    assert.equal(r.questions[0].header, "Q1");
    assert.equal(r.questions[0].multiSelect, true);
  });
});

// ── answer formatting ──

describe("answer formatting", () => {
  const single = { header: "Storage", question: "Where?", selected: ["SQLite file"] };
  const typed = { header: "Name", question: "Name it?", selected: [], other: "café\nsecond line" };
  const multi = { header: "Features", question: "Which?", selected: ["Auth", "Logs"], other: "metrics" };

  it("summarizes compactly for the transcript", () => {
    assert.equal(answerSummary(single), "SQLite file");
    assert.equal(answerSummary(typed, { oneLine: true }), "café … (+1 lines)");
    assert.equal(answerSummary(multi), "Auth, Logs, Other: metrics");
    assert.equal(stripRecommended("SQLite file (Recommended)"), "SQLite file");
  });

  it("gives the subagent the question and the exact answer", () => {
    const msg = formatAnswerForSubagent([single]);
    assert.match(msg, /user answered your question directly/i);
    assert.match(msg, /Question: Where\?\nAnswer: SQLite file/);
    const msg2 = formatAnswerForSubagent([typed]);
    assert.ok(msg2.includes("café\nsecond line"), "typed text arrives word for word");
    const msg3 = formatAnswerForSubagent([multi]);
    assert.match(msg3, /Selected: Auth; Logs/);
    assert.match(msg3, /Also wrote:\nmetrics/);
  });

  it("tells the agent what was chosen", () => {
    const t = formatAnswersForAgent([single, typed]);
    assert.match(t, /Storage — "Where\?": user chose "SQLite file"/);
    assert.match(t, /Name — "Name it\?": user typed their own answer:\n {4}café\n {4}second line/);
  });
});

// ── picker keys ──

describe("AskPicker keys", () => {
  it("moves with up/down (wrapping) and chooses with enter", () => {
    const { picker, results, type } = makePicker([STORAGE]);
    type(KEY.down, KEY.down, KEY.down, KEY.down); // wraps past Other back to the first option
    assert.match(text(picker), /❯ ● 1\. SQLite file/);
    type(KEY.up); // back to Other
    assert.match(text(picker), /❯ ● 4\. Other…/);
    type(KEY.up, KEY.enter);
    assert.deepEqual(results, [
      { kind: "answered", answers: [{ header: "Storage", question: STORAGE.question, selected: ["Redis"] }] },
    ]);
  });

  it("number keys pick directly; out-of-range numbers are ignored", () => {
    const { results, type } = makePicker([STORAGE]);
    type("9", "0");
    assert.equal(results.length, 0);
    type("1");
    assert.equal(results[0].kind, "answered");
    assert.deepEqual((results[0] as any).answers[0].selected, ["SQLite file"], "(Recommended) is stripped");
  });

  it("esc dismisses", () => {
    const { results, type } = makePicker([STORAGE]);
    type(KEY.esc);
    assert.deepEqual(results, [{ kind: "dismissed" }]);
    type(KEY.enter);
    assert.equal(results.length, 1, "nothing after finishing");
  });

  it("Other opens a text field; accents work; empty enter does nothing; esc keeps the draft", () => {
    const { picker, results, type } = makePicker([STORAGE]);
    type("4");
    assert.match(text(picker), /enter submit · shift\+enter new line · esc back/);
    type(KEY.enter);
    assert.equal(results.length, 0, "empty answer does nothing");
    type("c", "a", "f", "é");
    type(KEY.esc);
    assert.equal(results.length, 0);
    assert.match(text(picker), /“café”/, "typed text is kept on the Other row");
    type(KEY.enter); // reopen on Other (cursor stays there)
    type("!", KEY.enter);
    assert.deepEqual(results, [
      { kind: "answered", answers: [{ header: "Storage", question: STORAGE.question, selected: [], other: "café!" }] },
    ]);
  });

  it("a pasted multi-line answer arrives intact", () => {
    const { results, type } = makePicker([STORAGE]);
    type("4", "\x1b[200~first line\nsecond line\x1b[201~", KEY.enter);
    assert.equal((results[0] as any).answers[0].other, "first line\nsecond line");
  });

  it("multi-select: space toggles, Submit confirms, Other combines with options", () => {
    const q: AskQuestion = { ...STORAGE, header: "Stores", multiSelect: true };
    const { picker, results, type } = makePicker([q]);
    assert.match(text(picker), /\[ \] 1\. SQLite file/);
    type(KEY.space, KEY.down, KEY.down, KEY.space);
    let out = text(picker);
    assert.match(out, /\[x\] 1\. SQLite file/);
    assert.match(out, /\[x\] 3\. Redis/);
    type("3"); // number keys toggle in multi-select
    assert.match(text(picker), /\[ \] 3\. Redis/);
    type("4", "m", "e", "m", "o", KEY.enter); // Other: type and submit -> checked, back to options
    out = text(picker);
    assert.match(out, /\[x\] 4\. Other…/);
    assert.equal(results.length, 0);
    type(KEY.down, KEY.enter); // the Submit row
    assert.deepEqual(results, [
      { kind: "answered", answers: [{ header: "Stores", question: STORAGE.question, selected: ["SQLite file"], other: "memo" }] },
    ]);
  });

  it("multi-select Submit with nothing chosen warns instead of answering", () => {
    const { picker, results, type } = makePicker([{ ...STORAGE, multiSelect: true }]);
    type(KEY.up, KEY.enter);
    assert.equal(results.length, 0);
    assert.match(text(picker), /Pick at least one answer/);
  });

  it("several questions: tabs by header, go back and change, final Submit", () => {
    const q2: AskQuestion = { question: "Which port?", header: "Port", multiSelect: false, options: [{ label: "8080" }, { label: "3000" }] };
    const q3: AskQuestion = { question: "Log level?", header: "Logs", multiSelect: false, options: [{ label: "info" }, { label: "debug" }] };
    const { picker, results, type } = makePicker([STORAGE, q2, q3], { asker: "pi" });
    let out = text(picker);
    assert.match(out, /pi asks · Storage/);
    assert.match(out, /□ Storage .*□ Port .*□ Logs .*✓ Submit/);
    type("2"); // Storage -> In memory, advances to Port
    assert.match(text(picker), /pi asks · Port/);
    type("1"); // Port -> 8080, advances to Logs
    type(KEY.right); // skip Logs to Submit tab
    out = text(picker);
    assert.match(out, /Review your answers/);
    assert.match(out, /Logs: not answered/);
    type(KEY.enter); // jumps to the unanswered question
    assert.match(text(picker), /pi asks · Logs/);
    assert.match(text(picker), /Answer this question before submitting/);
    type("2"); // debug -> Submit tab
    type(KEY.shiftTab, KEY.shiftTab, KEY.shiftTab); // back to Storage
    assert.match(text(picker), /pi asks · Storage/);
    type("3"); // change to Redis, advances to Port
    type(KEY.tab, KEY.tab); // to Submit
    assert.equal(results.length, 0);
    type(KEY.enter);
    assert.deepEqual(
      (results[0] as any).answers.map((a: any) => [a.header, a.selected]),
      [["Storage", ["Redis"]], ["Port", ["8080"]], ["Logs", ["debug"]]],
    );
  });

  it("passes focus to the inner editor only while Other is open", () => {
    const { picker, type } = makePicker([STORAGE]);
    picker.focused = true;
    assert.ok(!picker.render(80).join("").includes(CURSOR_MARKER));
    type("4");
    assert.ok(picker.render(80).join("").includes(CURSOR_MARKER), "cursor marker for IME/dead keys");
    type(KEY.esc);
    assert.ok(!picker.render(80).join("").includes(CURSOR_MARKER));
  });

  it("closes from outside once; a pi UI reset (dispose) reports closed", async () => {
    const a = makePicker([STORAGE]);
    a.picker.closeExternally("settled");
    a.picker.closeExternally("again");
    assert.deepEqual(a.results, [{ kind: "closed", reason: "settled" }]);
    const b = makePicker([STORAGE]);
    b.picker.dispose();
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(b.results, [{ kind: "closed", reason: "ui-reset" }]);
  });
});

// ── dictation / injected text ──

describe("AskPicker dictation / injected text (pi-dictate)", () => {
  const MULTI: AskQuestion = { ...STORAGE, header: "Multi", multiSelect: true };

  it("does not expose .editor in options mode, exposes a working one in other mode", () => {
    const { picker, type } = makePicker([STORAGE]);
    assert.equal((picker as any).editor, undefined);
    type("4");
    const ed = (picker as any).editor;
    assert.ok(ed && typeof ed.getText === "function" && typeof ed.setText === "function");
    ed.setText("hello there");
    assert.equal(ed.getText(), "hello there");
    assert.match(text(picker), /hello there/, "setText re-renders (cache invalidated)");
    type(KEY.esc);
    assert.equal((picker as any).editor, undefined, "hidden again after leaving Other");
    assert.match(text(picker), /“hello there”/);
  });

  it("multi-char printable string in options mode lands in Other", () => {
    const { picker, results, type } = makePicker([STORAGE]);
    type("use postgres please");
    assert.equal(results.length, 0);
    assert.match(text(picker), /enter submit/);
    assert.match(text(picker), /use postgres please/);
    type(KEY.enter);
    assert.equal((results[0] as any).answers[0].other, "use postgres please");
  });

  it("appends to an existing Other draft and works in multiSelect", () => {
    const { picker, results, type } = makePicker([MULTI]);
    type("4", "abc", KEY.esc);
    type("def ghi");
    type(KEY.enter);
    assert.equal(results.length, 0);
    type(KEY.down, KEY.enter); // Submit row
    const r: any = results[0];
    assert.equal(r.answers[0].other, "abc def ghi");
  });

  it("appends directly through .editor while Other is open", () => {
    const { picker, results, type } = makePicker([STORAGE]);
    type("4", "ab");
    const ed = (picker as any).editor;
    ed.setText(ed.getText() + " cd");
    type(KEY.enter);
    assert.equal((results[0] as any).answers[0].other, "ab cd");
  });

  it("single chars and key sequences keep their shortcut meaning", () => {
    const { picker, results, type } = makePicker([STORAGE]);
    type("x", " ", "j", KEY.down);
    assert.equal(results.length, 0);
    assert.doesNotMatch(text(picker), /enter submit/);
    type("1");
    assert.equal(results[0].kind, "answered");
  });

  it("on the submit tab injected text is not lost silently and answers nothing", () => {
    const { picker, results, type } = makePicker([STORAGE, { ...STORAGE, header: "Two" }]);
    type("1", "1");
    assert.match(text(picker), /Review your answers/);
    type("some dictated words");
    assert.equal(results.length, 0);
    assert.match(text(picker), /Go to a question to dictate/);
    assert.match(text(picker), /Review your answers/);
  });

  it("is dropped by the typing guard while the picker has just opened", () => {
    const { picker, type } = makePicker([STORAGE], { ready: false });
    type("early words");
    assert.doesNotMatch(text(picker), /enter submit/);
  });
});

// ── typing guard ──

describe("AskPicker typing guard", () => {
  it("ignores input during the first 500 ms", () => {
    const { picker, results, clock } = makePicker([STORAGE], { ready: false });
    clock.t += 100;
    picker.handleInput("1");
    clock.t += 300;
    picker.handleInput(KEY.enter);
    assert.equal(results.length, 0);
    assert.match(text(picker), /keys unlock when you stop typing/);
  });

  it("then waits for a 300 ms pause in typing", () => {
    const { picker, results, clock } = makePicker([STORAGE], { ready: false });
    // The user keeps typing their draft across the 500 ms mark.
    for (let i = 0; i < 10; i++) {
      clock.t += 100;
      picker.handleInput("x");
    }
    clock.t += 200; // only 200 ms since the last key
    picker.handleInput("1");
    assert.equal(results.length, 0);
    clock.t += 299;
    picker.handleInput("1");
    assert.equal(results.length, 0, "each dropped key restarts the pause");
    clock.t += 300;
    assert.match(text(picker), /enter choose/);
    picker.handleInput("2");
    assert.deepEqual((results[0] as any).answers[0].selected, ["In memory"]);
  });

  it("swallows a paste that started while guarded", () => {
    const { picker, results, clock } = makePicker([STORAGE], { ready: false });
    clock.t += 100;
    picker.handleInput("\x1b[200~1\n");
    clock.t += 1000;
    picker.handleInput("2\r"); // rest of the same paste, long after
    picker.handleInput("\x1b[201~");
    assert.equal(results.length, 0);
    clock.t += 400;
    picker.handleInput("3");
    assert.deepEqual((results[0] as any).answers[0].selected, ["Redis"]);
  });
});

// ── rendering ──

describe("AskPicker rendering", () => {
  const long: AskQuestion = {
    question:
      "Where should the session cache live, considering that the service is deployed on three machines behind a load balancer and restarts nightly?",
    header: "Storage",
    multiSelect: false,
    options: [
      { label: "SQLite file (Recommended)", description: "Survives restarts, no server to run, but each machine gets its own copy of the cache" },
      { label: "In memory", description: "Fastest, lost when the app stops" },
      { label: "Redis", description: "Shared between machines, needs a server" },
    ],
  };

  for (const width of [40, 80, 200]) {
    it(`fits ${width} columns and wraps instead of cutting`, () => {
      for (const theme of [plainTheme, ansiTheme]) {
        const { picker, type } = makePicker([long], { theme });
        for (const state of ["options", "other"]) {
          if (state === "other") type("4", "x".repeat(300));
          const lines = picker.render(width);
          for (const l of lines) assert.ok(visibleWidth(l) <= width, `line wider than ${width}: ${JSON.stringify(strip(l))}`);
          const all = lines.map(strip).join(" ").replace(/[│ ]+/g, " ");
          if (state === "options") {
            assert.ok(all.includes("restarts nightly?"), "end of a long question is shown");
            assert.ok(all.includes("own copy of the cache"), "end of a long description is shown");
          }
          assert.ok(strip(lines[0]).startsWith("╭─ worker asks · Storage"));
          assert.ok(strip(lines.at(-1)!).startsWith("╰"));
        }
      }
    });
  }

  it("matches the boxed layout at 60 columns", () => {
    const { picker } = makePicker([STORAGE]);
    const out = picker.render(60).map(strip);
    assert.equal(out[0], "╭─ worker asks · Storage " + "─".repeat(34) + "╮");
    assert.equal(out[1], "│" + " ".repeat(58) + "│");
    assert.ok(out.includes("│  Where should the session cache live?" + " ".repeat(20) + "│"));
    assert.ok(out.some((l) => l.startsWith("│  ❯ ● 1. SQLite file (Recommended)")));
    assert.ok(out.some((l) => l.startsWith("│         Survives restarts, no server to run")));
    assert.ok(out.some((l) => l.startsWith("│    ○ 4. Other…")));
    assert.ok(out.some((l) => l.startsWith("│         Type your own answer")));
    assert.ok(out.some((l) => l.includes("↑↓ move · enter choose · 1-4 pick · esc dismiss")));
  });

  it("never exceeds tiny widths", () => {
    const { picker } = makePicker([long]);
    for (const w of [1, 5, 11, 12, 20]) {
      for (const l of picker.render(w)) assert.ok(visibleWidth(l) <= w, `width ${w}`);
    }
  });

  it("scrolls so the selected row stays visible when taller than the screen", () => {
    const { picker, type } = makePicker([long], { rows: 14 });
    const height = (w: number) => picker.render(w).length;
    assert.ok(height(40) <= 14 - 3 || height(40) <= 11, `box fits the screen: ${height(40)}`);
    type(KEY.up); // Other, at the bottom
    let out = picker.render(40).map(strip);
    assert.ok(out.some((l) => l.includes("❯ ● 4. Other")), "selected row visible after scrolling");
    assert.ok(out.some((l) => l.includes("↑") && l.includes("more")));
    type(KEY.down); // wraps to the top
    out = picker.render(40).map(strip);
    assert.ok(out.some((l) => l.includes("❯ ● 1. SQLite")));
  });

  it("strips control characters from agent text end to end", () => {
    const r = normalizeQuestions([{ question: "Q\x1b[2J\x1b]0;title\x07?", header: "H\x1b[31m", options: [{ label: "a\x07" }, { label: "b\x1b[1A" }] }]);
    assert.ok("questions" in r);
    const { picker } = makePicker(r.questions);
    const raw = picker.render(80).join("\n");
    assert.ok(!raw.includes("\x1b[2J") && !raw.includes("\x1b]0;") && !raw.includes("\x07") && !raw.includes("\x1b[1A"));
  });
});

// ── outcomes (runAskUser / tool) ──

describe("ask_user_question outcomes", () => {
  let dir: string;
  let sessionFile: string;
  let steered: { blockId: string; text: string }[];
  let customCalls: { options: any }[];
  let nextAction: ((done: (r: PickerResult) => void, component: any) => void) | null;
  const QUESTIONS = [
    {
      question: "Where should the session cache live?",
      header: "Storage",
      options: [{ label: "SQLite file (Recommended)" }, { label: "In memory" }],
    },
  ];

  function ctx(mode = "tui") {
    return {
      mode,
      hasUI: mode === "tui" || mode === "rpc",
      ui: {
        custom(factory: any, options: any) {
          customCalls.push({ options });
          return new Promise((resolve) => {
            const component = factory(fakeTui(), plainTheme, KEYS, resolve);
            const act = nextAction;
            nextAction = null;
            if (act) setTimeout(() => act(resolve, component), 0);
          });
        },
        notify() {},
        setWidget() {},
      },
    } as any;
  }

  function addRunning(name = "worker") {
    const running = {
      id: `id-${name}`,
      name,
      task: "t",
      blockId: `block:${name}`,
      startTime: Date.now(),
      sessionFile,
      statusState: {},
      interactive: false,
    };
    T.runningSubagents.set(running.id, running);
    writeFileSync(`${sessionFile}.asking`, "{}");
    return running;
  }

  const sender = async (blockId: string, text: string) => {
    steered.push({ blockId, text });
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ask-user-test-"));
    sessionFile = join(dir, "child.jsonl");
    steered = [];
    customCalls = [];
    nextAction = null;
    T.runningSubagents.clear();
    T.failedSubagents.clear();
    T.openPickers.clear();
    T.resetPickerChain();
    T.setPersistArtifactDir(dir);
  });

  afterEach(() => {
    T.runningSubagents.clear();
    T.failedSubagents.clear();
    T.setPersistArtifactDir(null);
    T.setLatestCtx(null);
    T.setLatestPi(null);
    rmSync(dir, { recursive: true, force: true });
  });

  const answer = (selected: string[], other?: string) => (done: (r: PickerResult) => void) =>
    done({
      kind: "answered",
      answers: [{ header: "Storage", question: QUESTIONS[0].question, selected, ...(other !== undefined ? { other } : {}) }],
    });

  it("answered with subagent: delivered word for word through the steering code; parent told not to resend", async () => {
    addRunning();
    nextAction = answer([], "café\nsecond line");
    const outcome = await T.runAskUser(ctx(), { questions: QUESTIONS, subagent: "worker" }, { steer: sender });
    assert.equal(outcome.kind, "answered");
    assert.equal(outcome.delivered, true);
    assert.equal(steered.length, 1);
    assert.equal(steered[0].blockId, "block:worker");
    assert.ok(steered[0].text.includes("Question: Where should the session cache live?"));
    assert.ok(steered[0].text.includes("café\nsecond line"));
    assert.match(steered[0].text, /user answered/i);
    assert.deepEqual(customCalls[0].options.blocked, { kind: "question", message: "Where should the session cache live?" });
    const r = T.askOutcomeResult(outcome, "worker");
    assert.match(r.content[0].text, /ALREADY DELIVERED/);
    assert.match(r.content[0].text, /Do not send it again/);
    assert.equal(r.terminate, undefined);
    assert.deepEqual(T.readPendingPickers(), [], "no leftover record");
  });

  it("delivery fails: answer kept and returned, with the reason; not resumed", async () => {
    addRunning();
    nextAction = answer(["SQLite file"]);
    const outcome = await T.runAskUser(ctx(), { questions: QUESTIONS, subagent: "worker" }, {
      steer: async () => {
        throw new Error("rex down");
      },
    });
    assert.equal(outcome.delivered, false);
    assert.match(outcome.deliveryError, /rex down/);
    const r = T.askOutcomeResult(outcome, "worker");
    assert.match(r.content[0].text, /SQLite file/);
    assert.match(r.content[0].text, /NOT delivered/);
    assert.match(r.content[0].text, /not resumed/);
  });

  it("subagent finished between the answer and delivery: answer returned, nothing resumed", async () => {
    const running = addRunning();
    nextAction = (done) => {
      T.runningSubagents.delete(running.id);
      answer(["In memory"])(done);
    };
    const outcome = await T.runAskUser(ctx(), { questions: QUESTIONS, subagent: "worker" }, { steer: sender });
    assert.equal(outcome.kind, "answered");
    assert.equal(outcome.delivered, false);
    assert.match(outcome.deliveryError, /finished/);
    assert.equal(steered.length, 0);
  });

  it("answered without subagent: choices returned to the agent", async () => {
    nextAction = answer(["SQLite file"]);
    const outcome = await T.runAskUser(ctx(), { questions: QUESTIONS }, { steer: sender });
    assert.equal(outcome.kind, "answered");
    assert.equal(steered.length, 0);
    const r = T.askOutcomeResult(outcome);
    assert.match(r.content[0].text, /The user answered:\nStorage — .*chose "SQLite file"/);
    assert.equal(customCalls.length, 1);
  });

  it("esc: not an answer; ends the turn; subagent stays parked", async () => {
    addRunning();
    nextAction = (done) => done({ kind: "dismissed" });
    const outcome = await T.runAskUser(ctx(), { questions: QUESTIONS, subagent: "worker" }, { steer: sender });
    const r = T.askOutcomeResult(outcome, "worker");
    assert.equal(r.terminate, true);
    assert.match(r.content[0].text, /do not guess/);
    assert.match(r.content[0].text, /do not ask again/);
    assert.match(r.content[0].text, /still waiting/);
    assert.equal(steered.length, 0);
    assert.ok(existsSync(`${sessionFile}.asking`), "the subagent is still asking");
    assert.deepEqual(T.readPendingPickers(), [], "a dismissal is not re-asked");
  });

  it("answered in the subagent's pane while open: picker closes, parent told why", async () => {
    addRunning();
    nextAction = () => unlinkSync(`${sessionFile}.asking`);
    const outcome = await T.runAskUser(ctx(), { questions: QUESTIONS, subagent: "worker" }, { steer: sender });
    assert.equal(outcome.kind, "settled");
    assert.match(outcome.reason, /already got an answer/);
    assert.equal(steered.length, 0);
    assert.match(T.askOutcomeResult(outcome, "worker").content[0].text, /No answer needed/);
  });

  it("subagent exits or its pane closes while open: picker closes", async () => {
    const running = addRunning();
    nextAction = () => T.runningSubagents.delete(running.id);
    const outcome = await T.runAskUser(ctx(), { questions: QUESTIONS, subagent: "worker" }, { steer: sender });
    assert.equal(outcome.kind, "settled");
    assert.match(outcome.reason, /no longer running/);
  });

  it("already settled before opening: no picker", async () => {
    const running = addRunning();
    running.askedAt = Date.now();
    unlinkSync(`${sessionFile}.asking`);
    const outcome = await T.runAskUser(ctx(), { questions: QUESTIONS, subagent: "worker" }, { steer: sender });
    assert.equal(outcome.kind, "settled");
    assert.equal(customCalls.length, 0);
    const gone = await T.runAskUser(ctx(), { questions: QUESTIONS, subagent: "nobody" }, { steer: sender });
    assert.equal(gone.kind, "settled");
    assert.equal(customCalls.length, 0);
  });

  it("tool aborted: picker closes, the question is asked again once when idle, never twice", async () => {
    addRunning();
    const abort = new AbortController();
    nextAction = () => abort.abort();
    const outcome = await T.runAskUser(ctx(), { questions: QUESTIONS, subagent: "worker" }, { signal: abort.signal, steer: sender });
    assert.equal(outcome.kind, "interrupted");
    assert.equal(outcome.willReask, true);
    assert.equal(T.readPendingPickers().length, 1, "record kept for the re-ask");
    assert.match(T.askOutcomeResult(outcome, "worker").content[0].text, /ask the user again once/);

    // Re-ask (as agent_settled / session_start do): interrupted again -> not re-asked a second time.
    const sent: any[] = [];
    T.setLatestPi({ sendMessage: (m: any, o: any) => sent.push({ m, o }) });
    const c = ctx();
    T.setLatestCtx(c);
    nextAction = (done) => done({ kind: "closed", reason: "shutdown" });
    T.reaskInterruptedPickers({ sendMessage: (m: any, o: any) => sent.push({ m, o }) }, sender);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(customCalls.length, 2, "asked again once");
    assert.deepEqual(T.readPendingPickers(), []);
    T.reaskInterruptedPickers({ sendMessage() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(customCalls.length, 2, "never a third time");
  });

  it("after /reload or restart: asked again once, answer delivered, parent gets a note without a new turn", async () => {
    addRunning();
    writeFileSync(
      join(dir, "ask-pickers.json"),
      JSON.stringify([{ id: "old", subagent: "worker", sessionFile, questions: normalizeQuestions(QUESTIONS).questions, openedAt: 1 }]),
    );
    const sent: any[] = [];
    T.setLatestCtx(ctx());
    nextAction = answer(["In memory"]);
    const pi = { sendMessage: (m: any, o: any) => sent.push({ m, o }) };
    T.reaskInterruptedPickers(pi, sender);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(customCalls.length, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].m.customType, "ask_user_answer");
    assert.equal(sent[0].o.triggerTurn, false);
    assert.match(sent[0].m.content, /Asked again/);
    assert.match(sent[0].m.content, /ALREADY DELIVERED/);
    assert.equal(steered.length, 1);
    assert.match(steered[0].text, /Answer: In memory/);
    assert.deepEqual(T.readPendingPickers(), []);
  });

  it("a subagent that is no longer waiting is not asked again", async () => {
    addRunning();
    unlinkSync(`${sessionFile}.asking`);
    writeFileSync(
      join(dir, "ask-pickers.json"),
      JSON.stringify([{ id: "old", subagent: "worker", sessionFile, questions: normalizeQuestions(QUESTIONS).questions, openedAt: 1 }]),
    );
    T.setLatestCtx(ctx());
    T.reaskInterruptedPickers({ sendMessage() {} });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(customCalls.length, 0);
    assert.deepEqual(T.readPendingPickers(), []);
  });

  it("no TUI (print, json, rpc): clear unavailable result, never opens anything", async () => {
    for (const mode of ["print", "json", "rpc"]) {
      const outcome = await T.runAskUser(ctx(mode), { questions: QUESTIONS }, {});
      assert.equal(outcome.kind, "unavailable");
      assert.match(T.askOutcomeResult(outcome).content[0].text, /unavailable.*plain text/);
    }
    assert.equal(customCalls.length, 0);
  });

  it("invalid questions: error result", async () => {
    const outcome = await T.runAskUser(ctx(), { questions: [] }, {});
    const r = T.askOutcomeResult(outcome);
    assert.equal(r.isError, true);
  });

  it("two questions at once: pickers open one after the other, each answer to its own subagent", async () => {
    const a = addRunning("alpha");
    const otherFile = join(dir, "beta.jsonl");
    const b = { ...a, id: "id-beta", name: "beta", blockId: "block:beta", sessionFile: otherFile };
    T.runningSubagents.set(b.id, b);
    writeFileSync(`${otherFile}.asking`, "{}");
    const pending: Array<(r: PickerResult) => void> = [];
    const c = {
      mode: "tui",
      hasUI: true,
      ui: {
        custom(factory: any, options: any) {
          customCalls.push({ options });
          return new Promise((resolve) => {
            factory(fakeTui(), plainTheme, KEYS, resolve);
            pending.push(resolve);
          });
        },
      },
    } as any;
    const first = T.runAskUser(c, { questions: QUESTIONS, subagent: "alpha" }, { steer: sender });
    const second = T.runAskUser(c, { questions: QUESTIONS, subagent: "beta" }, { steer: sender });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(customCalls.length, 1, "second picker waits");
    answer(["SQLite file"])(pending[0]);
    await first;
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(customCalls.length, 2);
    answer(["In memory"])(pending[1]);
    await second;
    assert.deepEqual(steered.map((s) => [s.blockId, /Answer: (.*)/.exec(s.text)?.[1]]), [
      ["block:alpha", "SQLite file"],
      ["block:beta", "In memory"],
    ]);
  });

  it("openAskPicker closes a picker that is closed before it mounts", async () => {
    let resolveIt: any;
    const ui = {
      custom(factory: any) {
        return new Promise((resolve) => {
          resolveIt = resolve;
          setTimeout(() => factory(fakeTui(), plainTheme, KEYS, resolve), 5);
        });
      },
    };
    const p = openAskPicker(ui as any, { questions: normalizeQuestions(QUESTIONS).questions as any, asker: "pi" });
    p.close("aborted");
    assert.deepEqual(await p.result, { kind: "closed", reason: "aborted" });
    assert.ok(resolveIt);
  });
});

// ── registration and the subagent_question message ──

describe("ask_user_question registration", () => {
  function load(env: string | undefined, tools: any[] = []) {
    const saved = process.env.PI_SUBAGENT_SESSION;
    if (env === undefined) delete process.env.PI_SUBAGENT_SESSION;
    else process.env.PI_SUBAGENT_SESSION = env;
    const registered: any[] = [];
    const handlers: Record<string, any[]> = {};
    const renderers: Record<string, any> = {};
    try {
      subagentsExtension({
        on(e: string, h: any) {
          (handlers[e] ??= []).push(h);
        },
        registerTool(t: any) {
          registered.push(t);
        },
        registerCommand() {},
        registerShortcut() {},
        registerMessageRenderer(n: string, r: any) {
          renderers[n] = r;
        },
        sendMessage() {},
        sendUserMessage() {},
        getAllTools() {
          return tools;
        },
      } as any);
    } finally {
      if (saved === undefined) delete process.env.PI_SUBAGENT_SESSION;
      else process.env.PI_SUBAGENT_SESSION = saved;
      T.setLatestPi(null);
    }
    return { registered, handlers, renderers };
  }

  it("is registered in the main session, sequential, with the documented schema", () => {
    const { registered } = load(undefined);
    const tool = registered.find((t) => t.name === "ask_user_question");
    assert.ok(tool);
    assert.equal(tool.executionMode, "sequential");
    const qs = tool.parameters.properties.questions;
    assert.equal(qs.minItems, 1);
    assert.equal(qs.maxItems, 4);
    assert.deepEqual(Object.keys(qs.items.properties), ["question", "header", "options", "multiSelect"]);
    assert.equal(qs.items.properties.options.minItems, 2);
    assert.equal(qs.items.properties.options.maxItems, 4);
    assert.ok(tool.parameters.properties.subagent);
    assert.match(tool.description, /instead of asking the user in prose/);
    assert.match(tool.description, /should I continue/);
    assert.match(tool.description, /Recommended/);
    assert.ok(tool.promptGuidelines.every((g: string) => g.includes("ask_user_question") || g.includes("subagent_question")));
  });

  it("is never registered in a subagent", () => {
    const { registered } = load("/tmp/some-child.jsonl");
    assert.ok(!registered.some((t) => t.name === "ask_user_question"));
  });

  it("stays out of the way when another extension already has the name", () => {
    const { registered, handlers } = load(undefined, [{ name: "ask_user_question", sourceInfo: { path: "/elsewhere/ext.ts" } }]);
    assert.ok(!registered.some((t) => t.name === "ask_user_question"));
    const notes: string[] = [];
    for (const h of handlers.session_start ?? []) {
      try {
        h({}, { ui: { notify: (m: string) => notes.push(m) } });
      } catch {}
    }
    assert.ok(notes.some((n) => n.includes("/elsewhere/ext.ts")));
  });

  it("renders a compact answer line in the transcript", () => {
    const { registered } = load(undefined);
    const tool = registered.find((t) => t.name === "ask_user_question");
    const result = T.askOutcomeResult(
      { kind: "answered", answers: [{ header: "Storage", question: "q", selected: ["SQLite file"] }], delivered: true },
      "worker",
    );
    const lines = tool.renderResult(result, {}, plainTheme, {}).render(80).map((l: string) => l.trim());
    assert.ok(lines.includes("✓ Storage: SQLite file"));
    assert.ok(lines.some((l: string) => l.includes("delivered to worker")));
  });

  it("subagent_question message carries the options and the answer-or-ask instructions", () => {
    const dir = mkdtempSync(join(tmpdir(), "ask-msg-"));
    const sent: any[] = [];
    try {
      T.setLatestPi({ sendMessage: (m: any, o: any) => sent.push({ m, o }) });
      const running: any = { id: "x", name: "worker", agent: "worker", sessionFile: join(dir, "s.jsonl"), startTime: Date.now() };
      writeFileSync(
        `${running.sessionFile}.ask`,
        JSON.stringify({ question: "Where should\x1b[2J the cache live?", options: [{ label: "SQLite file", description: "Survives restarts" }, { label: "Redis" }] }),
      );
      T.deliverPendingQuestion(running);
      assert.ok(!existsSync(`${running.sessionFile}.ask`));
      const { m, o } = sent[0];
      assert.equal(m.customType, "subagent_question");
      assert.equal(o.triggerTurn, true);
      assert.match(m.content, /Suggested answers:\n1\. SQLite file — Survives restarts\n2\. Redis/);
      assert.match(m.content, /answer with subagent_message\(\{ name: "worker"/);
      assert.match(m.content, /call ask_user_question with subagent: "worker"/);
      assert.match(m.content, /do not send it again/);
      assert.ok(!m.content.includes("\x1b"));
      assert.deepEqual(m.details.options, [{ label: "SQLite file", description: "Survives restarts" }, { label: "Redis" }]);
      assert.ok(running.askedAt > 0);

      // Old-style .ask without options still works.
      writeFileSync(`${running.sessionFile}.ask`, JSON.stringify({ question: "Open question?" }));
      T.deliverPendingQuestion(running);
      assert.ok(!sent[1].m.content.includes("Suggested answers"));
      assert.equal(sent[1].m.details.options, undefined);

      // The renderer shows the options.
      const { renderers } = load(undefined);
      const comp = renderers.subagent_question(sent[0].m, { expanded: true }, plainTheme);
      const out = comp.render(80).join("\n");
      assert.match(out, /1\. SQLite file — Survives restarts/);
      assert.match(out, /2\. Redis/);
      const collapsed = renderers.subagent_question(sent[0].m, { expanded: false }, plainTheme).render(80).join("\n");
      assert.match(collapsed, /1\. SQLite file {2}2\. Redis/);
    } finally {
      T.setLatestPi(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
