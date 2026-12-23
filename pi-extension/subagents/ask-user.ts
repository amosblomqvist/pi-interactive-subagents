/**
 * The `ask_user_question` picker: a boxed list of 2–4 suggested answers plus
 * "Other", drawn inline in place of the chatbox (`ctx.ui.custom()`), in the
 * style of pi-omp-chatbox's paste menu.
 *
 * Pure parts (sanitizing, normalizing, formatting) are exported for tests; the
 * component takes its clock, theme, keybindings and TUI by injection.
 */
import {
  Editor,
  type Component,
  type EditorTheme,
  type Focusable,
  type TUI,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

// ── Types ──

export interface AskOption {
  label: string;
  description?: string;
}

export interface AskQuestion {
  question: string;
  header: string;
  options: AskOption[];
  multiSelect: boolean;
}

export interface QuestionAnswer {
  header: string;
  question: string;
  /** Chosen option labels, without the "(Recommended)" suffix. */
  selected: string[];
  /** Text typed under "Other", exactly as entered (trimmed at the ends). */
  other?: string;
}

export type PickerResult =
  | { kind: "answered"; answers: QuestionAnswer[] }
  | { kind: "dismissed" }
  | { kind: "closed"; reason: string };

/**
 * Marker a subagent keeps next to its session file while an `ask_question` is
 * unanswered (written on ask, removed when any reply lands or it exits). The
 * parent reads it to notice a question answered in the subagent's own pane.
 */
export function askingMarkerPath(sessionFile: string): string {
  return `${sessionFile}.asking`;
}

export const MAX_QUESTIONS = 4;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;
export const OPEN_GUARD_MS = 500;
export const QUIET_GUARD_MS = 300;

// ── Sanitizing ──

// CSI, OSC (BEL or ST terminated), DCS/SOS/PM/APC strings, and 2-byte escapes.
const ANSI_RE =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[PX^_][^\x1b]*(?:\x1b\\)?|[@-Z\\-_])|\x9b[0-?]*[ -/]*[@-~]/g;
// Bidi overrides/isolates can reorder what the user sees.
const BIDI_RE = /[\u202a-\u202e\u2066-\u2069]/g;

/** Text from an agent, safe to draw: no escapes, no control characters. Keeps newlines when `multiline`. */
export function sanitizeText(input: unknown, opts: { multiline?: boolean } = {}): string {
  let text = typeof input === "string" ? input : input == null ? "" : String(input);
  text = text.replace(ANSI_RE, "").replace(BIDI_RE, "").replace(/\r\n?/g, "\n").replace(/\t/g, "  ");
  if (opts.multiline) {
    text = text
      .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "")
      .split("\n")
      .map((l) => l.replace(/\s+$/, ""))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n");
    return text.trim();
  }
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
}

