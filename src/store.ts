import { readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Change, describeChange, migrateChange, now } from "./state.js";
import { exists, fail, readYaml, writeYaml } from "./util.js";

export function flowDir(project = process.cwd()): string {
  return join(project, ".specflow");
}

export function changeDir(changeId: string, project = process.cwd()): string {
  return join(flowDir(project), "changes", changeId);
}

// One process at a time may read-modify-write a change (an orchestrator may run several commands in parallel).
// The lock sits next to the change folder so it never moves with an archive and is reentrant within a process.
export const heldLocks = new Map<string, number>();

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

// A crashed holder leaves its pid behind; an empty file is a live holder between create and write.
export async function lockHolder(lock: string): Promise<{ content: string; stale: boolean }> {
  const content = (await readFile(lock, "utf8").catch(() => "")).trim();
  const age = Date.now() - ((await stat(lock).catch(() => undefined))?.mtimeMs ?? Date.now());
  return { content, stale: content ? !processAlive(Number(content)) : age > 5_000 };
}

// Removing a stale lock must itself be exclusive: otherwise a waiter that saw the stale lock can delete the fresh
// lock another waiter just created, and both enter. Only the owner of `<lock>.break` may remove the lock, and only
// if it still holds the same dead content (no one else can replace a stale lock while the break marker is held).
export async function breakStaleLock(lock: string, seen: string): Promise<void> {
  const marker = `${lock}.break`;
  try {
    await writeFile(marker, String(process.pid), { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // A breaker holds the marker for milliseconds; one left by a crashed breaker is cleared after a while.
    const age = Date.now() - ((await stat(marker).catch(() => undefined))?.mtimeMs ?? Date.now());
    if (age > 10_000) await rm(marker, { force: true });
    await new Promise((done) => setTimeout(done, 20));
    return;
  }
  try {
    const current = await lockHolder(lock);
    if (current.stale && current.content === seen) await rm(lock, { force: true });
  } finally {
    await rm(marker, { force: true });
  }
}

export async function withChangeLock<T>(changeId: string, action: () => Promise<T>): Promise<T> {
  const lock = join(flowDir(), "changes", `.${changeId}.lock`);
  const depth = heldLocks.get(lock) ?? 0;
  if (depth === 0 && (await exists(join(flowDir(), "changes")))) {
    const deadline = Date.now() + 120_000;
    for (;;) {
      try {
        await writeFile(lock, String(process.pid), { flag: "wx" });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const holder = await lockHolder(lock);
      if (holder.stale) { await breakStaleLock(lock, holder.content); continue; }
      if (Date.now() > deadline) fail(`Change ${changeId} is locked by process ${holder.content || "unknown"} (${lock}).`);
      await new Promise((done) => setTimeout(done, 100));
    }
  }
  heldLocks.set(lock, depth + 1);
  try {
    return await action();
  } finally {
    const remaining = (heldLocks.get(lock) ?? 1) - 1;
    if (remaining) heldLocks.set(lock, remaining);
    else {
      heldLocks.delete(lock);
      if (depth === 0) await rm(lock, { force: true });
    }
  }
}

export interface ProjectState {
  runtime_mode?: "managed" | "operator";
  active_changes: Array<{ change_id: string; status: string; updated_at: string }>;
  recent_events: Array<{ at: string; change_id: string; event: string; detail?: string }>;
}

export async function readChange(changeId: string, project = process.cwd()): Promise<Change> {
  const path = join(changeDir(changeId, project), "state.yaml");
  if (!(await exists(path))) fail(`Unknown change: ${changeId}`);
  return migrateChange(await readYaml(path));
}

export async function readAllChanges(project = process.cwd()): Promise<Change[]> {
  const changes = join(flowDir(project), "changes");
  if (!(await exists(changes))) return [];
  const entries = (await readdir(changes, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  return Promise.all(entries.map(async (entry) => migrateChange(await readYaml(join(changes, entry.name, "state.yaml")))));
}

export async function saveChange(change: Change, project = process.cwd()): Promise<void> {
  change.updated_at = now();
  await writeYaml(join(changeDir(change.change_id, project), "state.yaml"), change);
  await updateProjectIndex(project);
}

export async function updateProjectIndex(project = process.cwd()): Promise<void> {
  if (!(await exists(join(flowDir(project), "changes")))) return;
  const active = await readAllChanges(project);
  const index: ProjectState = {
    runtime_mode: (await exists(join(flowDir(project), "state.yaml"))) ? (await readYaml<ProjectState>(join(flowDir(project), "state.yaml"))).runtime_mode ?? "managed" : "managed",
    active_changes: active.map((change) => ({ change_id: change.change_id, status: describeChange(change), updated_at: change.updated_at })),
    recent_events: active.flatMap((change) => change.history.slice(-3).map((event) => ({ ...event, change_id: change.change_id }))).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 20),
  };
  await writeYaml(join(flowDir(project), "state.yaml"), index);
}

export async function changeIds(changeId?: string): Promise<string[]> {
  if (changeId) return [changeId];
  const dir = join(flowDir(), "changes");
  if (!(await exists(dir))) return [];
  return (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}
