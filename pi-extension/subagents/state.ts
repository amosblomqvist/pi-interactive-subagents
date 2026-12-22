/**
 * On-disk state shared across pi processes:
 *
 *  - the ownership registry: which Rex blocks this extension created, and for
 *    which group (main pi session). Nested subagents share it, so a scout
 *    spawned by a worker is evened out with the rest of the group;
 *  - a small cross-process lock, so parallel spawns never race;
 *  - per-session reattach state: every running subagent of a main pi session,
 *    persisted so /reload and pi restarts can pick them up again.
 *
 * No Rex calls live here (see rex.ts).
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export function writeJsonAtomic(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  renameSync(tmp, path);
}

export function readJson<T>(path: string): T | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

// ── Ownership registry ──────────────────────────────────────────────────────

export interface OwnedBlockRecord {
  blockId: string;
  /** Group key: the main pi session ID this block belongs to. */
  group: string;
  name: string;
  pid: number;
  createdAt: number;
}

function ownedDir(stateDir: string): string {
  return join(stateDir, "owned");
}

function ownedFile(stateDir: string, blockId: string): string {
  return join(ownedDir(stateDir), `${blockId.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
}

export function registerOwnedBlock(stateDir: string, record: OwnedBlockRecord): void {
  try {
    writeJsonAtomic(ownedFile(stateDir, record.blockId), record);
  } catch {}
}

export function unregisterOwnedBlock(stateDir: string, blockId: string): void {
  try {
    unlinkSync(ownedFile(stateDir, blockId));
  } catch {}
}

export function listOwnedBlocks(stateDir: string): OwnedBlockRecord[] {
  const dir = ownedDir(stateDir);
  if (!existsSync(dir)) return [];
  const out: OwnedBlockRecord[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    const rec = readJson<OwnedBlockRecord>(join(dir, f));
    if (rec && typeof rec.blockId === "string" && typeof rec.group === "string") out.push(rec);
  }
  return out;
}

// ── Cross-process lock ──────────────────────────────────────────────────────

const LOCK_STALE_MS = 15_000;

/** Run `fn` while holding a mkdir-based lock. Stale locks are broken after 15s. */
export async function withFileLock<T>(lockDir: string, name: string, fn: () => Promise<T>): Promise<T> {
  mkdirSync(lockDir, { recursive: true });
  const path = join(lockDir, `${name.replace(/[^A-Za-z0-9_.-]/g, "_")}.lock`);
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      mkdirSync(path);
      break;
    } catch {
      try {
        if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) {
          rmSync(path, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) break; // proceed without the lock rather than hang
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {}
  }
}

// ── Reattach state (main session only) ──────────────────────────────────────

export interface PersistedSubagent {
  id: string;
  name: string;
  task: string;
  agent?: string;
  blockId: string;
  layerId: string | null;
  sessionFile: string;
  startTime: number;
  activityFile?: string;
  launchScriptFile?: string;
  exitCodeFile: string;
  pidFile: string;
  cli?: string;
  sentinelFile?: string;
  interactive: boolean;
  /** Set for resumed runs: entries that existed before the resume. */
  entryCountBefore?: number;
  resumedSessionId?: string;
}

export interface PersistedFailed {
  name: string;
  agent?: string;
  blockId: string;
  reason: string;
  finishedAt: number;
}

export interface PersistedSessionState {
  version: 1;
  group: { layerId: string | null; mode: "floating" | "docked"; restoreBounds: number[] | null };
  running: PersistedSubagent[];
  failed: PersistedFailed[];
}

export function sessionStatePath(artifactDir: string): string {
  return join(artifactDir, "rex-subagents.json");
}

export function readSessionState(artifactDir: string): PersistedSessionState | null {
  const s = readJson<PersistedSessionState>(sessionStatePath(artifactDir));
  if (!s || s.version !== 1 || !Array.isArray(s.running)) return null;
  return {
    version: 1,
    group: s.group ?? { layerId: null, mode: "floating", restoreBounds: null },
    running: s.running,
    failed: Array.isArray(s.failed) ? s.failed : [],
  };
}

export function writeSessionState(artifactDir: string, state: PersistedSessionState): void {
  try {
    writeJsonAtomic(sessionStatePath(artifactDir), state);
  } catch {}
}

/** Exit code the launch script recorded, or null if it hasn't exited. */
export function readExitCodeFile(path: string | undefined): number | null {
  if (!path) return null;
  try {
    const raw = readFileSync(path, "utf8").trim();
    if (!/^-?\d+$/.test(raw)) return null;
    return Number.parseInt(raw, 10);
  } catch {
    return null;
  }
}

/** Whether the launch script's process (recorded in its pid file) is still alive. */
export function launchProcessAlive(pidFile: string | undefined): boolean | null {
  if (!pidFile) return null;
  let pid: number;
  try {
    pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
  } catch {
    return null;
  }
  if (!Number.isFinite(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

/**
 * Decide what to do with a persisted subagent on reattach.
 *  - "watch":   its block still exists (running, or exited and kept open)
 *  - "finished": block gone but the script recorded an exit code
 *  - "lost":    block gone and no recorded exit
 */
export function classifyReattach(params: {
  blockExists: boolean | null;
  exitCode: number | null;
  processAlive: boolean | null;
}): "watch" | "finished" | "lost" {
  if (params.blockExists) return params.exitCode !== null || params.processAlive !== false ? "watch" : "lost";
  if (params.blockExists === null && params.processAlive) return "watch";
  if (params.exitCode !== null) return "finished";
  return "lost";
}