const RECOMMENDED_RE = /\s*\(recommended\)\s*$/i;
const OTHER_RE = /^(other|something else|type (your|my) own( answer)?|custom( answer)?)\s*([.…:(\-–—].*)?$/i;

export function stripRecommended(label: string): string {
  return label.replace(RECOMMENDED_RE, "").trim() || label;
}

/** First non-empty line, collapsed to one line. */
export function firstLine(text: string): string {
  return (text.split("\n").find((l) => l.trim()) ?? "").replace(/\s+/g, " ").trim();
}

function fitHeader(header: string, max = 24): string {
  return visibleWidth(header) <= max ? header : truncateToWidth(header, max, "…");
}

/**
 * Validate and clean the tool's `questions`: sanitize all text, drop any
 * "Other" option the model added (the picker adds its own), move a
 * "(Recommended)" option to the top, and cap counts.
 */
export function normalizeQuestions(raw: unknown): { questions: AskQuestion[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: "`questions` must contain 1 to 4 questions." };
  if (raw.length > MAX_QUESTIONS) return { error: `At most ${MAX_QUESTIONS} questions per call.` };
  const out: AskQuestion[] = [];
  for (let i = 0; i < raw.length; i++) {
    const q = raw[i] as any;
    const question = sanitizeText(q?.question, { multiline: true });
    if (!question) return { error: `Question ${i + 1} has no text.` };
    const header = fitHeader(sanitizeText(q?.header) || `Q${i + 1}`);
    const seen = new Set<string>();
    let options: AskOption[] = [];
    for (const o of Array.isArray(q?.options) ? q.options : []) {
      const label = sanitizeText(o?.label);
      if (!label || OTHER_RE.test(label) || seen.has(label.toLowerCase())) continue;
      seen.add(label.toLowerCase());
      const description = sanitizeText(o?.description);
      options.push(description ? { label, description } : { label });
    }
    if (options.length === 0) {
      return { error: `Question ${i + 1} ("${header}") needs ${MIN_OPTIONS} to ${MAX_OPTIONS} options (not counting "Other", which is added automatically).` };
    }
    options = options.slice(0, MAX_OPTIONS);
    const rec = options.findIndex((o) => RECOMMENDED_RE.test(o.label));
    if (rec > 0) options = [options[rec], ...options.slice(0, rec), ...options.slice(rec + 1)];
    out.push({ question, header, options, multiSelect: q?.multiSelect === true });
  }
  return { questions: out };
}

// ── Answer formatting ──

/** Compact answer text: "SQLite file", "A, B", "Other: …". */
export function answerSummary(a: QuestionAnswer, opts: { oneLine?: boolean } = {}): string {
  const parts = [...a.selected];
  if (a.other !== undefined) {
    const other = opts.oneLine ? oneLinePreview(a.other) : a.other;
    parts.push(parts.length > 0 || !opts.oneLine ? `Other: ${other}` : other);
  }
  return parts.join(", ");
}

function oneLinePreview(text: string, max = 80): string {
  const lines = text.split("\n");
  let first = lines[0] ?? "";
  if (visibleWidth(first) > max) first = truncateToWidth(first, max, "…");
  return lines.length > 1 ? `${first} … (+${lines.length - 1} lines)` : first;
}

/** Plain text of the user's answers, for the agent's tool result. */
export function formatAnswersForAgent(answers: QuestionAnswer[]): string {
  return answers
    .map((a) => {
      const chosen = a.selected.length > 0 ? a.selected.map((s) => `"${s}"`).join(", ") : "";
      const typed = a.other !== undefined ? `typed their own answer:\n${indent(a.other)}` : "";
      const what = [chosen && `chose ${chosen}`, typed].filter(Boolean).join(" and ");
      return `${a.header} — "${firstLine(a.question)}": user ${what}`;
    })
    .join("\n");
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");
}

/** The message steered into the subagent: its question and the user's answer, word for word. */
export function formatAnswerForSubagent(answers: QuestionAnswer[]): string {
  const head = "The user answered your question directly (through the orchestrator's question picker).";
  const blocks = answers.map((a) => {
    const lines = [`Question: ${a.question}`];
    if (a.selected.length === 1 && a.other === undefined) lines.push(`Answer: ${a.selected[0]}`);
    else {
      if (a.selected.length > 0) lines.push(`Selected: ${a.selected.join("; ")}`);
      if (a.other !== undefined) {
        lines.push(a.selected.length > 0 ? "Also wrote:" : "Answer (written by the user):", a.other);
      }
    }
    return lines.join("\n");
  });
  return [head, ...blocks].join("\n\n");
}

// ── The picker component ──

export interface PickerTheme {
  fg(token: any, text: string): string;
  bg(token: any, text: string): string;
  bold(text: string): string;
}

export interface PickerKeys {
  matches(data: string, id: any): boolean;
  getKeys?(id: any): string[];
}

export interface AskPickerOptions {
  questions: AskQuestion[];
  /** Who asks: a subagent's name, or "pi". */
  asker: string;
  theme: PickerTheme;
  keys: PickerKeys;
  tui: TUI;
  done: (result: PickerResult) => void;
  now?: () => number;
  openGuardMs?: number;
  quietGuardMs?: number;
}

type Row = { kind: "option"; index: number } | { kind: "other" } | { kind: "submit" };

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** True for a multi-character string with no control/escape characters (typed-text injection, not a key). */
export function isInjectedText(data: string): boolean {
  return data.length > 1 && data.trim() !== "" && !/[\x00-\x1f\x7f-\x9f]/.test(data);
}

export class AskPicker implements Component, Focusable {
  private readonly qs: AskQuestion[];
  private readonly asker: string;
  private readonly theme: PickerTheme;
  private readonly keys: PickerKeys;
  private readonly tui: TUI;
  private readonly onDone: (result: PickerResult) => void;
  private readonly now: () => number;
  private readonly openGuardMs: number;
  private readonly quietGuardMs: number;
  private readonly inner: Editor;

  private tab = 0;
  private readonly cursor: number[];
  private readonly chosen: (number | null)[];
  private readonly checked: Set<number>[];
  private readonly otherText: string[];
  private readonly answered: boolean[];
  private mode: "options" | "other" = "options";
  private warning = "";
  private scroll = 0;
  private finished = false;
  private _focused = false;

  private readonly openedAt: number;
  private lastInputAt = Number.NEGATIVE_INFINITY;
  private guardPaste = false;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private cache: { width: number; lines: string[] } | null = null;

  constructor(opts: AskPickerOptions) {
    this.qs = opts.questions;
    this.asker = sanitizeText(opts.asker) || "pi";
    this.theme = opts.theme;
    this.keys = opts.keys;
    this.tui = opts.tui;
    this.onDone = opts.done;
    this.now = opts.now ?? Date.now;
    this.openGuardMs = opts.openGuardMs ?? OPEN_GUARD_MS;
    this.quietGuardMs = opts.quietGuardMs ?? QUIET_GUARD_MS;
    this.cursor = this.qs.map(() => 0);
    this.chosen = this.qs.map(() => null);
    this.checked = this.qs.map(() => new Set<number>());
    this.otherText = this.qs.map(() => "");
    this.answered = this.qs.map(() => false);
    this.openedAt = this.now();

    const t = this.theme;
    const editorTheme: EditorTheme = {
      borderColor: (s) => t.fg("accent", s),
      selectList: {
        selectedPrefix: (s) => t.fg("accent", s),
        selectedText: (s) => t.fg("accent", s),
        description: (s) => t.fg("muted", s),
        scrollInfo: (s) => t.fg("dim", s),
        noMatch: (s) => t.fg("warning", s),
      },
    };
    this.inner = new Editor(this.tui, editorTheme, { paddingX: 0 });
    this.inner.onSubmit = (text) => this.submitOther(text);
    this.scheduleReadyRender(this.openGuardMs);
  }

  /**
   * Text-input surface for external injectors (e.g. the pi-dictate extension
   * resolves `focused.editor` and does `getText()/setText()`). Only exposed
   * while "Other" is open: while in options mode the inner editor is hidden, and
   * openOther() resets it, so anything written there would be silently lost.
   * setText refreshes the picker (its render cache would otherwise go stale).
   */
  get editor(): { getText(): string; setText(text: string): void } | undefined {
    if (this.mode !== "other" || this.finished) return undefined;
    return {
      getText: () => this.inner.getText(),
      setText: (text: string) => {
        if (this.mode !== "other" || this.finished) return;
        this.inner.setText(text);
        this.refresh();
      },
    };
  }

  // Focusable: pass focus to the inner editor so the hardware cursor (IME,
  // dead keys) lands in the text field while it is open.
  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    this.inner.focused = value && this.mode === "other";
  }

  /** Close from outside (subagent answered elsewhere, abort, shutdown). */
  closeExternally(reason: string): void {
    this.finish({ kind: "closed", reason });
  }

  dispose(): void {
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = null;
    // pi's UI reset (reload, session switch) disposes without done(): report it.
    if (!this.finished) {
      setTimeout(() => this.finish({ kind: "closed", reason: "ui-reset" }), 0);
    }
  }

  invalidate(): void {
    this.cache = null;
    this.inner.invalidate?.();
  }

  // ── state helpers ──

  private get onSubmitTab(): boolean {
    return this.qs.length > 1 && this.tab === this.qs.length;
  }

  private rows(q: number): Row[] {
    const rows: Row[] = this.qs[q].options.map((_, index) => ({ kind: "option", index }) as Row);
    rows.push({ kind: "other" });
    if (this.qs[q].multiSelect) rows.push({ kind: "submit" });
    return rows;
  }

  private finish(result: PickerResult): void {
    if (this.finished) return;
    this.finished = true;
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = null;
    this.inner.focused = false;
    this.onDone(result);
  }

  private refresh(): void {
    this.cache = null;
    this.tui.requestRender();
  }

  isReady(at = this.now()): boolean {
    return at - this.openedAt >= this.openGuardMs && at - this.lastInputAt >= this.quietGuardMs;
  }

  private scheduleReadyRender(ms: number): void {
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = setTimeout(() => {
      this.readyTimer = null;
      if (this.finished) return;
      const at = this.now();
      if (!this.isReady(at)) {
        const wait = Math.max(this.openGuardMs - (at - this.openedAt), this.quietGuardMs - (at - this.lastInputAt), 10);
        this.scheduleReadyRender(wait);
        return;
      }
      this.refresh();
    }, Math.max(0, ms));
    (this.readyTimer as any).unref?.();
  }

  private buildAnswers(): QuestionAnswer[] {
    return this.qs.map((q, i) => {
      const base = { header: q.header, question: q.question };
      if (!q.multiSelect) {
        const c = this.chosen[i];
        if (c === q.options.length) return { ...base, selected: [], other: this.otherText[i] };
        return { ...base, selected: c === null ? [] : [stripRecommended(q.options[c].label)] };
      }
      const picked = [...this.checked[i]].sort((a, b) => a - b);
      const selected = picked.filter((k) => k < q.options.length).map((k) => stripRecommended(q.options[k].label));
      const hasOther = picked.includes(q.options.length) && this.otherText[i].trim() !== "";
      return hasOther ? { ...base, selected, other: this.otherText[i] } : { ...base, selected };
    });
  }

  private advance(): void {
    this.warning = "";
    if (this.qs.length === 1) {
      this.finish({ kind: "answered", answers: this.buildAnswers() });
      return;
    }
    this.goToTab(this.tab + 1);
  }

  private goToTab(tab: number): void {
    const n = this.qs.length + 1;
    this.tab = ((tab % n) + n) % n;
    this.mode = "options";
    this.inner.focused = false;
    this.warning = "";
    this.scroll = 0;
  }

  private openOther(q: number): void {
    this.mode = "other";
    this.cursor[q] = this.qs[q].options.length;
    this.inner.setText(this.otherText[q]);
    this.inner.focused = this._focused;
    this.warning = "";
  }

  private submitOther(text: string): void {
    const q = this.tab;
    if (this.mode !== "other" || q >= this.qs.length) return;
    if (!text.trim()) {
      // An empty answer does nothing (the editor already cleared itself).
      return;
    }
    this.otherText[q] = text;
    this.mode = "options";
    this.inner.focused = false;
    const otherIndex = this.qs[q].options.length;
    if (this.qs[q].multiSelect) {
      this.checked[q].add(otherIndex);
      this.refresh();
      return;
    }
    this.chosen[q] = otherIndex;
    this.answered[q] = true;
    this.advance();
    if (!this.finished) this.refresh();
  }

  private toggle(q: number, index: number): void {
    const set = this.checked[q];
    if (set.has(index)) set.delete(index);
    else set.add(index);
    // Changing a multi-select answer after confirming keeps it answered only if it is non-empty.
    if (this.answered[q] && set.size === 0) this.answered[q] = false;
    this.warning = "";
  }

  private activateRow(q: number, row: Row, via: "confirm" | "number" | "space"): void {
    const question = this.qs[q];
    if (row.kind === "submit") {
      if (via !== "confirm") return;
      if (this.checked[q].size === 0) {
        this.warning = "Pick at least one answer, or press esc to dismiss.";
        return;
      }
      this.answered[q] = true;
      this.advance();
      return;
    }
    if (row.kind === "other") {
      const idx = question.options.length;
      if (question.multiSelect && via === "space" && this.otherText[q].trim()) {
        this.toggle(q, idx);
        return;
      }
      this.openOther(q);
      return;
    }
    if (question.multiSelect) {
      this.toggle(q, row.index);
      return;
    }
    if (via === "space") return;
    this.chosen[q] = row.index;
    this.answered[q] = true;
    this.advance();
  }

  // ── input ──

  handleInput(data: string): void {
    if (this.finished) return;
    const at = this.now();

    // Typing guard: drop everything until the picker has been open a moment
    // and the user has paused, so keys meant for the draft never answer.
    if (this.guardPaste || !this.isReady(at)) {
      if (data.includes(PASTE_START)) this.guardPaste = true;
      if (data.includes(PASTE_END)) this.guardPaste = false;
      this.lastInputAt = at;
      this.scheduleReadyRender(this.quietGuardMs);
      return;
    }

    if (this.mode === "other") {
      if (this.keys.matches(data, "tui.select.cancel")) {
        this.otherText[this.tab] = this.inner.getExpandedText();
        this.mode = "options";
        this.inner.focused = false;
        this.refresh();
        return;
      }
      this.inner.handleInput(data);
      if (!this.finished) this.refresh();
      return;
    }

    if (this.keys.matches(data, "tui.select.cancel")) {
      this.finish({ kind: "dismissed" });
      return;
    }

    // Injected text (dictation, e.g. pi-dictate calls handleInput with the whole
    // transcript): a multi-char string of printable characters is never a key
    // sequence, so route it into "Other". Single chars stay shortcuts (1-9, space...).
    if (isInjectedText(data)) {
      if (this.onSubmitTab) {
        this.warning = "Go to a question to dictate or type an answer.";
        this.refresh();
        return;
      }
      const q = this.tab;
      const existing = this.otherText[q];
      this.openOther(q);
      const sep = existing && !/\s$/.test(existing) ? " " : "";
      this.inner.setText(existing + sep + data);
      this.refresh();
      return;
    }

    if (this.qs.length > 1) {
      if (this.keys.matches(data, "tui.input.tab") || this.keys.matches(data, "tui.editor.cursorRight")) {
        this.goToTab(this.tab + 1);
        this.refresh();
        return;
      }
      if (matchesKey(data, "shift+tab") || this.keys.matches(data, "tui.editor.cursorLeft")) {
        this.goToTab(this.tab - 1);
        this.refresh();
        return;
      }
    }

    if (this.onSubmitTab) {
      if (this.keys.matches(data, "tui.select.confirm")) {
        const missing = this.answered.findIndex((a) => !a);
        if (missing === -1) {
          this.finish({ kind: "answered", answers: this.buildAnswers() });
          return;
        }
        this.goToTab(missing);
        this.warning = "Answer this question before submitting.";
        this.refresh();
      }
      return;
    }

    const q = this.tab;
    const rows = this.rows(q);
    if (this.keys.matches(data, "tui.select.up")) {
      this.cursor[q] = (this.cursor[q] - 1 + rows.length) % rows.length;
    } else if (this.keys.matches(data, "tui.select.down")) {
      this.cursor[q] = (this.cursor[q] + 1) % rows.length;
    } else if (this.keys.matches(data, "tui.select.confirm")) {
      this.activateRow(q, rows[this.cursor[q]], "confirm");
    } else if (this.qs[q].multiSelect && (data === " " || matchesKey(data, "space"))) {
      this.activateRow(q, rows[this.cursor[q]], "space");
    } else if (/^[1-9]$/.test(data)) {
      const n = Number(data) - 1;
      const pickable = rows.filter((r) => r.kind !== "submit");
      if (n >= pickable.length) return;
      this.cursor[q] = n;
      this.activateRow(q, pickable[n], "number");
    } else {
      return;
    }
    if (!this.finished) this.refresh();
  }

  // ── render ──

  private keyLabel(id: string, fallback: string): string {
    const k = this.keys.getKeys?.(id)?.[0];
    if (!k) return fallback;
    const map: Record<string, string> = { up: "↑", down: "↓", left: "←", right: "→", escape: "esc", enter: "enter", tab: "tab" };
    return map[k] ?? k;
  }

  private helpText(): string {
    const esc = this.keyLabel("tui.select.cancel", "esc");
    const enter = this.keyLabel("tui.select.confirm", "enter");
    if (this.mode === "other") {
      return `${this.keyLabel("tui.input.submit", "enter")} submit · ${this.keyLabel("tui.input.newLine", "shift+enter")} new line · ${esc} back`;
    }
    const tabs = this.qs.length > 1 ? ` · ${this.keyLabel("tui.input.tab", "tab")}/←→ questions` : "";
    if (this.onSubmitTab) return `${enter} submit all${tabs} · ${esc} dismiss`;
    const q = this.qs[this.tab];
    const n = q.options.length + 1;
    const move = `${this.keyLabel("tui.select.up", "↑")}${this.keyLabel("tui.select.down", "↓")} move`;
    if (q.multiSelect) return `${move} · space toggle · 1-${n} toggle · ${enter} on Submit${tabs} · ${esc} dismiss`;
    return `${move} · ${enter} choose · 1-${n} pick${tabs} · ${esc} dismiss`;
  }

  render(width: number): string[] {
    if (this.cache && this.cache.width === width) return this.cache.lines;
    const lines = this.renderLines(Math.max(1, width));
    const safe = lines.map((l) => (visibleWidth(l) > width ? truncateToWidth(l, Math.max(0, width), "") : l));
    this.cache = { width, lines: safe };
    return safe;
  }

  private renderLines(width: number): string[] {
    const t = this.theme;
    const border = (s: string) => t.fg("borderAccent", s);
    const boxed = width >= 12;
    const inner = boxed ? width - 2 : width;
    const pad = boxed ? (inner >= 30 ? 2 : 1) : 0;
    const cw = Math.max(1, inner - pad * 2);
    const ready = this.isReady();

    const row = (content: string, highlight = false): string => {
      const fill = " ".repeat(Math.max(0, cw - visibleWidth(content)));
      let body = " ".repeat(pad) + content + fill + " ".repeat(pad);
      if (highlight) body = t.bg("selectedBg", body);
      return boxed ? border("│") + body + border("│") : body;
    };
    const wrap = (text: string, w: number) => wrapTextWithAnsi(text, Math.max(1, w));
    const wrapPrefixed = (prefix: string, text: string, color: (s: string) => string): string[] => {
      const pw = visibleWidth(prefix);
      if (pw >= cw - 1) return wrap(color(prefix + text), cw);
      const parts = wrap(text, cw - pw);
      return parts.map((p, i) => (i === 0 ? color(prefix) : " ".repeat(pw)) + color(p));
    };

    // Title
    const header = this.onSubmitTab ? "Submit" : this.qs[this.tab].header;
    const titleText = `${this.asker} asks · ${header}`;
    const top: string[] = [];
    if (boxed) {
      const title = truncateToWidth(titleText, Math.max(1, inner - 4), "…");
      const fill = Math.max(0, inner - 3 - visibleWidth(title));
      top.push(border("╭─ ") + t.bold(t.fg("borderAccent", title)) + border(` ${"─".repeat(fill)}╮`));
    } else {
      top.push(t.bold(t.fg("borderAccent", truncateToWidth(titleText, width, "…"))));
    }

    // Body: [line, highlighted]
    const body: { text: string; hl: boolean }[] = [];
    const push = (text: string, hl = false) => body.push({ text, hl });
    let focusStart = 0;
    let focusEnd = 0;
    push("");

    if (this.qs.length > 1) {
      const tabs = this.qs.map((q, i) => {
        const mark = this.answered[i] ? "■" : "□";
        const label = ` ${mark} ${q.header} `;
        if (i === this.tab) return t.bg("selectedBg", t.fg("text", label));
        return t.fg(this.answered[i] ? "success" : "muted", label);
      });
      const allDone = this.answered.every(Boolean);
      const submit = " ✓ Submit ";
      tabs.push(this.onSubmitTab ? t.bg("selectedBg", t.fg("text", submit)) : t.fg(allDone ? "success" : "dim", submit));
      for (const l of wrap(tabs.join(" "), cw)) push(l);
      push("");
    }

    if (this.onSubmitTab) {
      for (const l of wrap(t.bold(t.fg("accent", "Review your answers")), cw)) push(l);
      push("");
      const answers = this.buildAnswers();
      this.qs.forEach((q, i) => {
        const value = this.answered[i]
          ? t.fg("text", answerSummary(answers[i], { oneLine: true }))
          : t.fg("warning", "not answered");
        const prefix = `${this.answered[i] ? "✓" : "·"} ${q.header}: `;
        for (const l of wrapPrefixed(prefix, value, (s) => s)) push(l);
      });
      focusStart = 0;
      focusEnd = body.length - 1;
    } else {
      const qi = this.tab;
      const q = this.qs[qi];
      for (const para of q.question.split("\n")) {
        if (!para) push("");
        else for (const l of wrap(t.fg("text", para), cw)) push(l);
      }
      push("");
      const rows = this.rows(qi);
      rows.forEach((r, ri) => {
        const isCursor = this.cursor[qi] === ri;
        const hl = isCursor && (this.mode === "options" || r.kind === "other");
        const start = body.length;
        const lead = isCursor ? "❯ " : "  ";
        let mark = "";
        let label = "";
        let desc = "";
        if (r.kind === "submit") {
          label = "Submit";
          const count = this.checked[qi].size;
          desc = count > 0 ? `${count} selected` : "Select at least one";
          mark = q.multiSelect ? "    " : "";
          const prefix = `${lead}${mark}`;
          for (const l of wrapPrefixed(prefix, label, (s) => t.fg(hl ? "accent" : "success", t.bold(s)))) push(l, hl);
          for (const l of wrapPrefixed(" ".repeat(visibleWidth(prefix)), desc, (s) => t.fg("muted", s))) push(l, hl);
        } else {
          const idx = r.kind === "option" ? r.index : q.options.length;
          if (q.multiSelect) mark = this.checked[qi].has(idx) ? "[x] " : "[ ] ";
          else mark = isCursor ? "● " : "○ ";
          const num = `${idx + 1}. `;
          if (r.kind === "option") {
            label = q.options[idx].label;
            desc = q.options[idx].description ?? "";
          } else {
            label = "Other…";
            const typed = this.otherText[qi];
            desc = typed.trim() ? `“${oneLinePreview(typed, 60)}”` : "Type your own answer";
          }
          const prefix = `${lead}${mark}${num}`;
          const color = (s: string) => t.fg(hl ? "accent" : "text", s);
          for (const l of wrapPrefixed(prefix, label, color)) push(l, hl);
          if (desc && !(r.kind === "other" && this.mode === "other")) {
            const ind = " ".repeat(visibleWidth(prefix));
            for (const l of wrapPrefixed(ind, desc, (s) => t.fg("muted", s))) push(l, hl);
          }
          if (r.kind === "other" && this.mode === "other") {
            const ind = " ".repeat(Math.min(visibleWidth(prefix), Math.max(0, cw - 8)));
            for (const l of this.inner.render(Math.max(4, cw - visibleWidth(ind)))) push(ind + l);
          }
        }
        if (isCursor) {
          focusStart = start;
          focusEnd = body.length - 1;
        }
      });
    }
    if (this.warning) {
      push("");
      for (const l of wrap(t.fg("warning", this.warning), cw)) push(l);
      focusEnd = body.length - 1;
    }
    push("");

    // Footer
    const help = ready ? this.helpText() : "keys unlock when you stop typing…";
    const footer = wrap(t.fg("dim", help), cw).map((l) => row(l));
    const bottom = boxed ? [border(`╰${"─".repeat(inner)}╯`)] : [];

    // Scroll the body so the focused row stays visible when the box is taller than the screen.
    const rowsAvail = Math.max(8, (this.tui.terminal?.rows ?? 40) - 3);
    const fixed = top.length + footer.length + bottom.length;
    let visible = body;
    if (fixed + body.length > rowsAvail) {
      const win = Math.max(1, rowsAvail - fixed - 2);
      if (focusStart < this.scroll) this.scroll = focusStart;
      if (focusEnd >= this.scroll + win) this.scroll = Math.min(focusStart, focusEnd - win + 1);
      this.scroll = Math.max(0, Math.min(this.scroll, body.length - win));
      const above = this.scroll;
      const below = Math.max(0, body.length - this.scroll - win);
      visible = [
        { text: above > 0 ? t.fg("dim", `↑ ${above} more`) : "", hl: false },
        ...body.slice(this.scroll, this.scroll + win),
        { text: below > 0 ? t.fg("dim", `↓ ${below} more`) : "", hl: false },
      ];
    } else {
      this.scroll = 0;
    }

    return [...top, ...visible.map((b) => row(b.text, b.hl)), ...footer, ...bottom];
  }
}

