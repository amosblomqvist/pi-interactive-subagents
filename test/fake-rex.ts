/**
 * An in-memory stand-in for the Rex server, driven through the same `rex`
 * argument arrays rex.ts sends. It models one session with windows, a tiled
 * layer, floating layers and binary splits — enough to exercise layout logic
 * (spawn, even-out, minimize, dock/float, focus) without a real Rex.
 */
import type { RexResult } from "../pi-extension/subagents/rex.ts";
import type { LayoutNode } from "../pi-extension/subagents/rex.ts";

interface Layer {
  layer_id: string;
  kind: "tiled" | "floating";
  bounds: number[];
  state: "minimized" | null;
  layout: LayoutNode | null;
}

interface Window {
  window_id: string;
  focused_block_id: string | null;
  layers: Layer[];
}

export interface Call {
  method: string;
  params: any;
}

export class FakeRex {
  sessionId = "session:fake";
  windows: Window[];
  calls: Call[] = [];
  closed = new Set<string>();
  exits = new Map<string, number>();
  labels = new Map<string, string>();
  pastes: Array<{ blockId: string; text: string }> = [];
  keys: Array<{ blockId: string; key: string }> = [];
  private n = 0;
  /** Delay applied to every call, to surface races between parallel spawns. */
  delayMs = 0;

  readonly mainBlock: string;

  constructor(mainBlock = "block:main") {
    this.mainBlock = mainBlock;
    this.windows = [
      {
        window_id: "window:1",
        focused_block_id: mainBlock,
        layers: [{ layer_id: "layer:tiled", kind: "tiled", bounds: [0, 0, 1, 1], state: null, layout: { block_id: mainBlock } }],
      },
    ];
  }

  private id(prefix: string): string {
    this.n += 1;
    return `${prefix}:${String(this.n).padStart(4, "0")}`;
  }

  get focused(): string | null {
    return this.windows[0].focused_block_id;
  }

  floatingLayers(): Layer[] {
    return this.windows.flatMap((w) => w.layers.filter((l) => l.kind === "floating"));
  }

  leaves(node: LayoutNode | null | undefined): string[] {
    if (!node) return [];
    if (node.block_id) return [node.block_id];
    if (node.split) return [...this.leaves(node.split.before), ...this.leaves(node.split.after)];
    return [];
  }

  private findNode(id: string): { layer: Layer; window: Window; node: LayoutNode; parent: LayoutNode | null } | null {
    for (const window of this.windows) {
      for (const layer of window.layers) {
        const walk = (node: LayoutNode | null, parent: LayoutNode | null): any => {
          if (!node) return null;
          if (node.block_id === id || node.split?.split_id === id) return { node, parent };
          if (node.split) return walk(node.split.before, node) ?? walk(node.split.after, node);
          return null;
        };
        const hit = walk(layer.layout, null);
        if (hit) return { layer, window, ...hit };
      }
    }
    return null;
  }

  private removeLeaf(blockId: string): Layer | null {
    const hit = this.findNode(blockId);
    if (!hit) return null;
    const { layer, window, parent } = hit;
    if (!parent) {
      layer.layout = null;
      if (layer.kind === "floating") window.layers = window.layers.filter((l) => l !== layer);
    } else {
      const sibling = parent.split!.before.block_id === blockId ? parent.split!.after : parent.split!.before;
      delete (parent as any).split;
      Object.assign(parent, structuredClone(sibling));
    }
    if (window.focused_block_id === blockId) window.focused_block_id = this.leaves(window.layers[0].layout)[0] ?? null;
    return layer;
  }

  private insertBeside(anchorId: string, blockId: string, direction: string, side: string, ratio?: number): void {
    const hit = this.findNode(anchorId);
    if (!hit) throw new Error(`not found: ${anchorId}`);
    const old = structuredClone(hit.node);
    const leaf: LayoutNode = { block_id: blockId };
    for (const k of Object.keys(hit.node)) delete (hit.node as any)[k];
    hit.node.split = {
      split_id: this.id("split"),
      direction: direction as any,
      ratio: ratio ?? 0.5,
      before: side === "before" ? leaf : old,
      after: side === "before" ? old : leaf,
    };
  }

  private view(): any {
    return {
      revision: this.n,
      session_id: this.sessionId,
      active_window_id: this.windows[0].window_id,
      windows: this.windows.map((w) => ({
        window_id: w.window_id,
        focused_block_id: w.focused_block_id,
        layers: w.layers.map((l) => ({
          ...structuredClone(l),
          state: l.state,
          blocks: this.leaves(l.layout).map((id) => ({ block_id: id, label: this.labels.get(id) ?? "shell" })),
        })),
      })),
    };
  }

