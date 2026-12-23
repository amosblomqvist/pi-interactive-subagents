/**
 * Extension-wide settings read from `config.json` in the package root (falling
 * back to the committed `config.json.example`). `status` is parsed by
 * status.ts; this module owns everything else:
 *
 * {
 *   "layout": {
 *     "direction": "columns" | "rows",          // how subagents share the floating layer
 *     "bounds": [x, y, w, h],                   // default floating-layer rect (window fractions)
 *     "enlargedBounds": [x, y, w, h],           // rect used by /subagents-view enlarge
 *     "startMinimized": false                   // open new floating layers minimized
 *   },
 *   "launch": { "interactiveShell": true },     // run the launch script through your interactive shell config
 *   "childExtensions": ["/path/or/package"],    // extra -e for every restricted child (e.g. provider login)
 *   "toolExtensions": { "tool_name": "/path" }  // map extra tool names to the extension that provides them
 * }
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

export type Bounds = [number, number, number, number];
export type LayoutDirection = "columns" | "rows";

export interface ExtensionConfig {
  layout: {
    direction: LayoutDirection;
    bounds: Bounds;
    enlargedBounds: Bounds;
    startMinimized: boolean;
  };
  launch: {
    interactiveShell: boolean;
  };
  childExtensions: string[];
  toolExtensions: Record<string, string>;
}

export const DEFAULT_CONFIG: ExtensionConfig = {
  layout: {
    direction: "columns",
    bounds: [0.04, 0.06, 0.92, 0.82],
    enlargedBounds: [0.01, 0.01, 0.98, 0.98],
    startMinimized: false,
  },
  launch: { interactiveShell: true },
  childExtensions: [],
  toolExtensions: {},
};

function fail(source: string, message: string): never {
  throw new Error(`Invalid subagent config in ${source}: ${message}`);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

export function parseBounds(value: unknown, source: string, field: string): Bounds {
  if (!Array.isArray(value) || value.length !== 4 || !value.every((n) => typeof n === "number" && Number.isFinite(n))) {
    fail(source, `${field} must be an array of four numbers [x, y, w, h]`);
  }
  const [x, y, w, h] = value as number[];
  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1.0001 || y + h > 1.0001) {
    fail(source, `${field} must fit inside the window: 0 <= x, y and x + w, y + h <= 1, with w, h > 0`);
  }
  return [x, y, w, h];
}

function expandPath(p: string, base: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return isAbsolute(p) ? p : resolve(base, p);
}

export function parseExtensionConfig(raw: unknown, source = "config.json", baseDir = PACKAGE_ROOT): ExtensionConfig {
  if (!isObject(raw)) fail(source, "root must be an object");
  const cfg: ExtensionConfig = structuredClone(DEFAULT_CONFIG);

  if (raw.layout !== undefined) {
    if (!isObject(raw.layout)) fail(source, "layout must be an object");
    const allowed = ["direction", "bounds", "enlargedBounds", "startMinimized"];
    const extra = Object.keys(raw.layout).filter((k) => !allowed.includes(k));
    if (extra.length) fail(source, `layout has unsupported key(s): ${extra.join(", ")}`);
    if (raw.layout.direction !== undefined) {
      if (raw.layout.direction !== "columns" && raw.layout.direction !== "rows") {
        fail(source, `layout.direction must be "columns" or "rows"`);
      }
      cfg.layout.direction = raw.layout.direction;
    }
    if (raw.layout.bounds !== undefined) cfg.layout.bounds = parseBounds(raw.layout.bounds, source, "layout.bounds");
    if (raw.layout.enlargedBounds !== undefined) {
      cfg.layout.enlargedBounds = parseBounds(raw.layout.enlargedBounds, source, "layout.enlargedBounds");
    }
    if (raw.layout.startMinimized !== undefined) {
      if (typeof raw.layout.startMinimized !== "boolean") fail(source, "layout.startMinimized must be a boolean");
      cfg.layout.startMinimized = raw.layout.startMinimized;
    }
  }

  if (raw.launch !== undefined) {
    if (!isObject(raw.launch)) fail(source, "launch must be an object");
    if (raw.launch.interactiveShell !== undefined) {
      if (typeof raw.launch.interactiveShell !== "boolean") fail(source, "launch.interactiveShell must be a boolean");
      cfg.launch.interactiveShell = raw.launch.interactiveShell;
    }
  }

  if (raw.childExtensions !== undefined) {
    if (!Array.isArray(raw.childExtensions) || !raw.childExtensions.every((e) => typeof e === "string" && e.trim())) {
      fail(source, "childExtensions must be an array of non-empty strings");
    }
    cfg.childExtensions = (raw.childExtensions as string[]).map((e) =>
      e.startsWith("npm:") || e.startsWith("git:") || e.startsWith("builtin:") ? e : expandPath(e, baseDir),
    );
  }

  if (raw.toolExtensions !== undefined) {
    if (!isObject(raw.toolExtensions)) fail(source, "toolExtensions must be an object of tool name → path");
    for (const [tool, p] of Object.entries(raw.toolExtensions)) {
      if (typeof p !== "string" || !p.trim()) fail(source, `toolExtensions.${tool} must be a non-empty string`);
      cfg.toolExtensions[tool] = expandPath(p, baseDir);
    }
  }

  return cfg;
}

export function loadExtensionConfig(
  configPath = join(PACKAGE_ROOT, "config.json"),
  examplePath = join(PACKAGE_ROOT, "config.json.example"),
): ExtensionConfig {
  const path = existsSync(configPath) ? configPath : existsSync(examplePath) ? examplePath : null;
  if (!path) return structuredClone(DEFAULT_CONFIG);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Invalid JSON in subagent config ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseExtensionConfig(parsed, path, dirname(path));
}
