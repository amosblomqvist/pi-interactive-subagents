/**
 * The interactive "Subagents" box above the editor.
 *
 * Unfocused it only shows status. It takes keyboard focus from the shortcut, or
 * from a mouse press (fullscreen mode only; regular mode has no mouse events).
 * While focused: up/down or the wheel move the selection, Enter opens the
 * selected subagent's pane, Escape or the shortcut goes back to the editor. Any
 * other key also goes back to the editor and is typed there, so input is never
 * swallowed. Clicking a row opens it directly.
 */
import { getKeybindings, matchesKey, type Component, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

export const FOCUS_SHORTCUT = "ctrl+alt+s";

export interface SubagentWidgetOptions {
  /** Row names in display order. Row i is drawn on line i + 1, below the top border. */
  names(): string[];
  /** `selected` is the highlighted row, or null while the box is not focused. */
  render(width: number, selected: number | null): string[];
  onOpen(name: string): void;
  onDispose?(): void;
}

export class SubagentWidget implements Component {
  /** Set by the TUI when keyboard focus changes. */
  focused = false;
  private readonly tui: TUI;
  private readonly options: SubagentWidgetOptions;
  private previousFocus: Component | null = null;
  private selectedName: string | null = null;
  /** Last known position, used when the selected subagent finishes. */
  private selectedIndex = 0;

  constructor(tui: TUI, options: SubagentWidgetOptions) {
    this.tui = tui;
    this.options = options;
  }

  /** Move keyboard focus into the box. */
  focus(): void {
    if (this.focused) return;
    this.rememberFocus();
    this.tui.setFocus(this);
    this.tui.requestRender();
  }

  /** Give keyboard focus back to whatever had it before (normally the editor). */
  release(): void {
    if (!this.focused) return;
    this.tui.setFocus(this.previousFocus);
    this.previousFocus = null;
    this.tui.requestRender();
  }

  render(width: number): string[] {
    return this.options.render(width, this.focused ? this.currentIndex(this.options.names()) : null);
  }

  handleInput(data: string): void {
    const keys = getKeybindings();
    if (keys.matches(data, "tui.select.up")) this.move(-1);
    else if (keys.matches(data, "tui.select.down")) this.move(1);
    else if (keys.matches(data, "tui.select.confirm")) {
      const names = this.options.names();
      this.open(names[this.currentIndex(names)]);
    } else if (keys.matches(data, "tui.select.cancel") || matchesKey(data, FOCUS_SHORTCUT)) this.release();
    else {
      const target = this.previousFocus;
      this.release();
      target?.handleInput?.(data);
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const names = this.options.names();
    const row = event.y - 1;
    const onRow = row >= 0 && row < names.length;

    if (event.type === "wheel") {
      if (!this.focused || !event.wheelDelta) return undefined; // let the transcript scroll
      this.move(Math.sign(event.wheelDelta), false);
      return { handled: true };
    }
    if (event.type === "move") {
      if (!this.focused || !onRow || row === this.currentIndex(names)) return undefined;
      this.select(names, row);
      return { handled: true, render: true };
    }
    if (event.button !== "left") return undefined;
    if (event.type === "press") {
      if (onRow) this.select(names, row);
      this.rememberFocus();
      return { focus: true };
    }
    if (event.type === "click" && onRow) {
      // Open what was pressed, even if a row above it disappeared in between.
      this.open(names[this.currentIndex(names)]);
    }
    return { handled: true };
  }

  invalidate(): void {}

  dispose(): void {
    this.release();
    this.options.onDispose?.();
  }

  private rememberFocus(): void {
    const current = (this.tui as TUI & { getFocusedComponent?(): Component | null }).getFocusedComponent?.() ?? null;
    if (current !== this) this.previousFocus = current;
  }

  private currentIndex(names: string[]): number {
    const found = this.selectedName === null ? -1 : names.indexOf(this.selectedName);
    const index = found >= 0 ? found : Math.max(0, Math.min(this.selectedIndex, names.length - 1));
    this.select(names, index);
    return index;
  }

  private select(names: string[], index: number): void {
    this.selectedIndex = index;
    this.selectedName = names[index] ?? null;
  }

  private move(delta: number, wrap = true): void {
    const names = this.options.names();
    if (names.length === 0) return;
    const next = this.currentIndex(names) + delta;
    this.select(names, wrap ? (next + names.length) % names.length : Math.max(0, Math.min(next, names.length - 1)));
    this.tui.requestRender();
  }

  private open(name: string | undefined): void {
    this.release();
    if (name) this.options.onOpen(name);
  }
}