  private api(method: string, p: any): any {
    this.calls.push({ method, params: p });
    switch (method) {
      case "session.view":
        return this.view();
      case "session.new_layer": {
        const window = this.windows.find((w) => w.window_id === p.window_id)!;
        const blockId = this.id("block");
        this.labels.set(blockId, p.layout.block.label);
        const layer: Layer = { layer_id: this.id("layer"), kind: "floating", bounds: p.bounds, state: null, layout: { block_id: blockId } };
        window.layers.push(layer);
        if (p.focus) window.focused_block_id = blockId;
        return { layer_id: layer.layer_id, block_ids: [blockId], revision: this.n };
      }
      case "session.new_split": {
        const blockId = this.id("block");
        this.labels.set(blockId, p.layout.block.label);
        this.insertBeside(p.anchor_id, blockId, p.direction, p.side, p.ratio);
        if (p.focus) this.windows[0].focused_block_id = blockId;
        return { anchor_id: p.anchor_id, block_ids: [blockId], split_ids: [], revision: this.n };
      }
      case "block.close": {
        if (!this.findNode(p.block_id)) throw Object.assign(new Error("not found"), { notFound: true });
        this.removeLeaf(p.block_id);
        this.closed.add(p.block_id);
        return {};
      }
      case "session.resize_pane": {
        // Lowest common ancestor split with before on the left, after on the right.
        for (const w of this.windows) {
          for (const l of w.layers) {
            const visit = (node: LayoutNode | null): boolean => {
              if (!node?.split) return false;
              if (visit(node.split.before) || visit(node.split.after)) return true;
              const b = this.leaves(node.split.before);
              const a = this.leaves(node.split.after);
              if (b.includes(p.before_block_id) && a.includes(p.after_block_id)) {
                node.split.ratio = p.ratio;
                return true;
              }
              return false;
            };
            if (visit(l.layout)) return { revision: this.n };
          }
        }
        throw new Error("bad_request: no split");
      }
      case "session.set_layer_state": {
        const l = this.floatingLayers().find((x) => x.layer_id === p.layer_id);
        if (!l) throw new Error("not found");
        l.state = p.state === "minimized" ? "minimized" : null;
        return { revision: this.n };
      }
      case "session.resize_layer": {
        const l = this.floatingLayers().find((x) => x.layer_id === p.layer_id);
        if (!l) throw new Error("not found");
        l.bounds = p.bounds;
        return { revision: this.n };
      }
      case "session.move_block": {
        this.removeLeaf(p.block_id);
        this.insertBeside(p.anchor_block_id, p.block_id, p.direction ?? "horizontal", p.side ?? "after", p.ratio);
        return { created_split_id: "split:x", revision: this.n };
      }
      case "session.float_block": {
        const hit = this.findNode(p.block_id)!;
        this.removeLeaf(p.block_id);
        const layer: Layer = { layer_id: this.id("layer"), kind: "floating", bounds: p.bounds, state: null, layout: { block_id: p.block_id } };
        hit.window.layers.push(layer);
        return { layer_id: layer.layer_id, revision: this.n };
      }
      case "session.focus_block":
        this.windows[0].focused_block_id = p.block_id;
        return { revision: this.n };
      case "block.event":
        this.pastes.push({ blockId: p.block_id, text: p.event.payload.text });
        return {};
      default:
        throw new Error(`unknown method ${method}`);
    }
  }

  runner = async (args: string[]): Promise<RexResult> => {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    try {
      if (args[0] === "api" && args[1] === "call") {
        const out = this.api(args[4], JSON.parse(args[5]));
        return { code: 0, stdout: JSON.stringify(out), stderr: "" };
      }
      if (args[0] === "block" && args[1] === "inspect") {
        const id = args[args.length - 2];
        const hit = this.findNode(id);
        if (!hit) return { code: 3, stdout: "", stderr: `Error: block target "${id}" not found` };
        return {
          code: 0,
          stdout: JSON.stringify({ session_id: this.sessionId, block: { block_id: id, window_id: hit.window.window_id, placement: "placed" } }),
          stderr: "",
        };
      }
      if (args[0] === "send-key") {
        this.keys.push({ blockId: args[args.indexOf("-b") + 1], key: args[args.length - 1] });
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "capture") return { code: 0, stdout: "screen\n", stderr: "" };
      if (args[0] === "block" && args[1] === "call") {
        const id = args[args.indexOf("-b") + 1];
        const code = this.exits.get(id);
        return { code: 0, stdout: JSON.stringify({ last_exit: code === undefined ? null : { exit_code: code } }), stderr: "" };
      }
      return { code: 2, stdout: "", stderr: `Error: unsupported fake command ${args.join(" ")}` };
    } catch (e: any) {
      return { code: e?.notFound ? 3 : 1, stdout: "", stderr: `Error: ${e?.message ?? e}` };
    }
  };
}