// ── Opening the picker ──

export interface PickerUI {
  custom<T>(
    factory: (tui: TUI, theme: any, keybindings: any, done: (result: T) => void) => Component & { dispose?(): void },
    options?: { blocked?: { kind: "question" | "permission" | "auth"; message?: string } },
  ): Promise<T>;
}

export interface OpenPicker {
  result: Promise<PickerResult>;
  close(reason: string): void;
}

/** Open the picker inline in place of the editor; `close()` ends it from outside. */
export function openAskPicker(
  ui: PickerUI,
  opts: { questions: AskQuestion[]; asker: string; now?: () => number },
): OpenPicker {
  let picker: AskPicker | null = null;
  let pendingClose: string | null = null;
  const message = truncateToWidth(firstLine(opts.questions[0]?.question ?? "Question") || "Question", 200, "…");
  const result = Promise.resolve(
    ui.custom<PickerResult>(
      (tui, theme, keybindings, done) => {
        picker = new AskPicker({ questions: opts.questions, asker: opts.asker, theme, keys: keybindings, tui, done, now: opts.now });
        if (pendingClose !== null) {
          const reason = pendingClose;
          setTimeout(() => picker?.closeExternally(reason), 0);
        }
        return picker;
      },
      { blocked: { kind: "question", message } },
    ),
  ).then((r) => r ?? ({ kind: "closed", reason: "ui-unavailable" } as PickerResult));
  return {
    result,
    close(reason: string) {
      if (picker) picker.closeExternally(reason);
      else pendingClose = reason;
    },
  };
}
