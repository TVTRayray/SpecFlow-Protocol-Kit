import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { type Change, record } from "./state.js";
import { type Config } from "./config.js";
import { changeDir, readAllChanges } from "./store.js";
import { type Task } from "./task.js";
import { execFile, fail, readYaml, writeYaml } from "./util.js";

// What the worktree looked like when the task was dispatched, so import can tell which files the task changed.
// Paths are relative to the git top level; `dirty` maps every file that already differed from `base` to its
// blob hash (null when deleted).
export interface ScopeBaseline {
  base: string;
  prefix: string;
  dirty: Record<string, string | null>;
}

// Minimal glob: `**` spans directories, `*` and `?` stay within one segment; a plain path also covers its subtree.
export function globMatches(glob: string, path: string): boolean {
  if (!/[*?]/.test(glob)) return path === glob.replace(/\/+$/, "") || path.startsWith(`${glob.replace(/\/+$/, "")}/`);
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === "*" && glob[index + 1] === "*") {
      index += 1;
      if (glob[index + 1] === "/") { index += 1; source += "(?:.*/)?"; } else source += ".*";
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`).test(path);
}

export function anyGlob(globs: string[], path: string): boolean {
  return globs.some((glob) => globMatches(glob, path));
}

export async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFile("git", ["--literal-pathspecs", ...args], { cwd, maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

export function nulList(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

export function chunks<T>(items: T[], size = 500): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

// Blob hashes of worktree files as `git add` would store them; null for a missing path.
export async function worktreeBlobs(paths: string[], top: string): Promise<Record<string, string | null>> {
  const hashes: Record<string, string | null> = {};
  const files: string[] = [];
  for (const path of paths) {
    const info = await stat(join(top, path)).catch(() => undefined);
    if (!info) hashes[path] = null;
    else if (info.isDirectory()) hashes[path] = "directory";
    else files.push(path);
  }
  for (const batch of chunks(files)) {
    const lines = (await git(["hash-object", "--", ...batch], top)).trim().split("\n");
    batch.forEach((path, index) => { hashes[path] = lines[index] ?? null; });
  }
  return hashes;
}

export async function treeBlobs(tree: string, paths: string[], top: string): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const batch of chunks(paths)) {
    for (const entry of nulList(await git(["ls-tree", "-r", "-z", tree, "--", ...batch], top))) {
      const tab = entry.indexOf("\t");
      hashes[entry.slice(tab + 1)] = entry.slice(0, tab).split(" ")[2] ?? "";
    }
  }
  return hashes;
}

export async function scopeBaseline(project: string): Promise<ScopeBaseline | undefined> {
  let top: string;
  try { top = (await git(["rev-parse", "--show-toplevel"], project)).trim(); } catch { return undefined; }
  const base = (await git(["rev-parse", "--verify", "--quiet", "HEAD"], top).catch(() => "")).trim()
    || (await git(["hash-object", "-t", "tree", "/dev/null"], top)).trim();
  const entries = nulList(await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], top));
  const dirty: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    dirty.push(entry.slice(3));
    if (/^[RC]/.test(entry)) dirty.push(entries[++index] ?? "");
  }
  return { base, prefix: relative(top, project), dirty: await worktreeBlobs(dirty.filter(Boolean), top) };
}

// Project-relative paths whose content differs from what they held at dispatch time, with their current blob hash.
export async function changedSinceBaseline(baseline: ScopeBaseline, project: string): Promise<Map<string, string | null>> {
  const top = (await git(["rev-parse", "--show-toplevel"], project)).trim();
  const candidates = [...new Set([
    ...nulList(await git(["diff", "--name-only", "-z", "--no-renames", baseline.base], top)),
    ...nulList(await git(["ls-files", "--others", "--exclude-standard", "-z"], top)),
    ...Object.keys(baseline.dirty),
  ])];
  const current = await worktreeBlobs(candidates, top);
  const before = await treeBlobs(baseline.base, candidates.filter((path) => !(path in baseline.dirty)), top);
  return new Map(candidates
    .filter((path) => (path in baseline.dirty ? baseline.dirty[path] : before[path] ?? null) !== current[path])
    .map((path) => [relative(project, join(top, path)), current[path] ?? null] as const)
    .sort(([left], [right]) => left < right ? -1 : 1));
}

// Files a task may always touch: its change folder, the derived project index, its own result and the change lock.
export function runtimeOwnedPaths(task: Task): string[] {
  const dir = `.specflow/changes/${task.change_id}`;
  return [`${dir}/handoffs/${task.task_id}.result.yaml`, ".specflow/state.yaml", ".specflow/.project.lock", `.specflow/changes/.${task.change_id}.lock`];
}

export interface ScopeReport {
  outside: string[];
  derived: string[];
  concurrent: string[];
  exempt: string[];
}

// The vendored runtime (`npm run vendor` in the kit installs it here) may be upgraded while a task runs.
export const VENDORED_RUNTIME = ".spec-workflow";

async function listFiles(root: string, dir = root): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(entries.map((entry) => entry.isDirectory() ? listFiles(root, join(dir, entry.name)) : [relative(root, join(dir, entry.name))]));
  return nested.flat();
}

// Whether the vendored runtime is exactly what its manifest records: an upgrade writes both, a worker's edit does not.
export async function vendoredRuntimeIntact(project: string): Promise<boolean> {
  const root = join(project, VENDORED_RUNTIME);
  try {
    const expected = new Map((await readFile(join(root, "MANIFEST.sha256"), "utf8")).split("\n").filter(Boolean).map((line) => {
      const [hash, ...name] = line.split("  ");
      return [name.join("  "), hash] as const;
    }));
    const actual = (await listFiles(root)).filter((file) => file !== "MANIFEST.sha256");
    if (actual.length !== expected.size) return false;
    for (const file of actual) if (expected.get(file) !== createHash("sha256").update(await readFile(join(root, file))).digest("hex")) return false;
    return true;
  } catch {
    return false;
  }
}

export function checkScope(task: Task, changed: string[], config: Config, concurrentTasks: Task[], exempt: string[] = []): ScopeReport {
  const allowed = [...task.allowed_paths, ...runtimeOwnedPaths(task)];
  const exemptGlobs = [...exempt, ...(config.execution?.scope_exempt ?? [])];
  const report: ScopeReport = { outside: [], derived: [], concurrent: [], exempt: [] };
  for (const path of changed) {
    if (anyGlob(allowed, path)) continue;
    if (anyGlob(exemptGlobs, path)) { report.exempt.push(path); continue; }
    const derived = (config.execution?.derived_paths ?? []).some((rule) => globMatches(rule.path, path)
      && changed.some((source) => source !== path && anyGlob(rule.when_changed, source) && anyGlob(allowed, source)));
    if (derived) { report.derived.push(path); continue; }
    // In a shared worktree another active task may own the file; it is checked when that task is imported.
    if (concurrentTasks.some((other) => anyGlob(other.allowed_paths, path))) { report.concurrent.push(path); continue; }
    report.outside.push(path);
  }
  return report;
}

// Every file the task changed since dispatch must be inside its allowed_paths (or a configured derived/exempt
// path, or owned by another running task in the same worktree). Refuses the import otherwise.
export async function assertTaskScope(change: Change, task: Task, config: Config): Promise<void> {
  if (!task.scope_baseline) {
    record(change, "scope_unchecked", `${task.task_id}: no git baseline was recorded at dispatch`);
    console.error(`specflow: warning: task ${task.task_id} has no git baseline; its writes were not checked against allowed_paths.`);
    return;
  }
  // A task in its own worktree answers for that worktree alone, where nothing but ignored build output may appear.
  if (task.workspace) {
    const touched = [...(await changedSinceBaseline(task.scope_baseline, task.workspace)).keys()].filter((path) => !anyGlob(config.execution?.scope_exempt ?? [], path));
    if (touched.length) fail(`Task ${task.task_id} changed files in its review worktree ${task.workspace}:\n${touched.map((path) => `- ${path}`).join("\n")}\nRemove them (reports belong in ${task.control_root}); then import again.`);
    return record(change, "scope_checked", `${task.task_id}: review worktree unchanged at ${task.commit}`);
  }
  const files = await changedSinceBaseline(task.scope_baseline, process.cwd());
  const handoffs = join(changeDir(change.change_id), "handoffs");
  const concurrent: Task[] = [];
  for (const active of [change, ...(await readAllChanges()).filter((item) => item.change_id !== change.change_id)]) {
    const dir = join(changeDir(active.change_id), "handoffs");
    for (const entry of (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".yaml") && !name.endsWith(".result.yaml"))) {
      const other = await readYaml<Task>(join(dir, entry));
      if (other.task_id === task.task_id || other.workspace) continue;
      if (active.leases.some((lease) => lease.task_id === other.task_id)) concurrent.push(other);
      // A task accepted while this one ran: its files are its own as long as they still hold what it left.
      else if (other.imported && task.dispatched_at && other.imported.at >= task.dispatched_at) {
        for (const [path, hash] of Object.entries(other.imported.files)) if (files.has(path) && files.get(path) === hash && !anyGlob(task.allowed_paths, path)) files.delete(path);
      }
    }
    // The runtime itself writes the folders of the other changes while this task runs.
    if (active !== change) for (const path of [...files.keys()]) if (path.startsWith(`.specflow/changes/${active.change_id}/`) || path.startsWith(`.specflow/changes/.${active.change_id}.lock`)) files.delete(path);
  }
  const changed = [...files.keys()];
  // An upgrade of the runtime during the task is not the task's write, as long as the copy matches its manifest.
  const runtimeChanged = changed.some((path) => path.startsWith(`${VENDORED_RUNTIME}/`));
  const report = checkScope(task, changed, config, concurrent, runtimeChanged && await vendoredRuntimeIntact(process.cwd()) ? [`${VENDORED_RUNTIME}/**`] : []);
  if (report.outside.length) {
    const widen = task.role === "implementer" && task.target_spec
      ? `, or have a human approve the scope: specflow add-path ${change.change_id} ${task.target_spec} --path '<glob>' --reason "<why>" --confirm`
      : "";
    fail(`Task ${task.task_id} changed files outside its allowed_paths:\n${report.outside.map((path) => `- ${path}`).join("\n")}\nRevert them${widen}; then import again.`);
  }
  const own = changed.filter((path) => !report.concurrent.includes(path) && !report.exempt.includes(path) && !path.startsWith(".specflow/"));
  task.imported = { at: new Date().toISOString(), files: Object.fromEntries(own.map((path) => [path, files.get(path) ?? null])) };
  await writeYaml(join(handoffs, `${task.task_id}.yaml`), task);
  const notes = [report.derived.length ? `derived: ${report.derived.join(", ")}` : "", report.concurrent.length ? `other tasks: ${report.concurrent.join(", ")}` : "", report.exempt.length ? `exempt: ${report.exempt.join(", ")}` : ""].filter(Boolean);
  record(change, "scope_checked", `${task.task_id}: ${changed.length} changed file(s) in scope${notes.length ? `; ${notes.join("; ")}` : ""}`);
}
