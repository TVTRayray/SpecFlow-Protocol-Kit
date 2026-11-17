#!/usr/bin/env node

import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";

type Role = "planner" | "implementer" | "reviewer";
type SubagentRole = "codebase_researcher" | "test_auditor" | "independent_reviewer";
type ChangeState =
  | "draft"
  | "planning"
  | "awaiting_plan_approval"
  | "ready"
  | "implementing"
  | "reviewing"
  | "repairing"
  | "awaiting_archive_approval"
  | "decision_required"
  | "blocked"
  | "archived"
  | "cancelled";
type SpecState = "todo" | "ready" | "implementing" | "reviewing" | "repairing" | "qa_passed" | "blocked";
type Verdict = "pass" | "repair" | "escalation";

interface SpecItem {
  id: string;
  title: string;
  state: SpecState;
  depends_on: string[];
  paths?: string[];
  qa_attempts: number;
  qa_report?: string | null;
  updated_at?: string;
}

interface Lease {
  id: string;
  task_id: string;
  role: Role | "subagent";
  subagent_role?: SubagentRole;
  spec_id?: string;
  expires_at: string;
  previous_spec_state?: SpecState;
  previous_change_state?: ChangeState;
}

interface Change {
  change_id: string;
  state: ChangeState;
  created_at: string;
  updated_at: string;
  specs: SpecItem[];
  leases: Lease[];
  history: Array<{ at: string; event: string; detail?: string }>;
  labels?: string[];
  resume_state?: ChangeState;
}

interface RouteOverride {
  role?: Role;
  label?: string;
  route: string;
}

interface Config {
  artifacts?: { required_before_implementation?: string[]; required_before_archive?: string[] };
  execution?: { lease_minutes?: number; runtime_mode?: "managed" | "operator"; sequential_specs?: boolean; max_active_changes?: number; max_parallel_workers?: number; auto_start_next_ready_spec?: boolean; implementer_paths?: string[]; derived_paths?: DerivedPath[]; scope_exempt?: string[] };
  quality?: { test_commands?: string[]; auto_repair?: { enabled?: boolean; max_attempts?: number; only_for?: string[]; escalate_for?: string[] } };
  agents?: Record<string, { adapter?: string }>;
  routing?: { planner?: string; implementer?: string; reviewer?: string; overrides?: RouteOverride[] };
  subagents?: { default?: "forbidden" | "orchestrator_only"; allowed_callers?: string[]; allowed_roles?: SubagentRole[]; max_depth?: number; max_concurrency?: number; max_runtime_minutes?: number; writable_paths?: string[]; require_bounded_task?: boolean; can_spawn_subagents?: boolean; adapter?: string };
  hc?: HcConfig;
}

// A generated file (e.g. Cargo.lock) that a task may change only together with one of its in-scope sources.
interface DerivedPath {
  path: string;
  when_changed: string[];
}

const ADAPTERS = ["manual", "hc"];

interface HcConfig {
  command?: Partial<Record<Role, string[]>>;
  args?: Partial<Record<Role, string[]>>;
  spec_args?: Record<string, Partial<Record<Role, string[]>>>;
  inherit_env?: string[];
  labels?: Record<string, string>;
  prompt_append?: Partial<Record<Role | "all", string>>;
  report_to?: string;
  outlive_parent?: boolean;
}

interface Task {
  task_id: string;
  change_id: string;
  role: Role | "subagent";
  target_spec?: string;
  adapter: string;
  lease_id: string;
  inputs: string[];
  allowed_paths: string[];
  expected_outputs: string[];
  test_commands: string[];
  next_on_success: string;
  subagents: "forbidden" | "orchestrator_only";
  subagent_role?: SubagentRole;
  runtime?: HcRuntime;
  scope_baseline?: ScopeBaseline;
}

// What the worktree looked like when the task was dispatched, so import can tell which files the task changed.
// Paths are relative to the git top level; `dirty` maps every file that already differed from `base` to its
// blob hash (null when deleted).
interface ScopeBaseline {
  base: string;
  prefix: string;
  dirty: Record<string, string | null>;
}

interface Result {
  task_id: string;
  lease_id: string;
  outcome: "completed" | "blocked" | "needs_decision";
  summary?: string;
  evidence?: { changed_files?: string[]; test_results?: string[] };
  unresolved_issues?: string[];
  requested_transition?: string;
  verdict?: Verdict;
  category?: string;
}

interface ProjectState {
  runtime_mode?: "managed" | "operator";
  active_changes: Array<{ change_id: string; state: ChangeState; updated_at: string }>;
  recent_events: Array<{ at: string; change_id: string; event: string; detail?: string }>;
}

interface Requirement {
  name: string;
  body: string;
}

interface Delta {
  added: Requirement[];
  modified: Requirement[];
  removed: Requirement[];
}

const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const templatesDir = join(runtimeRoot, "02-project-template");
const execFile = promisify(execFileCallback);

interface HcRuntime {
  provider: "hc";
  address: string;
  name: string;
  state: string;
  report_to?: string;
  command: string[];
  approval_required?: boolean;
}

