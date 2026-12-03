import { readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { bootId } from "./clock.js";
import { type Change, describeChange, migrateChange, now } from "./state.js";
import { exists, fail, readYaml, writeYaml } from "./util.js";

export function flowDir(project = process.cwd()): string {
  return join(project, ".specflow");
}

export function changeDir(changeId: string, project = process.cwd()): string {
  return join(flowDir(project), "changes", changeId);
}

// Two locks, both held only for one command's read-modify-write and reentrant within a process:
// - the change lock guards one change folder; it sits next to the folder so it never moves with an archive;
// - the project lock guards what changes share: System Specs, the project index and the active-change limit.
// Order is always change, then project; code holding the project lock never asks for a change lock.
// Owning a task for hours is not a lock but a lease (leases.ts). Locks serialize processes of one machine.
export const heldLocks = new Map<string, number>();

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function lockOwner(): string {
  return `${hostname()}:${bootId()}:${process.pid}`;
}

// Whether a lock's owner is certainly gone. A pid only means something on the machine and boot that wrote it, so a
// lock of another host is never judged from here. A bare pid is the format of older runtimes.
function ownerGone(owner: string): boolean {
  if (/^\d+$/.test(owner)) return !processAlive(Number(owner));
  const [host, boot, pid] = owner.split(":");
  if (host !== hostname()) return false;
  return boot !== bootId() || !processAlive(Number(pid));
}

// A crashed holder leaves its identity behind; an empty file is a live holder between create and write.
export async function lockHolder(lock: string): Promise<{ content: string; stale: boolean }> {
  const content = (await readFile(lock, "utf8").catch(() => "")).trim();
  const age = Date.now() - ((await stat(lock).catch(() => undefined))?.mtimeMs ?? Date.now());
  return { content, stale: content ? ownerGone(content) : age > 5_000 };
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

export function withChangeLock<T>(changeId: string, action: () => Promise<T>): Promise<T> {
  return withLock(join(flowDir(), "changes", `.${changeId}.lock`), `Change ${changeId}`, action);
}

export function withProjectLock<T>(action: () => Promise<T>, project = process.cwd()): Promise<T> {
  return withLock(join(flowDir(project), ".project.lock"), "The project", action);
}

async function withLock<T>(lock: string, subject: string, action: () => Promise<T>): Promise<T> {
  const depth = heldLocks.get(lock) ?? 0;
  if (depth === 0 && (await exists(dirname(lock)))) {
    const deadline = Date.now() + 120_000;
    for (;;) {
      try {
        await writeFile(lock, lockOwner(), { flag: "wx" });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const holder = await lockHolder(lock);
      if (holder.stale) { await breakStaleLock(lock, holder.content); continue; }
      if (Date.now() > deadline) fail(`${subject} is locked by ${holder.content || "unknown"} (${lock}). If that owner is another machine that no longer works here, delete the lock file.`);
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
  await withProjectLock(() => writeProjectIndex(project), project);
}

async function writeProjectIndex(project: string): Promise<void> {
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