async function hcCommand(args: string[], project: string): Promise<any> {
  const { stdout } = await execFile("hc", args, { cwd: project, env: process.env, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(stdout);
}

// hc names: 1-32 chars of a-z 0-9 - _, unique among live terminals; the task suffix keeps repeat dispatches distinct.
function hcWorkerName(role: Role, specId: string | undefined, taskId: string): string {
  const short = { planner: "plan", implementer: "impl", reviewer: "rev" }[role];
  const suffix = taskId.slice(-5).toLowerCase().replace(/[^a-z0-9]/g, "x");
  const middle = (specId ?? "change").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 32 - short.length - suffix.length - 2);
  return `${short}-${middle}-${suffix}`;
}

function describeRuntime(runtime: Task["runtime"]): string {
  return runtime ? `worker: ${runtime.name} (${runtime.address}, ${runtime.state})` : "";
}

// A worker is alive while hc still has its terminal and the process has not ended.
async function hcWorkerAlive(runtime: Task["runtime"], project: string): Promise<boolean> {
  if (runtime?.provider !== "hc") return false;
  try {
    const response = await hcCommand(["get", runtime.address, "--json"], project);
    return !(response?.ended === true || response?.state === "finished");
  } catch {
    return false;
  }
}

function fail(message: string): never {
  throw new Error(message);
}

function now(): string {
  return new Date().toISOString();
}

function id(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function flowDir(project = process.cwd()): string {
  return join(project, ".specflow");
}

function changeDir(changeId: string, project = process.cwd()): string {
  return join(flowDir(project), "changes", changeId);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readYaml<T>(path: string): Promise<T> {
  return parse(await readFile(path, "utf8")) as T;
}

// Write-then-rename, so a crash or a concurrent reader never sees a half-written file.
async function writeAtomic(path: string, content: string): Promise<void> {
  const temp = `${path}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await writeFile(temp, content, "utf8");
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function writeYaml(path: string, value: unknown): Promise<void> {
  await writeAtomic(path, stringify(value));
}

// One process at a time may read-modify-write a change (an orchestrator may run several commands in parallel).
// The lock sits next to the change folder so it never moves with an archive and is reentrant within a process.
const heldLocks = new Map<string, number>();

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function withChangeLock<T>(changeId: string, action: () => Promise<T>): Promise<T> {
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
      const holder = Number((await readFile(lock, "utf8").catch(() => "")).trim());
      const age = Date.now() - ((await stat(lock).catch(() => undefined))?.mtimeMs ?? Date.now());
      // A crashed holder leaves its pid behind; an empty file is a holder between create and write.
      if (holder ? !processAlive(holder) : age > 5_000) { await rm(lock, { force: true }); continue; }
      if (Date.now() > deadline) fail(`Change ${changeId} is locked by process ${holder || "unknown"} (${lock}).`);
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

// Minimal glob: `**` spans directories, `*` and `?` stay within one segment; a plain path also covers its subtree.
function globMatches(glob: string, path: string): boolean {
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

function anyGlob(globs: string[], path: string): boolean {
  return globs.some((glob) => globMatches(glob, path));
}

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFile("git", ["--literal-pathspecs", ...args], { cwd, maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

function nulList(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

function chunks<T>(items: T[], size = 500): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

// Blob hashes of worktree files as `git add` would store them; null for a missing path.
async function worktreeBlobs(paths: string[], top: string): Promise<Record<string, string | null>> {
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

async function treeBlobs(tree: string, paths: string[], top: string): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const batch of chunks(paths)) {
    for (const entry of nulList(await git(["ls-tree", "-r", "-z", tree, "--", ...batch], top))) {
      const tab = entry.indexOf("\t");
      hashes[entry.slice(tab + 1)] = entry.slice(0, tab).split(" ")[2] ?? "";
    }
  }
  return hashes;
}

async function scopeBaseline(project: string): Promise<ScopeBaseline | undefined> {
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

// Project-relative paths whose content differs from what they held at dispatch time.
async function changedSinceBaseline(baseline: ScopeBaseline, project: string): Promise<string[]> {
  const top = (await git(["rev-parse", "--show-toplevel"], project)).trim();
  const candidates = [...new Set([
    ...nulList(await git(["diff", "--name-only", "-z", "--no-renames", baseline.base], top)),
    ...nulList(await git(["ls-files", "--others", "--exclude-standard", "-z"], top)),
    ...Object.keys(baseline.dirty),
  ])];
  const current = await worktreeBlobs(candidates, top);
  const before = await treeBlobs(baseline.base, candidates.filter((path) => !(path in baseline.dirty)), top);
  return candidates
    .filter((path) => (path in baseline.dirty ? baseline.dirty[path] : before[path] ?? null) !== current[path])
    .map((path) => relative(project, join(top, path)))
    .sort();
}

// Files a task may always touch: its change folder, the derived project index, its own result and the change lock.
function runtimeOwnedPaths(task: Task): string[] {
  const dir = `.specflow/changes/${task.change_id}`;
  return [`${dir}/handoffs/${task.task_id}.result.yaml`, ".specflow/state.yaml", `.specflow/changes/.${task.change_id}.lock`];
}

interface ScopeReport {
  outside: string[];
  derived: string[];
  concurrent: string[];
  exempt: string[];
}

function checkScope(task: Task, changed: string[], config: Config, concurrentTasks: Task[]): ScopeReport {
  const allowed = [...task.allowed_paths, ...runtimeOwnedPaths(task)];
  const exemptGlobs = config.execution?.scope_exempt ?? [];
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

function validateConfig(config: Config): void {
  const execution = config.execution;
  if (execution?.max_active_changes !== undefined && execution.max_active_changes < 1) fail("max_active_changes must be at least 1.");
  if (execution?.max_parallel_workers !== undefined && execution.max_parallel_workers < 1) fail("max_parallel_workers must be at least 1.");
  const subagents = config.subagents;
  if (subagents && !["forbidden", "orchestrator_only"].includes(subagents.default ?? "forbidden")) fail("subagents.default must be forbidden or orchestrator_only.");
  if (subagents?.can_spawn_subagents) fail("subagents.can_spawn_subagents must be false.");
  if (subagents?.max_depth !== undefined && subagents.max_depth > 1) fail("subagents.max_depth cannot exceed 1.");
  if (subagents?.max_concurrency !== undefined && subagents.max_concurrency < 1) fail("subagents.max_concurrency must be at least 1.");
  if (subagents?.max_runtime_minutes !== undefined && subagents.max_runtime_minutes < 1) fail("subagents.max_runtime_minutes must be at least 1.");
  if (subagents?.default === "orchestrator_only" && !(subagents.allowed_roles ?? []).length) fail("orchestrator_only requires at least one allowed_roles entry.");
  if (subagents?.writable_paths?.length) fail("subagents.writable_paths must be empty.");
  if (subagents?.require_bounded_task === false) fail("subagents.require_bounded_task must remain true.");
  if ((config as Record<string, unknown>).herdr !== undefined) fail("The herdr adapter was removed: delete the herdr: section from .specflow/config.yaml and route roles to the hc adapter (docs/03-guides/configuration.md).");
  for (const [name, agent] of Object.entries(config.agents ?? {})) if (!ADAPTERS.includes(agent?.adapter ?? "manual")) fail(`agents.${name}.adapter must be one of ${ADAPTERS.join(", ")} (got ${agent?.adapter}). Run other tools through hc.command.`);
  for (const route of [config.routing?.planner, config.routing?.implementer, config.routing?.reviewer, ...(config.routing?.overrides ?? []).map((rule) => rule.route)]) {
    if (route !== undefined && !config.agents?.[route] && !ADAPTERS.includes(route)) fail(`Route ${route} is neither an agents entry nor an adapter (${ADAPTERS.join(", ")}).`);
  }
  const globList = (value: unknown) => Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
  if (execution?.implementer_paths !== undefined && !globList(execution.implementer_paths)) fail("execution.implementer_paths must be a list of path globs.");
  if (execution?.scope_exempt !== undefined && !globList(execution.scope_exempt)) fail("execution.scope_exempt must be a list of path globs.");
  if (execution?.derived_paths !== undefined && (!Array.isArray(execution.derived_paths) || execution.derived_paths.some((rule) => typeof rule?.path !== "string" || !rule.path || !globList(rule.when_changed) || !rule.when_changed.length))) fail("execution.derived_paths entries need path and a nonempty when_changed list.");
  const envNames = (value: unknown) => Array.isArray(value) && value.every((name) => typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
  const argLists = (value: unknown) => typeof value === "object" && value !== null && Object.values(value).every((args) => Array.isArray(args) && args.every((arg) => typeof arg === "string"));
  const hc = config.hc;
  if (hc?.inherit_env !== undefined && !envNames(hc.inherit_env)) fail("hc.inherit_env must be a list of environment variable names.");
  for (const key of ["command", "args"] as const) if (hc?.[key] !== undefined && !argLists(hc[key])) fail(`hc.${key} must map roles to lists of strings.`);
  for (const [role, command] of Object.entries(hc?.command ?? {})) if (!command?.length) fail(`hc.command.${role} must not be empty.`);
  for (const [specId, byRole] of Object.entries(hc?.spec_args ?? {})) if (!argLists(byRole)) fail(`hc.spec_args.${specId} must map roles to lists of strings.`);
  for (const [key, value] of Object.entries(hc?.labels ?? {})) if (typeof value !== "string" || key.startsWith("specflow.")) fail(`hc.labels.${key} must be a string and must not use the reserved specflow. prefix.`);
  if (hc?.report_to !== undefined && (typeof hc.report_to !== "string" || !hc.report_to)) fail("hc.report_to must be a terminal address or name.");
}

async function readConfig(project = process.cwd()): Promise<Config> {
  const path = join(flowDir(project), "config.yaml");
  if (!(await exists(path))) fail(`SpecFlow is not initialized in ${project}. Run: specflow init`);
  const config = await readYaml<Config>(path);
  validateConfig(config);
  return config;
}

async function readChange(changeId: string, project = process.cwd()): Promise<Change> {
  const path = join(changeDir(changeId, project), "state.yaml");
  if (!(await exists(path))) fail(`Unknown change: ${changeId}`);
  return readYaml<Change>(path);
}

async function saveChange(change: Change, project = process.cwd()): Promise<void> {
  change.updated_at = now();
  await writeYaml(join(changeDir(change.change_id, project), "state.yaml"), change);
  await updateProjectIndex(project);
}

async function updateProjectIndex(project = process.cwd()): Promise<void> {
  const changes = join(flowDir(project), "changes");
  if (!(await exists(changes))) return;
  const entries = await readdir(changes, { withFileTypes: true });
  const active = await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => readYaml<Change>(join(changes, entry.name, "state.yaml"))));
  const index: ProjectState = {
    runtime_mode: (await exists(join(flowDir(project), "state.yaml"))) ? (await readYaml<ProjectState>(join(flowDir(project), "state.yaml"))).runtime_mode ?? "managed" : "managed",
    active_changes: active.map((change) => ({ change_id: change.change_id, state: change.state, updated_at: change.updated_at })),
    recent_events: active.flatMap((change) => change.history.slice(-3).map((event) => ({ ...event, change_id: change.change_id }))).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 20),
  };
  await writeYaml(join(flowDir(project), "state.yaml"), index);
}

function record(change: Change, event: string, detail?: string): void {
  change.history.push({ at: now(), event, ...(detail ? { detail } : {}) });
}

function taskPrompt(task: Task): string {
  const inputs = task.inputs.map((input) => `.specflow/changes/${task.change_id}/${input}`).join("、");
  const readOnly = task.role === "subagent" ? "这是只读辅助任务，不得修改任何项目文件、创建 subagent 或推进状态。" : "";
  return `你正在执行 SpecFlow 工作单。角色：${task.role}${task.subagent_role ? `（${task.subagent_role}）` : ""}。任务包：.specflow/changes/${task.change_id}/handoffs/${task.task_id}.yaml。输入：${inputs}。允许修改：${task.allowed_paths.join("、") || "无"}。${readOnly}禁止创建 subagent。完成后创建 .specflow/changes/${task.change_id}/handoffs/${task.task_id}.result.yaml，字段：task_id: ${task.task_id}、lease_id: ${task.lease_id}、outcome（completed | blocked | needs_decision）、summary、evidence.changed_files、evidence.test_results（implementer completed 时两者必填）、unresolved_issues${task.role === "reviewer" ? "、verdict（pass | repair | escalation）、category（repair/escalation 时必填，取 QA 报告模板中的分类）" : ""}；reviewer 还必须填写 .specflow/changes/${task.change_id}/reviews/${task.task_id}.md。遇到需求歧义、架构/安全风险或权限外工作时写 needs_decision 并停止。`;
}

function getSpec(change: Change, specId: string): SpecItem {
  const spec = change.specs.find((item) => item.id === specId);
  if (!spec) fail(`Unknown spec ${specId} in change ${change.change_id}`);
  return spec;
}

function nextReadySpec(change: Change): SpecItem | undefined {
  return change.specs.find((spec) => spec.state === "todo" && spec.depends_on.every((dependency) => getSpec(change, dependency).state === "qa_passed"));
}

function transitionToReady(change: Change, sequential = true): void {
  const ready = change.specs.filter((spec) => spec.state === "todo" && spec.depends_on.every((dependency) => getSpec(change, dependency).state === "qa_passed"));
  if (ready.length) {
    const candidates = sequential ? ready.slice(0, 1) : ready;
    for (const spec of candidates) {
      spec.state = "ready";
      record(change, "spec_ready", spec.id);
    }
    change.state = "ready";
    return;
  }
  if (change.specs.length > 0 && change.specs.every((spec) => spec.state === "qa_passed")) {
    change.state = "awaiting_archive_approval";
    record(change, "archive_ready");
    return;
  }
  change.state = "blocked";
  record(change, "blocked", "No runnable spec; check dependencies.");
}

function requirementsInSection(markdown: string, section: string): Requirement[] {
  const sectionMatch = markdown.match(new RegExp(`^## ${section}\\s*$([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m"));
  if (!sectionMatch) return [];
  const requirements: Requirement[] = [];
  const expression = /^### Requirement: (.+?)\s*$([\s\S]*?)(?=^### Requirement:|(?![\s\S]))/gm;
  for (const match of sectionMatch[1].matchAll(expression)) {
    const name = match[1]?.trim() ?? "";
    if (name && !/^<.*>$/.test(name)) requirements.push({ name, body: match[2]?.trim() ?? "" });
  }
  return requirements;
}

type DesignImpact = "none" | "visual" | "design_system";

function parseDesignImpact(markdown: string): DesignImpact {
  const match = markdown.match(/^\s*-\s*档位：[^\n]*?\b(none|visual|design_system)\b/m);
  if (!match) fail("proposal.md must declare Design Impact: none, visual, or design_system.");
  return match[1] as DesignImpact;
}

// An artifact counts as written once it differs from the template it was created from. Matching angle brackets
// instead would reject real content such as `Vec<String>` or HTML.
const ARTIFACT_TEMPLATES: Record<string, string> = { "design.md": "design.template.md", "ux-design.md": "ux-design.template.md" };

async function completedArtifact(dir: string, artifact: string): Promise<boolean> {
  const path = join(dir, artifact);
  if (!(await exists(path))) return false;
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  const content = normalize(await readFile(path, "utf8"));
  const template = await readFile(join(templatesDir, ARTIFACT_TEMPLATES[artifact]!), "utf8");
  return content !== normalize(template) && content !== normalize(template.replaceAll("<change-id>", basename(dir)));
}

async function assertDesignReady(dir: string): Promise<void> {
  const impact = parseDesignImpact(await readFile(join(dir, "proposal.md"), "utf8"));
  if (impact === "none") return;
  if (!(await completedArtifact(dir, "ux-design.md"))) fail(`Design Impact ${impact} requires a completed ux-design.md.`);
  const proposal = await readFile(join(dir, "proposal.md"), "utf8");
  const evidence = proposal.match(/^\s*-\s*证据路径：\s*(.+)$/m)?.[1]?.trim();
  if (!evidence || /mockup\/截图/.test(evidence) || /^[-—]?$/.test(evidence)) fail(`Design Impact ${impact} requires a visual evidence path in proposal.md.`);
  if (impact === "design_system" && !(await completedArtifact(dir, "design.md"))) fail("Design Impact design_system requires a completed design.md.");
}

async function assertDesignQa(dir: string, reportPath: string): Promise<void> {
  const impact = parseDesignImpact(await readFile(join(dir, "proposal.md"), "utf8"));
  if (impact === "none") return;
  const report = await readFile(reportPath, "utf8");
  const section = report.match(/^## Design Conformance\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] ?? "";
  if (!section || /视觉验收清单逐条结果|token 合规检查/.test(section) || !/(\[x\]|pass|通过)/i.test(section)) fail(`Design Impact ${impact} requires completed Design Conformance evidence in the QA report.`);
}

// The verdict(s) a QA report's Verdict section states: backticked words win over prose mentions.
function reportVerdicts(report: string): string[] {
  const section = report.match(/^## Verdict\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] ?? "";
  const ticked = [...section.matchAll(/`(pass|repair|escalation)`/g)].map((match) => match[1]!);
  const words = ticked.length ? ticked : [...section.matchAll(/\b(pass|repair|escalation)\b/gi)].map((match) => match[1]!.toLowerCase());
  return [...new Set(words)];
}

function validateResult(task: Task, result: Result): void {
  if (!(["completed", "blocked", "needs_decision"] as const).includes(result.outcome)) fail("Result outcome must be completed, blocked, or needs_decision.");
  if (task.role === "implementer" && result.outcome === "completed") {
    if (!(result.evidence?.changed_files ?? []).length) fail("Implementer result must include evidence.changed_files.");
    if (!(result.evidence?.test_results ?? []).length) fail("Implementer result must include evidence.test_results.");
  }
  if (task.role === "reviewer" && result.outcome === "completed" && !(["pass", "repair", "escalation"] as const).includes(result.verdict as Verdict)) fail("Reviewer result must include verdict: pass, repair, or escalation.");
}

function parseDelta(markdown: string): Delta {
  return {
    added: requirementsInSection(markdown, "ADDED Requirements"),
    modified: requirementsInSection(markdown, "MODIFIED Requirements"),
    removed: requirementsInSection(markdown, "REMOVED Requirements"),
  };
}

function hasDeltaRequirements(delta: Delta): boolean {
  return delta.added.length + delta.modified.length + delta.removed.length > 0;
}

function parseSystemRequirements(markdown: string): Map<string, Requirement> {
  const requirements = new Map<string, Requirement>();
  for (const match of markdown.matchAll(/^### Requirement: (.+?)\s*$([\s\S]*?)(?=^### Requirement:|(?![\s\S]))/gm)) {
    const name = match[1]?.trim() ?? "";
    if (name) requirements.set(name, { name, body: match[2]?.trim() ?? "" });
  }
  return requirements;
}

function renderSystemSpec(domain: string, requirements: Map<string, Requirement>): string {
  const entries = [...requirements.values()].map((requirement) => `### Requirement: ${requirement.name}\n\n${requirement.body}`.trim()).join("\n\n");
  return `# System Spec: ${domain}\n\n## Requirements\n\n${entries}\n`;
}

// Lease ids past their time whose hc worker is still running. Such a lease is renewed, not expired: the clock
// only decides for workers nobody can observe (manual handoffs, ended or vanished terminals).
async function liveOverdueLeases(change: Change, project = process.cwd()): Promise<Set<string>> {
  const alive = new Set<string>();
  for (const lease of change.leases) {
    if (Date.parse(lease.expires_at) > Date.now()) continue;
    const handoff = join(changeDir(change.change_id, project), "handoffs", `${lease.task_id}.yaml`);
    if (!(await exists(handoff))) continue;
    if (await hcWorkerAlive((await readYaml<Task>(handoff)).runtime, project)) alive.add(lease.id);
  }
  return alive;
}

function renewLeases(change: Change, alive: Set<string>, config: Config, audit = true): void {
  const expires = new Date(Date.now() + (config.execution?.lease_minutes ?? 45) * 60_000).toISOString();
  for (const lease of change.leases) {
    if (!alive.has(lease.id)) continue;
    lease.expires_at = expires;
    if (audit) record(change, "lease_renewed", `${lease.id}:${lease.task_id}: worker still running`);
  }
}

// Renews leases whose worker is alive, then expires the rest that are overdue.
async function settleLeases(change: Change, config: Config, preserveLeaseId?: string): Promise<void> {
  renewLeases(change, await liveOverdueLeases(change), config);
  expireLeases(change, preserveLeaseId);
}

function expireLeases(change: Change, preserveLeaseId?: string): void {
  const timestamp = Date.now();
  const expired = change.leases.filter((lease) => lease.id !== preserveLeaseId && Date.parse(lease.expires_at) <= timestamp);
  if (!expired.length) return;
  change.leases = change.leases.filter((lease) => lease.id === preserveLeaseId || Date.parse(lease.expires_at) > timestamp);
  for (const lease of expired) {
    if (lease.spec_id && lease.previous_spec_state) {
      const spec = change.specs.find((item) => item.id === lease.spec_id);
      if (spec && ["implementing", "reviewing"].includes(spec.state)) spec.state = lease.previous_spec_state;
    }
    record(change, "lease_expired", `${lease.id}:${lease.task_id}`);
  }
  if (!change.leases.length && change.state !== "archived") {
    const previous = [...expired].reverse().find((lease) => lease.previous_change_state)?.previous_change_state;
    if (previous) change.state = previous;
  }
}

function ensureNoActiveLease(change: Change, specId?: string): void {
  const active = change.leases.find((lease) => !specId || lease.spec_id === specId);
  if (active) fail(`Active lease ${active.id} exists for ${active.spec_id ?? "this change"}.`);
}

function implementerPaths(config: Config): string[] {
  return config.execution?.implementer_paths ?? ["src/**", "tests/**"];
}

function resolveRoute(config: Config, change: Change, role: Role): string {
  const override = config.routing?.overrides?.find((rule) => (!rule.role || rule.role === role) && (!rule.label || change.labels?.includes(rule.label)));
  return override?.route ?? config.routing?.[role] ?? "manual";
}

function usage(): string {
  return `SpecFlow v0.1

Usage:
  specflow version
  specflow init [path]
  specflow new <change-id> [--prd <path> ...] [--label <label> ...]
  specflow add-spec <change-id> <spec-id> <title> [--depends-on <spec-id> ...] [--path <glob> ...]
  specflow add-path <change-id> <spec-id> --path <glob> [--path <glob> ...] --reason <text> --confirm
  specflow submit-plan <change-id>
  specflow status [change-id]
  specflow brief [change-id] [--events <n>]
  specflow next [change-id] [--json]
  specflow validate [change-id]
  specflow approve <change-id>
  specflow resolve <change-id> <previous|planning|ready|repairing|cancelled> [--reason <text>]
  specflow reopen-qa <change-id> --spec <spec-id> --reason <text> --confirm
  specflow dispatch <change-id> <planner|implementer|reviewer> [--spec <spec-id>] [--allow-fallback]
  specflow dispatch-subagent <change-id> <codebase_researcher|test_auditor|independent_reviewer> [--spec <spec-id>] [--task <text>]
  specflow monitor <change-id> <task-id> [--wait] [--timeout <ms>]
  specflow approve-agent <change-id> <task-id> [--key <key>] --confirm
  specflow prompt <change-id> <task-id>
  specflow import-result <change-id> <task-id> <result.yaml>
  specflow archive <change-id>`;
}

async function commandInit(target = process.cwd()): Promise<void> {
  const root = resolve(target);
  const targetDir = flowDir(root);
  if (await exists(targetDir)) fail(`${targetDir} already exists.`);
  await mkdir(join(targetDir, "system-specs"), { recursive: true });
  await mkdir(join(targetDir, "changes"), { recursive: true });
  await mkdir(join(targetDir, "history"), { recursive: true });
  await mkdir(join(root, "docs", "design"), { recursive: true });
  const templates = templatesDir;
  await cp(join(templates, "config.template.yaml"), join(targetDir, "config.yaml"));
  await cp(join(templates, "project-state.template.yaml"), join(targetDir, "state.yaml"));
  await cp(join(templates, "orchestrator.template.md"), join(targetDir, "ORCHESTRATOR.md"));
  await cp(join(templates, "design-charter.template.md"), join(root, "docs", "design", "design-charter.md"));
  await cp(join(templates, "design-tokens.template.md"), join(root, "docs", "design", "design-tokens.md"));
  await cp(join(templates, "visual-qa-checklist.template.md"), join(root, "docs", "design", "visual-qa-checklist.md"));
  console.log(`Initialized SpecFlow in ${targetDir}. Fill in .specflow/ORCHESTRATOR.md (project rules for the orchestrator) and .specflow/config.yaml.`);
}

async function commandNew(changeId: string, prds: string[], labels: string[]): Promise<void> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(changeId)) fail("change-id must be lowercase kebab-case.");
  const config = await readConfig();
  const changesDir = join(flowDir(), "changes");
  if (config.execution?.max_active_changes !== undefined && await exists(changesDir)) {
    const entries = await readdir(changesDir, { withFileTypes: true });
    const active = await Promise.all(entries.filter((entry) => entry.isDirectory()).map((entry) => readYaml<Change>(join(changesDir, entry.name, "state.yaml"))));
    const activeCount = active.filter((change) => !["archived", "cancelled"].includes(change.state)).length;
    if (activeCount >= config.execution.max_active_changes) fail(`Cannot create change: max_active_changes (${config.execution.max_active_changes}) reached.`);
  }
  const dir = changeDir(changeId);
  if (await exists(dir)) fail(`Change ${changeId} already exists.`);
  await mkdir(join(dir, "specs"), { recursive: true });
  await mkdir(join(dir, "reviews"), { recursive: true });
  await mkdir(join(dir, "handoffs"), { recursive: true });
  for (const [source, target] of [
    ["proposal.template.md", "proposal.md"],
    ["tasks.template.md", "tasks.md"],
    ["design.template.md", "design.md"],
    ["ux-design.template.md", "ux-design.md"],
    ["test-report.template.md", "test_report.md"],
  ]) await writeFile(join(dir, target), (await readFile(join(templatesDir, source), "utf8")).replaceAll("<change-id>", changeId));
  const proposal = join(dir, "proposal.md");
  if (prds.length) await writeFile(proposal, `${await readFile(proposal, "utf8")}\n## Input PRDs\n\n${prds.map((prd) => `- ${prd}`).join("\n")}\n`);
  const change: Change = { change_id: changeId, state: "planning", created_at: now(), updated_at: now(), specs: [], leases: [], history: [], ...(labels.length ? { labels } : {}) };
  record(change, "change_created", prds.length ? `PRDs: ${prds.join(", ")}` : "No PRD supplied");
  await saveChange(change);
  console.log(`Created change ${changeId} at ${relative(process.cwd(), dir)}`);
}

async function commandAddSpec(changeId: string, specId: string, title: string, dependencies: string[], paths: string[]): Promise<void> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(specId)) fail("spec-id must be lowercase kebab-case.");
  const change = await readChange(changeId);
  if (change.state !== "planning") fail(`Specs can only be added while planning (currently ${change.state}).`);
  if (change.specs.some((spec) => spec.id === specId)) fail(`Spec ${specId} already exists.`);
  for (const dependency of dependencies) getSpec(change, dependency);
  const specPath = join(changeDir(changeId), "specs", `${specId}.md`);
  const specTemplate = await readFile(join(templatesDir, "spec.template.md"), "utf8");
  await writeFile(specPath, specTemplate.replace("<domain>", specId).replace("<change-id>", changeId));
  change.specs.push({ id: specId, title, state: "todo", depends_on: dependencies, ...(paths.length ? { paths } : {}), qa_attempts: 0, qa_report: null });
  record(change, "spec_added", `${specId}${dependencies.length ? ` depends_on:${dependencies.join(",")}` : ""}${paths.length ? ` paths:${paths.join(",")}` : ""}`);
  await saveChange(change);
  console.log(`Added spec ${specId} to ${changeId}.`);
}

async function commandAddPath(changeId: string, specId: string, paths: string[], reason: string, confirmed: boolean): Promise<void> {
  if (!confirmed) fail("Widening a spec's write scope requires --confirm (human-approved).");
  if (!reason.trim()) fail("add-path requires a nonempty --reason.");
  if (!paths.length) fail("add-path requires at least one --path.");
  const config = await readConfig();
  const change = await readChange(changeId);
  if (["archived", "cancelled"].includes(change.state)) fail(`Cannot change scope in state ${change.state}.`);
  const spec = getSpec(change, specId);
  if (spec.state === "qa_passed") fail(`Spec ${specId} already passed QA; reopen it first.`);
  // A spec without its own paths uses the configured default; widening keeps that default instead of replacing it.
  const current = spec.paths?.length ? spec.paths : implementerPaths(config);
  const added = paths.filter((path) => !current.includes(path));
  if (!added.length) fail("All paths are already in the spec scope.");
  spec.paths = [...current, ...added];
  // The running implementer's task widens too, so its result can be imported with the approved files.
  const lease = change.leases.find((item) => item.spec_id === specId && item.role === "implementer");
  if (lease) {
    const taskPath = join(changeDir(changeId), "handoffs", `${lease.task_id}.yaml`);
    const task = await readYaml<Task>(taskPath);
    task.allowed_paths = [...task.allowed_paths, ...added.filter((path) => !task.allowed_paths.includes(path))];
    await writeYaml(taskPath, task);
  }
  record(change, "spec_paths_added", JSON.stringify({ spec: specId, paths: added, reason: reason.trim(), ...(lease ? { task: lease.task_id } : {}) }));
  await saveChange(change);
  console.log(`Added ${added.join(", ")} to ${specId}${lease ? ` and its running task ${lease.task_id}` : ""}.`);
}

async function commandSubmitPlan(changeId: string): Promise<void> {
  const config = await readConfig();
  const change = await readChange(changeId);
  if (change.state !== "planning") fail(`Cannot submit a plan in state ${change.state}.`);
  if (!change.specs.length) fail("Cannot submit a plan without specs.");
  const dir = changeDir(changeId);
  await assertDesignReady(dir);
  for (const required of config.artifacts?.required_before_implementation ?? []) {
    const present = required === "delta_spec"
      ? (await readdir(join(dir, "specs"))).some((entry) => entry.endsWith(".md"))
      : await exists(join(dir, `${required}.md`));
    if (!present) fail(`Cannot submit plan: missing required artifact ${required}.`);
  }
  change.state = "awaiting_plan_approval";
  record(change, "plan_submitted");
  await saveChange(change);
  console.log(`Submitted ${changeId} for plan approval.`);
}

async function commandStatus(changeId?: string): Promise<void> {
  await readConfig();
  const ids = changeId ? [changeId] : (await readdir(join(flowDir(), "changes"), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  if (!ids.length) return console.log("No active changes.");
  for (const id of ids) {
    const change = await readChange(id);
    const summary = change.specs.length ? change.specs.map((spec) => `${spec.id}:${spec.state}`).join(", ") : "no specs yet";
    console.log(`${change.change_id}  ${change.state}  ${summary}`);
  }
}

interface NextAction {
  kind: "dispatch" | "wait" | "operator" | "human" | "anomaly";
  detail: string;
  command?: string;
  spec_id?: string;
  task_id?: string;
}

async function changeIds(changeId?: string): Promise<string[]> {
  if (changeId) return [changeId];
  const dir = join(flowDir(), "changes");
  if (!(await exists(dir))) return [];
  return (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

function relativeTime(iso: string): string {
  const minutes = Math.round((Date.parse(iso) - Date.now()) / 60_000);
  const size = Math.abs(minutes);
  const text = size >= 60 ? `${Math.floor(size / 60)}h${String(size % 60).padStart(2, "0")}m` : `${size}m`;
  return minutes >= 0 ? `in ${text}` : `${text} ago`;
}

// Read-only: derives the operator's next steps from a copy of the change, settling leases exactly as the next
// dispatch would (`alive` are overdue leases whose worker still runs, so they are renewed rather than expired).
function nextActions(source: Change, config: Config, alive = new Set<string>()): { change: Change; expired: Lease[]; actions: NextAction[] } {
  const change = structuredClone(source);
  renewLeases(change, alive, config, false);
  const before = change.leases;
  expireLeases(change);
  const expired = before.filter((lease) => !change.leases.includes(lease));
  const c = change.change_id;
  const actions: NextAction[] = [];
  const label = (lease: Lease) => `${lease.role === "subagent" ? `subagent:${lease.subagent_role ?? "?"}` : lease.role}${lease.spec_id ? `:${lease.spec_id}` : ""}`;
  for (const lease of expired) {
    actions.push({ kind: "operator", spec_id: lease.spec_id, task_id: lease.task_id, detail: `Lease for ${label(lease)} task ${lease.task_id} expired ${relativeTime(lease.expires_at)}. If its worker finished, import the result now; the next dispatch reclaims the lease and rejects that result afterwards.` });
  }
  if (["archived", "cancelled"].includes(change.state)) return { change, expired, actions };
  for (const lease of change.leases) {
    actions.push({ kind: "wait", spec_id: lease.spec_id, task_id: lease.task_id, detail: `Wait for ${label(lease)} task ${lease.task_id} (lease expires ${relativeTime(lease.expires_at)}); import its result when the worker reports.`, command: `specflow import-result ${c} ${lease.task_id} .specflow/changes/${c}/handoffs/${lease.task_id}.result.yaml` });
  }
  const resolveCommand = `specflow resolve ${c} <previous|planning|ready|repairing|cancelled> --reason "<decision>"`;
  switch (change.state) {
    case "draft":
    case "planning":
      if (change.leases.some((lease) => lease.role === "planner")) break;
      if (!change.specs.length) actions.push({ kind: "dispatch", detail: "No specs yet: dispatch the planner to write proposal, Delta Specs and tasks.", command: `specflow dispatch ${c} planner` });
      else actions.push({ kind: "operator", detail: "Check the planning artifacts, then submit the plan for human approval.", command: `specflow submit-plan ${c}` });
      break;
    case "awaiting_plan_approval":
      actions.push({ kind: "human", detail: "Plan is waiting for human approval.", command: `specflow approve ${c}` });
      break;
    case "decision_required":
    case "blocked": {
      const cause = [...change.history].reverse().find((event) => ["decision_required", "task_blocked", "blocked"].includes(event.event));
      actions.push({ kind: "human", detail: `Change is ${change.state}${cause?.detail ? `: ${cause.detail}` : ""}${change.resume_state ? ` (resume_state: ${change.resume_state})` : ""}. A human decides, then the operator records it.`, command: resolveCommand });
      break;
    }
    case "awaiting_archive_approval":
      actions.push({ kind: "operator", detail: "All specs passed QA: run the full checks, record real results in test_report.md, then validate.", command: `specflow validate ${c}` });
      actions.push({ kind: "human", detail: "After human acceptance, archive merges the Delta Specs into System Specs.", command: `specflow archive ${c}` });
      break;
    default: {
      const max = config.execution?.max_parallel_workers;
      let free = max === undefined ? Number.POSITIVE_INFINITY : max - change.leases.length;
      let deferred = 0;
      for (const spec of change.specs) {
        if (change.leases.some((lease) => lease.spec_id === spec.id)) continue;
        let action: NextAction | undefined;
        if (spec.state === "ready") action = { kind: "dispatch", spec_id: spec.id, detail: `Dispatch the implementer for ${spec.id}.`, command: `specflow dispatch ${c} implementer --spec ${spec.id}` };
        else if (spec.state === "repairing") action = { kind: "dispatch", spec_id: spec.id, detail: `Dispatch a repair round for ${spec.id} (attempt ${spec.qa_attempts}); fix only the findings in ${spec.qa_report ?? "the latest QA report"}.`, command: `specflow dispatch ${c} implementer --spec ${spec.id}` };
        else if (spec.state === "reviewing") action = { kind: "dispatch", spec_id: spec.id, detail: `Dispatch the reviewer for ${spec.id}.`, command: `specflow dispatch ${c} reviewer --spec ${spec.id}` };
        else if (spec.state === "implementing") action = { kind: "anomaly", spec_id: spec.id, detail: `Spec ${spec.id} is implementing without a lease; inspect state.yaml history before dispatching.` };
        if (!action) continue;
        if (action.kind === "dispatch" && free <= 0) { deferred += 1; continue; }
        if (action.kind === "dispatch") free -= 1;
        actions.push(action);
      }
      if (deferred) actions.push({ kind: "wait", detail: `${deferred} more dispatch(es) become possible when a worker finishes (max_parallel_workers: ${max}).` });
      if (!actions.length) {
        const waiting = change.specs.filter((spec) => spec.state === "todo").map((spec) => `${spec.id} (needs ${spec.depends_on.join(", ") || "nothing"})`);
        actions.push({ kind: "anomaly", detail: change.specs.length && change.specs.every((spec) => spec.state === "qa_passed")
          ? `All specs passed QA but the change is still ${change.state}; inspect state.yaml.`
          : `No runnable spec in state ${change.state}.${waiting.length ? ` Waiting on dependencies: ${waiting.join("; ")}.` : ""}` });
      }
    }
  }
  return { change, expired, actions };
}

function formatActions(actions: NextAction[]): string[] {
  if (!actions.length) return ["  (nothing to do)"];
  return actions.flatMap((action) => [`  [${action.kind}] ${action.detail}`, ...(action.command ? [`      $ ${action.command}`] : [])]);
}

async function commandNext(changeId: string | undefined, json: boolean): Promise<void> {
  const config = await readConfig();
  const ids = await changeIds(changeId);
  const results = await Promise.all(ids.map(async (id) => {
    const source = await readChange(id);
    const { change, actions } = nextActions(source, config, await liveOverdueLeases(source));
    return { change_id: change.change_id, state: change.state, actions };
  }));
  if (json) return console.log(JSON.stringify(changeId ? results[0] : results, null, 2));
  if (!results.length) return console.log("No active changes.");
  console.log(results.map((result) => [`${result.change_id}  ${result.state}`, ...formatActions(result.actions)].join("\n")).join("\n\n"));
}

async function commandBrief(changeId: string | undefined, eventCount: number): Promise<void> {
  const config = await readConfig();
  const ids = await changeIds(changeId);
  if (!ids.length) return console.log("No active changes.");
  const sections: string[] = [];
  for (const id of ids) {
    const source = await readChange(id);
    const alive = await liveOverdueLeases(source);
    const { change, expired, actions } = nextActions(source, config, alive);
    const lines = [`# ${change.change_id}  state: ${change.state}  updated ${relativeTime(source.updated_at)}${change.labels?.length ? `  labels: ${change.labels.join(", ")}` : ""}`];
    const passed = change.specs.filter((spec) => spec.state === "qa_passed").length;
    lines.push("", `Specs (${passed}/${change.specs.length} qa_passed)`);
    const width = Math.max(0, ...change.specs.map((spec) => spec.id.length));
    for (const spec of change.specs) {
      const extras = [spec.depends_on.length ? `deps: ${spec.depends_on.join(", ")}` : "", spec.qa_attempts ? `repairs: ${spec.qa_attempts}` : "", spec.qa_report ? `qa: ${spec.qa_report}` : ""].filter(Boolean).join("  ");
      lines.push(`  ${spec.id.padEnd(width)}  ${spec.state.padEnd(12)}${extras ? `  ${extras}` : ""}`.trimEnd());
    }
    lines.push("", "Leases");
    if (!source.leases.length) lines.push("  (none)");
    for (const lease of source.leases) {
      const handoff = join(changeDir(id), "handoffs", `${lease.task_id}.yaml`);
      const runtime = (await exists(handoff)) ? (await readYaml<Task>(handoff)).runtime : undefined;
      const status = alive.has(lease.id) ? `overdue ${relativeTime(lease.expires_at)}, worker alive (renewed on next write)`
        : expired.some((item) => item.id === lease.id) || Date.parse(lease.expires_at) <= Date.now() ? `EXPIRED ${relativeTime(lease.expires_at)}` : `expires ${relativeTime(lease.expires_at)}`;
      lines.push(`  ${lease.task_id}  ${lease.role}${lease.spec_id ? `:${lease.spec_id}` : ""}  ${status}${runtime ? `  ${describeRuntime(runtime)}` : ""}`);
    }
    const recent = eventCount > 0 ? source.history.slice(-eventCount) : [];
    lines.push("", `Recent events (last ${recent.length} of ${source.history.length})`);
    for (const event of recent) {
      const detail = event.detail && event.detail.length > 160 ? `${event.detail.slice(0, 157)}...` : event.detail;
      lines.push(`  ${event.at.slice(0, 16).replace("T", " ")}  ${event.event}${detail ? `  ${detail}` : ""}`);
    }
    lines.push("", "Next", ...formatActions(actions));
    sections.push(lines.join("\n"));
  }
  console.log(sections.join("\n\n"));
}

async function commandValidate(changeId?: string): Promise<void> {
  const config = await readConfig();
  const ids = changeId ? [changeId] : (await readdir(join(flowDir(), "changes"), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const errors: string[] = [];
  for (const id of ids) {
    const change = await readChange(id);
    if (!change.change_id || !change.state || !Array.isArray(change.specs)) errors.push(`${id}: malformed state.yaml`);
    for (const spec of change.specs) for (const dependency of spec.depends_on) if (!change.specs.some((other) => other.id === dependency)) errors.push(`${id}/${spec.id}: missing dependency ${dependency}`);
    for (const file of (await readdir(join(changeDir(id), "specs"))).filter((entry) => entry.endsWith(".md"))) {
      if (!hasDeltaRequirements(parseDelta(await readFile(join(changeDir(id), "specs", file), "utf8")))) errors.push(`${id}/${file}: no recognized Delta Spec requirements; use ADDED, MODIFIED, or REMOVED Requirements sections`);
    }
    if (["implementing", "reviewing", "repairing"].includes(change.state) && !change.leases.length && change.state === "implementing") errors.push(`${id}: implementing without a lease`);
    if (change.state === "awaiting_plan_approval") for (const required of config.artifacts?.required_before_implementation ?? []) if (required === "delta_spec" ? !(await readdir(join(changeDir(id), "specs"))).length : !(await exists(join(changeDir(id), `${required}.md`)))) errors.push(`${id}: missing required artifact ${required}`);
    if (change.state === "awaiting_archive_approval") errors.push(...(await archiveArtifactErrors(change, config, changeDir(id))).map((error) => `${id}: ${error}`));
  }
  if (errors.length) fail(`Validation failed:\n${errors.map((error) => `- ${error}`).join("\n")}`);
  console.log(`Validation passed${changeId ? ` for ${changeId}` : ""}.`);
}

async function commandApprove(changeId: string): Promise<void> {
  const config = await readConfig();
  const change = await readChange(changeId);
  if (change.state !== "awaiting_plan_approval") fail(`Cannot approve change in state ${change.state}. Planner must first submit a plan for approval.`);
  if (!change.specs.length) fail("Cannot approve a plan without specs. Add specs to state.yaml first.");
  transitionToReady(change, config.execution?.sequential_specs ?? true);
  record(change, "plan_approved");
  await saveChange(change);
  console.log(`Approved ${changeId}; state is now ${change.state}.`);
}

async function commandResolve(changeId: string, target: string, reason: string): Promise<void> {
  const config = await readConfig();
  const allowed = ["previous", "planning", "ready", "repairing", "cancelled"];
  if (!allowed.includes(target)) fail(`resolve target must be one of: ${allowed.join(", ")}.`);
  const change = await readChange(changeId);
  if (!["blocked", "decision_required"].includes(change.state)) fail(`Can only resolve blocked or decision_required changes (currently ${change.state}).`);
  let resolvedTarget = target === "previous" ? change.resume_state ?? fail("No previous state was recorded.") : target as ChangeState;
  for (const spec of change.specs) {
    if (spec.state === "implementing" && !change.leases.some((lease) => lease.spec_id === spec.id)) {
      spec.state = "ready";
      record(change, "spec_released", `${spec.id}: implementing without a lease`);
    }
  }
  if (resolvedTarget === "implementing" && !change.leases.length) resolvedTarget = "ready";
  if (resolvedTarget === "repairing" && !change.specs.some((spec) => spec.state === "repairing")) {
    // A human answering a reviewer escalation with "send it back" returns the reviewed spec to its implementer.
    for (const spec of change.specs) {
      if (spec.state === "reviewing" && !change.leases.some((lease) => lease.spec_id === spec.id)) {
        spec.state = "repairing";
        record(change, "spec_returned_to_implementer", spec.id);
      }
    }
  }
  if (resolvedTarget === "repairing" && !change.specs.some((spec) => spec.state === "repairing")) fail("Cannot resolve to repairing without a spec in repairing state.");
  if (resolvedTarget === "ready" && !change.specs.some((spec) => spec.state === "ready")) transitionToReady(change, config.execution?.sequential_specs ?? true);
  else change.state = resolvedTarget;
  change.resume_state = undefined;
  record(change, "human_resolution", `${resolvedTarget}${reason ? `: ${reason}` : ""}`);
  await saveChange(change);
  console.log(`Resolved ${changeId} to ${change.state}.`);
}

async function commandReopenQa(changeId: string, specId: string, reason: string, confirmed: boolean): Promise<void> {
  if (!confirmed) fail("Reopening QA requires --confirm.");
  if (!reason.trim()) fail("Reopening QA requires a nonempty --reason.");
  if (!specId) fail("Reopening QA requires --spec <spec-id>.");
  const change = await readChange(changeId);
  if (change.state !== "awaiting_archive_approval") fail(`Cannot reopen QA in state ${change.state}.`);
  const spec = getSpec(change, specId);
  if (spec.state !== "qa_passed") fail(`Cannot reopen QA for spec ${specId} in state ${spec.state}.`);
  if (change.leases.length) fail("Cannot reopen QA while leases are active.");
  record(change, "qa_reopened", JSON.stringify({ spec: specId, reason: reason.trim(), previous_qa_report: spec.qa_report ?? null }));
  spec.qa_report = null;
  spec.state = "repairing";
  change.state = "repairing";
  spec.updated_at = now();
  change.updated_at = spec.updated_at;
  const statePath = join(changeDir(changeId), "state.yaml");
  const tempPath = `${statePath}.${id("reopen")}.tmp`;
  try {
    await writeYaml(tempPath, change);
    await rename(tempPath, statePath);
  } finally {
    await rm(tempPath, { force: true });
  }
  await updateProjectIndex();
  console.log(`Reopened QA for ${specId} in ${changeId}; state is repairing.`);
}

async function commandDispatch(changeId: string, role: Role, specId?: string, allowFallback = false): Promise<void> {
  if (!(["planner", "implementer", "reviewer"] as const).includes(role)) fail("role must be planner, implementer, or reviewer.");
  const config = await readConfig();
  const change = await readChange(changeId);
  await settleLeases(change, config);
  const maxWorkers = config.execution?.max_parallel_workers;
  if (maxWorkers !== undefined && change.leases.length >= maxWorkers) fail(`Cannot dispatch: max_parallel_workers (${maxWorkers}) reached.`);
  let spec: SpecItem | undefined;
  if (role !== "planner") {
    if (!specId) fail(`--spec is required for ${role}.`);
    spec = getSpec(change, specId);
    if (role === "implementer") await assertDesignReady(changeDir(changeId));
    if (role === "implementer" && !["ready", "repairing"].includes(spec.state)) fail(`Spec ${spec.id} is not ready for implementation (${spec.state}).`);
    if (role === "reviewer" && spec.state !== "reviewing") fail(`Spec ${spec.id} is not ready for review (${spec.state}).`);
    ensureNoActiveLease(change, spec.id);
  } else {
    if (change.state !== "planning") fail(`Planner can only be dispatched while planning (currently ${change.state}).`);
    ensureNoActiveLease(change);
  }
  const route = resolveRoute(config, change, role);
  const adapterName = config.agents?.[route]?.adapter ?? route;
  if (!ADAPTERS.includes(adapterName)) fail(`Route ${route} resolves to unknown adapter ${adapterName} (expected ${ADAPTERS.join(", ")}).`);
  const taskId = id(role);
  const leaseId = id("lease");
  const expires = new Date(Date.now() + (config.execution?.lease_minutes ?? 45) * 60_000).toISOString();
  const designInputs: string[] = [];
  if (role !== "planner") for (const artifact of ["design.md", "ux-design.md"]) if (await completedArtifact(changeDir(changeId), artifact)) designInputs.push(artifact);
  const changeGlob = `.specflow/changes/${changeId}/**`;
  const baseline = await scopeBaseline(process.cwd());
  const task: Task = {
    task_id: taskId, change_id: changeId, role, ...(spec ? { target_spec: spec.id } : {}), adapter: adapterName, lease_id: leaseId,
    inputs: role === "planner" ? ["proposal.md"] : ["proposal.md", "tasks.md", `specs/${spec?.id}.md`, ...designInputs],
    allowed_paths: role === "implementer" ? [...(spec?.paths?.length ? spec.paths : implementerPaths(config)), changeGlob] : [changeGlob],
    expected_outputs: role === "reviewer" ? ["qa_report", "result"] : ["result"], test_commands: config.quality?.test_commands ?? [], next_on_success: role === "implementer" ? "reviewing" : "ready", subagents: "forbidden",
    ...(baseline ? { scope_baseline: baseline } : {}),
  };
  const handoffPath = join(changeDir(changeId), "handoffs", `${taskId}.yaml`);
  await writeYaml(handoffPath, task);
  let fallback: string | undefined;
  if (adapterName === "hc") {
    try {
      const hc = config.hc ?? {};
      const command = hc.command?.[role] ?? ["claude"];
      const nativeArgs = (spec ? hc.spec_args?.[spec.id]?.[role] : undefined) ?? hc.args?.[role] ?? [];
      // Workers report to a fixed name when configured, so a restarted orchestrator keeps receiving them.
      const reportTo = hc.report_to ?? process.env.HC_TERMINAL_ID;
      const prompt = [
        taskPrompt(task),
        hc.prompt_append?.all,
        hc.prompt_append?.[role],
        reportTo ? `完成（已写好 result.yaml）或卡住时，运行 hc send ${reportTo} "<一句话结果或阻塞原因>" 通知编排者。` : undefined,
      ].filter((part): part is string => Boolean(part?.trim())).join("\n\n");
      // hc terminals start from the core's environment, not the caller's; forward selected variables through env(1).
      const forwarded = (hc.inherit_env ?? []).flatMap((name) => process.env[name] !== undefined ? [`${name}=${process.env[name]}`] : []);
      const name = hcWorkerName(role, spec?.id, taskId);
      const labels: Record<string, string> = { ...(hc.labels ?? {}), "specflow.change": changeId, "specflow.task": taskId, "specflow.role": role, ...(spec ? { "specflow.spec": spec.id } : {}) };
      const response = await hcCommand([
        "run", "--bg", "--json", "--name", name, "--cwd", process.cwd(),
        ...(hc.outlive_parent === false ? [] : ["--outlive-parent"]),
        ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
        "--", ...(forwarded.length ? ["env", ...forwarded] : []), ...command, ...nativeArgs, prompt,
      ], process.cwd());
      const address = response?.address;
      if (typeof address !== "string" || !address) fail("hc did not return a terminal address.");
      task.runtime = { provider: "hc", address, name, state: "working", ...(reportTo ? { report_to: reportTo } : {}), command: [...command, ...nativeArgs] };
      record(change, "hc_worker_started", `${name}:${address}: ${[...command, ...nativeArgs].join(" ")}${reportTo ? ` -> ${reportTo}` : ""}`);
      await writeYaml(handoffPath, task);
    } catch (error) {
      const detail = error instanceof Error ? (error as Error & { stderr?: string }).stderr?.trim() || error.message : String(error);
      // A silent fallback leaves an unattended manual handoff behind; take no lease unless the operator opts in.
      if (!allowFallback) {
        await rm(handoffPath, { force: true });
        fail(`hc launch failed: ${detail}\nNothing was dispatched. Fix hc (is the core running?) and retry, or re-run with --allow-fallback to hand the task over manually.`);
      }
      fallback = `hc launch failed: ${detail}`;
      record(change, "adapter_fallback", fallback);
    }
  }
  change.leases.push({
    id: leaseId,
    task_id: taskId,
    role,
    ...(spec ? { spec_id: spec.id, previous_spec_state: spec.state, previous_change_state: change.state } : {}),
    expires_at: expires,
  });
  if (role === "implementer" && spec) { spec.state = "implementing"; change.state = "implementing"; }
  if (role === "reviewer" && spec) change.state = "reviewing";
  record(change, "task_dispatched", `${role}:${taskId}${spec ? `:${spec.id}` : ""}:route=${route}`);
  if (!baseline) record(change, "scope_unchecked", `${taskId}: not a git worktree; import cannot verify allowed_paths`);
  if (role === "reviewer") await cp(join(templatesDir, "qa-report.template.md"), join(changeDir(changeId), "reviews", `${taskId}.md`));
  await saveChange(change);
  if (fallback) console.error(`specflow: warning: ${fallback}; falling back to a manual handoff.`);
  const worker = task.runtime ? ` ${describeRuntime(task.runtime)}.` : ` Manual handoff: specflow prompt ${changeId} ${taskId}.`;
  console.log(`Dispatched ${role} task ${taskId}. Handoff: .specflow/changes/${changeId}/handoffs/${taskId}.yaml.${worker}`);
}

async function commandDispatchSubagent(changeId: string, subagentRole: SubagentRole, specId: string | undefined, taskDescription: string): Promise<void> {
  const config = await readConfig();
  const policy = config.subagents;
  if (!policy || policy.default !== "orchestrator_only") fail("Subagent dispatch requires subagents.default: orchestrator_only.");
  if (!(policy.allowed_roles ?? []).includes(subagentRole)) fail(`Subagent role ${subagentRole} is not allowed by config.`);
  const change = await readChange(changeId);
  await settleLeases(change, config);
  const activeSubagents = change.leases.filter((lease) => lease.role === "subagent").length;
  if (activeSubagents >= (policy.max_concurrency ?? 1)) fail(`Cannot dispatch subagent: max_concurrency (${policy.max_concurrency ?? 1}) reached.`);
  if (specId) getSpec(change, specId);
  const taskId = id("subagent");
  const leaseId = id("lease");
  const minutes = (policy.max_runtime_minutes ?? 10);
  const task: Task = {
    task_id: taskId, change_id: changeId, role: "subagent", ...(specId ? { target_spec: specId } : {}), subagent_role: subagentRole,
    adapter: policy.adapter ?? "manual", lease_id: leaseId,
    inputs: ["proposal.md", ...(specId ? [`specs/${specId}.md`] : []), "tasks.md"], allowed_paths: [],
    expected_outputs: ["result"], test_commands: [], next_on_success: "report", subagents: "orchestrator_only",
  };
  const baseline = await scopeBaseline(process.cwd());
  if (baseline) task.scope_baseline = baseline;
  change.leases.push({ id: leaseId, task_id: taskId, role: "subagent", subagent_role: subagentRole, ...(specId ? { spec_id: specId } : {}), expires_at: new Date(Date.now() + minutes * 60_000).toISOString() });
  record(change, "subagent_dispatched", `${subagentRole}:${taskId}${taskDescription ? `:${taskDescription}` : ""}`);
  await writeYaml(join(changeDir(changeId), "handoffs", `${taskId}.yaml`), task);
  await saveChange(change);
  console.log(`Dispatched read-only ${subagentRole} task ${taskId}. Handoff: .specflow/changes/${changeId}/handoffs/${taskId}.yaml`);
}

async function commandPrompt(changeId: string, taskId: string): Promise<void> {
  const path = join(changeDir(changeId), "handoffs", `${taskId}.yaml`);
  const task = await readYaml<Task>(path);
  console.log(taskPrompt(task));
}

async function commandMonitor(changeId: string, taskId: string, wait: boolean, timeout: string): Promise<void> {
  const task = await readYaml<Task>(join(changeDir(changeId), "handoffs", `${taskId}.yaml`));
  if (task.runtime?.provider === "hc") {
    const runtime = task.runtime;
    const seconds = String(Math.max(1, Math.round(Number(timeout) / 1000)));
    const response = await hcCommand(wait ? ["wait", runtime.address, "--json", "--timeout", seconds] : ["get", runtime.address, "--json"], process.cwd());
    const ended = response?.ended === true || response?.state === "finished";
    const state = ended ? "exited" : String(response?.status ?? (wait ? response?.reason : undefined) ?? "unknown");
    runtime.state = state;
    runtime.approval_required = state === "blocked";
    await writeYaml(join(changeDir(changeId), "handoffs", `${taskId}.yaml`), task);
    const change = await readChange(changeId);
    record(change, "hc_probe", `${runtime.name}:${runtime.address}:${state}`);
    await saveChange(change);
    return console.log(`hc worker ${runtime.name} (${runtime.address}): ${state}${state === "blocked" ? `. A person is needed; inspect it with hc read ${runtime.address} --lines 0 before approving.` : ""}`);
  }
  fail(`Task ${taskId} has no running worker (manual handoff).`);
}

async function commandApproveAgent(changeId: string, taskId: string, key: string, confirmed: boolean): Promise<void> {
  if (!confirmed) fail("Agent approval requires --confirm after inspecting the worker's prompt (hc read <address> --lines 0).");
  const taskPath = join(changeDir(changeId), "handoffs", `${taskId}.yaml`);
  const task = await readYaml<Task>(taskPath);
  if (task.runtime?.provider === "hc") {
    const runtime = task.runtime;
    const current = await hcCommand(["get", runtime.address, "--json"], process.cwd());
    if (current?.status !== "blocked") fail(`Worker ${runtime.address} is not currently blocked (${current?.status ?? current?.state ?? "unknown"}); refusing to send an approval key.`);
    await hcCommand(["keys", runtime.address, key, "--json"], process.cwd());
    runtime.approval_required = false;
    runtime.state = "working";
    await writeYaml(taskPath, task);
    const change = await readChange(changeId);
    record(change, "hc_permission_approved", `${runtime.name}:${runtime.address}:${key}`);
    await saveChange(change);
    return console.log(`Approved hc worker ${runtime.name} (${runtime.address}) with key ${key}.`);
  }
  fail(`Task ${taskId} has no running worker (manual handoff).`);
}

// Every file the task changed since dispatch must be inside its allowed_paths (or a configured derived/exempt
// path, or owned by another running task in the same worktree). Refuses the import otherwise.
async function assertTaskScope(change: Change, task: Task, config: Config): Promise<void> {
  if (!task.scope_baseline) {
    record(change, "scope_unchecked", `${task.task_id}: no git baseline was recorded at dispatch`);
    console.error(`specflow: warning: task ${task.task_id} has no git baseline; its writes were not checked against allowed_paths.`);
    return;
  }
  const changed = await changedSinceBaseline(task.scope_baseline, process.cwd());
  const concurrent: Task[] = [];
  for (const lease of change.leases) {
    const path = join(changeDir(change.change_id), "handoffs", `${lease.task_id}.yaml`);
    if (lease.task_id !== task.task_id && await exists(path)) concurrent.push(await readYaml<Task>(path));
  }
  const report = checkScope(task, changed, config, concurrent);
  if (report.outside.length) {
    const widen = task.role === "implementer" && task.target_spec
      ? `, or have a human approve the scope: specflow add-path ${change.change_id} ${task.target_spec} --path '<glob>' --reason "<why>" --confirm`
      : "";
    fail(`Task ${task.task_id} changed files outside its allowed_paths:\n${report.outside.map((path) => `- ${path}`).join("\n")}\nRevert them${widen}; then import again.`);
  }
  const notes = [report.derived.length ? `derived: ${report.derived.join(", ")}` : "", report.concurrent.length ? `other tasks: ${report.concurrent.join(", ")}` : "", report.exempt.length ? `exempt: ${report.exempt.join(", ")}` : ""].filter(Boolean);
  record(change, "scope_checked", `${task.task_id}: ${changed.length} changed file(s) in scope${notes.length ? `; ${notes.join("; ")}` : ""}`);
}

async function commandImportResult(changeId: string, taskId: string, resultPath: string): Promise<void> {
  const config = await readConfig();
  const change = await readChange(changeId);
  const task = await readYaml<Task>(join(changeDir(changeId), "handoffs", `${taskId}.yaml`));
  const result = await readYaml<Result>(resolve(resultPath));
  if (result.task_id !== taskId || result.lease_id !== task.lease_id) fail("Result task_id or lease_id does not match the handoff.");
  validateResult(task, result);
  const leasesBeforeExpiry = change.leases.length;
  const matchingLease = change.leases.find((lease) => lease.id === task.lease_id);
  await settleLeases(change, config, matchingLease?.id);
  let leaseIndex = change.leases.findIndex((lease) => lease.id === task.lease_id);
  if (leaseIndex < 0) {
    if (change.leases.length !== leasesBeforeExpiry) await saveChange(change);
    fail("Lease is no longer active.");
  }
  const conflictingLease = change.leases.find((lease) => lease.id !== task.lease_id && (task.target_spec ? lease.spec_id === task.target_spec : lease.role === task.role));
  if (conflictingLease) fail(`Cannot import result while newer conflicting lease ${conflictingLease.id} is active.`);
  await assertTaskScope(change, task, config);
  if (Date.parse(matchingLease!.expires_at) <= Date.now()) record(change, "late_result_imported", `${task.lease_id}:${taskId}`);
  if (result.outcome === "blocked" || result.outcome === "needs_decision") {
    // A paused implementer gives its spec back; otherwise the spec stays "implementing" without a lease and cannot be redispatched.
    const pausedSpec = task.role === "implementer" && task.target_spec ? getSpec(change, task.target_spec) : undefined;
    if (pausedSpec?.state === "implementing") pausedSpec.state = matchingLease!.previous_spec_state ?? "ready";
    change.resume_state = pausedSpec ? matchingLease!.previous_change_state ?? "ready" : change.state;
    change.state = result.outcome === "blocked" ? "blocked" : "decision_required";
    record(change, result.outcome === "blocked" ? "task_blocked" : "decision_required", result.summary);
  }
  else if (task.role === "implementer") {
    const spec = getSpec(change, task.target_spec!);
    spec.state = "reviewing";
    change.state = "reviewing";
    record(change, "implementation_completed", spec.id);
  } else if (task.role === "subagent") {
    record(change, "subagent_completed", `${task.subagent_role}:${taskId}`);
  } else if (task.role === "reviewer") {
    const verdict = result.verdict;
    if (!verdict) fail("Reviewer result must include verdict: pass, repair, or escalation.");
    const spec = getSpec(change, task.target_spec!);
    const reportPath = join(changeDir(changeId), "reviews", `${taskId}.md`);
    if (!(await exists(reportPath))) fail(`Reviewer must create ${relative(process.cwd(), reportPath)} before importing a result.`);
    const stated = reportVerdicts(await readFile(reportPath, "utf8"));
    if (stated.length !== 1) fail(`The Verdict section of ${relative(process.cwd(), reportPath)} must state exactly one of pass, repair or escalation (found: ${stated.join(", ") || "none"}).`);
    if (stated[0] !== verdict) fail(`QA report verdict ${stated[0]} does not match result verdict ${verdict}.`);
    await assertDesignQa(changeDir(changeId), reportPath);
    spec.qa_report = relative(changeDir(changeId), reportPath);
    if (verdict === "pass") { spec.state = "qa_passed"; record(change, "qa_passed", spec.id); transitionToReady(change, config.execution?.sequential_specs ?? true); }
    else if (verdict === "repair") {
      const repair = config.quality?.auto_repair;
      const category = result.category ?? "unclassified";
      const escalates = (repair?.escalate_for ?? []).includes(category);
      const allowed = !escalates && repair?.enabled && (repair.only_for ?? []).includes(category);
      if (!allowed || spec.qa_attempts >= (repair?.max_attempts ?? 0)) { change.resume_state = change.state; change.state = "decision_required"; record(change, "decision_required", `${spec.id}:${allowed ? "repeated_failure" : category}`); }
      else { spec.qa_attempts += 1; spec.state = "repairing"; change.state = "repairing"; record(change, "repair_dispatched", `${spec.id}:attempt-${spec.qa_attempts}`); }
    } else { change.resume_state = change.state; change.state = "decision_required"; record(change, "decision_required", `${spec.id}:${result.category ?? "review_escalation"}`); }
  } else { change.state = "awaiting_plan_approval"; record(change, "plan_submitted"); }
  const canonicalResult = join(changeDir(changeId), "handoffs", `${taskId}.result.yaml`);
  if (resolve(resultPath) !== resolve(canonicalResult)) await cp(resolve(resultPath), canonicalResult);
  leaseIndex = change.leases.findIndex((lease) => lease.id === task.lease_id);
  change.leases.splice(leaseIndex, 1);
  const nextSpec = task.role === "reviewer" && config.execution?.auto_start_next_ready_spec && change.state === "ready"
    ? change.specs.find((item) => item.state === "ready")
    : undefined;
  await saveChange(change);
  console.log(`Imported ${task.role} result for ${taskId}; change state is now ${change.state}.`);
  // The import stands even if the follow-up dispatch fails, so the caller can still clean up the finished worker.
  if (nextSpec) {
    try { await commandDispatch(changeId, "implementer", nextSpec.id); }
    catch (error) { console.error(`specflow: warning: auto-dispatch of ${nextSpec.id} failed: ${error instanceof Error ? error.message : String(error)}\nRun: specflow dispatch ${changeId} implementer --spec ${nextSpec.id}`); }
  }
}

async function archiveArtifactErrors(change: Change, config: Config, source: string): Promise<string[]> {
  const errors: string[] = [];
  for (const required of config.artifacts?.required_before_archive ?? []) {
    if (required === "qa_report") {
      const complete = (await Promise.all(change.specs.map(async (spec) => Boolean(spec.qa_report && await exists(join(source, spec.qa_report!)))))).every(Boolean);
      if (!complete) errors.push("every spec must have an existing qa_report");
    } else {
      const artifact = required === "test_report" ? "test_report.md" : `${required}.md`;
      const artifactPath = join(source, artifact);
      if (!(await exists(artifactPath))) errors.push(`missing required artifact ${required}`);
      else if (required === "test_report" && /<command>|<result>/.test(await readFile(artifactPath, "utf8"))) errors.push("test_report.md still contains template placeholders");
    }
  }
  const impact = parseDesignImpact(await readFile(join(source, "proposal.md"), "utf8"));
  if (impact !== "none") {
    for (const spec of change.specs) {
      if (!spec.qa_report) continue;
      try { await assertDesignQa(source, join(source, spec.qa_report)); }
      catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
    }
  }
  return errors;
}

async function commandArchive(changeId: string): Promise<void> {
  const config = await readConfig();
  const change = await readChange(changeId);
  if (change.state !== "awaiting_archive_approval") fail(`Cannot archive change in state ${change.state}.`);
  const source = changeDir(changeId);
  const archiveErrors = await archiveArtifactErrors(change, config, source);
  if (archiveErrors.length) fail(`Cannot archive:\n${archiveErrors.map((error) => `- ${error}`).join("\n")}`);
  const target = join(flowDir(), "history", `${new Date().toISOString().slice(0, 10)}-${changeId}`);
  if (await exists(target)) fail(`Archive target already exists: ${target}`);
  const systemSpecs = join(flowDir(), "system-specs");
  const plans: Array<{ domain: string; output: string; actions: string[] }> = [];
  for (const file of (await readdir(join(source, "specs"))).filter((entry) => entry.endsWith(".md"))) {
    const domain = file.slice(0, -3);
    const delta = parseDelta(await readFile(join(source, "specs", file), "utf8"));
    if (!hasDeltaRequirements(delta)) fail(`Cannot archive ${domain}: no recognized Delta Spec requirements; use ADDED, MODIFIED, or REMOVED Requirements sections.`);
    const targetPath = join(systemSpecs, file);
    const requirements = (await exists(targetPath)) ? parseSystemRequirements(await readFile(targetPath, "utf8")) : new Map<string, Requirement>();
    const actions: string[] = [];
    for (const requirement of delta.added) {
      if (requirements.has(requirement.name)) fail(`Cannot archive ${domain}: ADDED requirement already exists: ${requirement.name}`);
      requirements.set(requirement.name, requirement);
      actions.push(`ADDED ${requirement.name}`);
    }
    for (const requirement of delta.modified) {
      if (!requirements.has(requirement.name)) fail(`Cannot archive ${domain}: MODIFIED requirement does not exist: ${requirement.name}`);
      requirements.set(requirement.name, requirement);
      actions.push(`MODIFIED ${requirement.name}`);
    }
    for (const requirement of delta.removed) {
      if (!requirements.has(requirement.name)) fail(`Cannot archive ${domain}: REMOVED requirement does not exist: ${requirement.name}`);
      requirements.delete(requirement.name);
      actions.push(`REMOVED ${requirement.name}`);
    }
    plans.push({ domain, output: renderSystemSpec(domain, requirements), actions });
  }
  for (const plan of plans) await writeAtomic(join(systemSpecs, `${plan.domain}.md`), plan.output);
  const report = ["# Sync Report", "", ...plans.flatMap((plan) => plan.actions.length ? [`## ${plan.domain}`, ...plan.actions.map((action) => `- ${action}`), ""] : [`## ${plan.domain}`, "- No recognized Delta Spec requirements.", ""])].join("\n");
  await writeAtomic(join(source, "sync_report.md"), report);
  change.state = "archived";
  record(change, "archive_completed", `Merged ${plans.length} Delta Spec file(s).`);
  change.updated_at = now();
  await writeYaml(join(source, "state.yaml"), change);
  await rename(source, target);
  await updateProjectIndex();
  console.log(`Archived ${changeId} to ${relative(process.cwd(), target)} and merged ${plans.length} Delta Spec file(s).`);
}

// Commands that read-modify-write a change hold its lock; read-only commands (status, brief, next, prompt) do not.
const MUTATING = new Set(["add-spec", "add-path", "submit-plan", "approve", "resolve", "reopen-qa", "dispatch", "dispatch-subagent", "monitor", "approve-agent", "import-result", "archive"]);

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command && MUTATING.has(command) && args[0] && !args[0].startsWith("--")) return withChangeLock(args[0], () => route(command, args));
  return route(command, args);
}

async function route(command: string | undefined, args: string[]): Promise<void> {
  if (!command || ["help", "--help", "-h"].includes(command)) return console.log(usage());
  if (["version", "--version", "-V"].includes(command)) {
    // A vendored runtime (.spec-workflow/) carries VERSION; a kit checkout does not.
    const versionFile = join(runtimeRoot, "VERSION");
    return console.log(await exists(versionFile) ? (await readFile(versionFile, "utf8")).trimEnd() : `kit checkout: ${runtimeRoot}`);
  }
  if (command === "init") return commandInit(args[0]);
  if (command === "new") {
    const [changeId, ...rest] = args;
    if (!changeId) fail("new requires <change-id>.");
    const prds = rest.flatMap((value, index) => value === "--prd" ? [rest[index + 1]] : []).filter(Boolean);
    const labels = rest.flatMap((value, index) => value === "--label" ? [rest[index + 1]] : []).filter((value): value is string => Boolean(value));
    return commandNew(changeId, prds, labels);
  }
  if (command === "add-spec") {
    const [changeId, specId, title, ...rest] = args;
    const dependencies = rest.flatMap((value, index) => value === "--depends-on" ? [rest[index + 1]] : []).filter((value): value is string => Boolean(value));
    const paths = rest.flatMap((value, index) => value === "--path" ? [rest[index + 1]] : []).filter((value): value is string => Boolean(value));
    return commandAddSpec(changeId ?? fail("add-spec requires <change-id>."), specId ?? fail("add-spec requires <spec-id>."), title ?? fail("add-spec requires <title>."), dependencies, paths);
  }
  if (command === "add-path") {
    const [changeId, specId, ...rest] = args;
    const paths = rest.flatMap((value, index) => value === "--path" ? [rest[index + 1]] : []).filter((value): value is string => Boolean(value));
    const reasonAt = rest.indexOf("--reason");
    return commandAddPath(changeId ?? fail("add-path requires <change-id>."), specId ?? fail("add-path requires <spec-id>."), paths, reasonAt >= 0 ? rest[reasonAt + 1] ?? "" : "", rest.includes("--confirm"));
  }
  if (command === "submit-plan") return commandSubmitPlan(args[0] ?? fail("submit-plan requires <change-id>."));
  if (command === "status") return commandStatus(args[0]);
  if (command === "next") {
    const changeId = args.find((value) => !value.startsWith("--"));
    return commandNext(changeId, args.includes("--json"));
  }
  if (command === "brief") {
    const eventsAt = args.indexOf("--events");
    const count = eventsAt >= 0 ? Number(args[eventsAt + 1]) : 10;
    if (!Number.isInteger(count) || count < 0) fail("--events must be a non-negative integer.");
    const changeId = args.find((value, index) => !value.startsWith("--") && (eventsAt < 0 || index !== eventsAt + 1));
    return commandBrief(changeId, count);
  }
  if (command === "validate") return commandValidate(args[0]);
  if (command === "approve") return commandApprove(args[0] ?? fail("approve requires <change-id>."));
  if (command === "resolve") {
    const [changeId, target, ...rest] = args;
    const reasonAt = rest.indexOf("--reason");
    return commandResolve(changeId ?? fail("resolve requires <change-id>."), target ?? fail("resolve requires <target>."), reasonAt >= 0 ? rest[reasonAt + 1] ?? "" : "");
  }
  if (command === "dispatch") {
    const [changeId, role, ...rest] = args;
    const specAt = rest.indexOf("--spec");
    return commandDispatch(changeId ?? fail("dispatch requires <change-id>."), role as Role, specAt >= 0 ? rest[specAt + 1] : undefined, rest.includes("--allow-fallback"));
  }
  if (command === "dispatch-subagent") {
    const [changeId, subagentRole, ...rest] = args;
    const specAt = rest.indexOf("--spec");
    const taskAt = rest.indexOf("--task");
    return commandDispatchSubagent(changeId ?? fail("dispatch-subagent requires <change-id>."), subagentRole as SubagentRole, specAt >= 0 ? rest[specAt + 1] : undefined, taskAt >= 0 ? rest[taskAt + 1] ?? "" : "");
  }
  if (command === "monitor") {
    const [changeId, taskId, ...rest] = args;
    const timeoutAt = rest.indexOf("--timeout");
    return commandMonitor(changeId ?? fail("monitor requires <change-id>."), taskId ?? fail("monitor requires <task-id>."), rest.includes("--wait"), timeoutAt >= 0 ? rest[timeoutAt + 1] ?? "30000" : "30000");
  }
  if (command === "approve-agent") {
    const [changeId, taskId, ...rest] = args;
    const keyAt = rest.indexOf("--key");
    return commandApproveAgent(changeId ?? fail("approve-agent requires <change-id>."), taskId ?? fail("approve-agent requires <task-id>."), keyAt >= 0 ? rest[keyAt + 1] ?? "enter" : "enter", rest.includes("--confirm"));
  }
  if (command === "prompt") return commandPrompt(args[0] ?? fail("prompt requires <change-id>."), args[1] ?? fail("prompt requires <task-id>."));
  if (command === "reopen-qa") {
    const [changeId, ...rest] = args;
    const specAt = rest.indexOf("--spec");
    const reasonAt = rest.indexOf("--reason");
    const spec = specAt >= 0 ? rest[specAt + 1] : undefined;
    const reason = reasonAt >= 0 ? rest[reasonAt + 1] : undefined;
    return commandReopenQa(changeId ?? fail("reopen-qa requires <change-id>."), spec?.startsWith("--") ? "" : spec ?? "", reason?.startsWith("--") ? "" : reason ?? "", rest.includes("--confirm"));
  }
  if (command === "import-result") return commandImportResult(args[0] ?? fail("import-result requires <change-id>."), args[1] ?? fail("import-result requires <task-id>."), args[2] ?? fail("import-result requires <result.yaml>."));
  if (command === "archive") return commandArchive(args[0] ?? fail("archive requires <change-id>."));
  fail(`Unknown command: ${command}\n\n${usage()}`);
}

main().catch((error: unknown) => {
  console.error(`specflow: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
