import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { type Lease, type Role, describeChange, record } from "../state.js";
import { type Stamp, awakeSince, sleptSince, stamp } from "../clock.js";
import { type Config, readConfig } from "../config.js";
import { type WorkerState, findHcWorker, hcCommand, terminalState, workerState } from "../hc.js";
import { leaseOverrun, observeWorkers, overrunNotice, releaseLease } from "../leases.js";
import { nextActions } from "../next.js";
import { changeDir, changeIds, readChange, saveChange, withChangeLock } from "../store.js";
import { type Result, type Task } from "../task.js";
import { execFile, exists, readYaml, writeYaml } from "../util.js";
import { adoptWorker, commandDispatch, commandImportResult } from "./execute.js";

// Brings every change back in step with reality after sleep, network loss or a reboot. It derives each step from
// state.yaml, the result files and hc, never from remembered messages, so it may run at any time and any number of
// times. It never approves, resolves, archives, widens a scope or answers a blocked worker.

// Local to this machine and boot, and outside the project, so it is neither committed nor seen by scope checks.
interface Tick {
  last: Stamp;
  stable_since: Stamp;
  notified: string[];
}

const NUDGE_GRACE_MS = 5 * 60_000;
const LAUNCH_GRACE_MS = 60_000;

function tickPath(): string {
  const key = createHash("sha256").update(process.cwd()).digest("hex").slice(0, 16);
  return join(process.env.XDG_RUNTIME_DIR ?? join(tmpdir(), `specflow-${userInfo().uid}`), "specflow", `${key}.yaml`);
}

async function readTick(): Promise<Tick | undefined> {
  const path = tickPath();
  if (!(await exists(path))) return undefined;
  const tick = await readYaml<Tick>(path).catch(() => undefined);
  return tick?.last && tick.stable_since ? tick : undefined;
}

async function online(config: Config): Promise<boolean> {
  const command = config.recovery?.online_command;
  if (!command) return true;
  try { await execFile(command[0]!, command.slice(1), { timeout: 15_000 }); return true; } catch { return false; }
}

export async function commandReconcile(changeId?: string): Promise<void> {
  const config = await readConfig();
  const enabled = config.recovery?.enabled === true;
  const now = stamp();
  const previous = await readTick();
  // Laptops wake for seconds and sleep again; act only after staying awake for a while.
  const interrupted = !previous || previous.last.boot !== now.boot || sleptSince(previous.last) > 2_000;
  const tick: Tick = { last: now, stable_since: interrupted ? now : previous!.stable_since, notified: previous?.notified ?? [] };
  await mkdir(dirname(tickPath()), { recursive: true });
  await writeYaml(tickPath(), tick);
  const stableFor = awakeSince(tick.stable_since);
  if (stableFor < (config.recovery?.stable_seconds ?? 90) * 1000) return console.log(`Waiting for a stable wake (${Math.round(stableFor / 1000)}s awake).`);

  const isOnline = await online(config);
  const notices: string[] = [];
  const reportTo = new Set<string>(config.hc?.report_to ? [config.hc.report_to] : []);
  for (const id of await changeIds(changeId)) {
    try {
      await withChangeLock(id, () => reconcileChange(id, config, enabled, isOnline, notices, reportTo));
    } catch (error) {
      notices.push(`${id}: reconcile failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!isOnline) notices.push("offline: no dispatch, nudge or replacement until the network is back");
  const key = (notice: string) => notice.replace(/\b(in )?(\d+h)?\d+m( ago)?\b/g, "");
  const fresh = notices.filter((notice) => !tick.notified.includes(key(notice)));
  console.log(notices.length ? notices.map((notice) => `- ${notice}`).join("\n") : "Nothing to reconcile.");
  // Only a delivered notice counts as notified, so an absent orchestrator is told later.
  if (!fresh.length) tick.notified = notices.map(key);
  else if (enabled && await notify(config, [...reportTo], fresh)) tick.notified = notices.map(key);
  await writeYaml(tickPath(), tick);
}

async function reconcileChange(id: string, config: Config, enabled: boolean, isOnline: boolean, notices: string[], reportTo: Set<string>): Promise<void> {
  const acted = new Set<string>();
  for (const lease of (await readChange(id)).leases) {
    const path = join(changeDir(id), "handoffs", `${lease.task_id}.yaml`);
    if (lease.role === "subagent" || !(await exists(path))) continue;
    const task = await readYaml<Task>(path);
    if (task.runtime?.report_to && !config.hc?.report_to) reportTo.add(task.runtime.report_to);
    const label = `${id}: ${lease.role}${lease.spec_id ? `:${lease.spec_id}` : ""} ${lease.task_id}`;
    if (lease.launching) {
      await settleLaunch(id, lease, task, config, enabled && isOnline, label, notices);
      acted.add(lease.task_id);
    } else if (enabled && task.runtime) {
      await reconcileWorker(id, lease, task, config, isOnline, label, notices);
      acted.add(lease.task_id);
    }
  }
  if (!enabled) return;
  // The step after the last import may have been lost with the orchestrator; leases were reported above.
  const change = await readChange(id);
  const { actions } = nextActions(change, config, await observeWorkers(change));
  for (const action of actions) {
    if (action.kind === "wait" || (action.task_id && acted.has(action.task_id))) continue;
    notices.push(`${id} (${describeChange(change)}): [${action.kind}] ${action.detail}`);
  }
}

// A launch that was interrupted before hc's answer was recorded: adopt the worker, or undo the dispatch.
async function settleLaunch(id: string, lease: Lease, task: Task, config: Config, mayReplace: boolean, label: string, notices: string[]): Promise<void> {
  const worker = await findHcWorker(task.task_id, process.cwd());
  if (worker === "unknown") { notices.push(`${label}: launch unconfirmed and hc cannot be asked; kept`); return; }
  const change = await readChange(id);
  if (typeof worker === "object") {
    await adoptWorker(change, task, worker, config);
    notices.push(`${label}: adopted running worker ${worker.address}`);
    return;
  }
  if (lease.granted && awakeSince(lease.granted) < LAUNCH_GRACE_MS) return;
  // A continuation carries the interrupted task's baseline: start it again from there rather than forget it.
  if (task.continues) {
    if (mayReplace) await replace(id, task, config, true, label, notices);
    else notices.push(`${label}: no worker was started for this continuation`);
    return;
  }
  releaseLease(change, lease);
  record(change, "launch_undone", `${lease.id}:${lease.task_id}: hc has no such worker`);
  await saveChange(change);
  await rm(join(changeDir(id), "handoffs", `${task.task_id}.yaml`), { force: true });
  if (task.role === "reviewer") await rm(join(changeDir(id), "reviews", `${task.task_id}.md`), { force: true });
  notices.push(`${label}: no worker was started; dispatch undone`);
}

async function hasResult(id: string, task: Task): Promise<boolean> {
  const path = join(changeDir(id), "handoffs", `${task.task_id}.result.yaml`);
  const result = (await exists(path)) ? await readYaml<Result>(path).catch(() => undefined) : undefined;
  return result?.task_id === task.task_id && result.lease_id === task.lease_id;
}

async function reconcileWorker(id: string, lease: Lease, task: Task, config: Config, isOnline: boolean, label: string, notices: string[]): Promise<void> {
  const state: WorkerState = await workerState(task.runtime, process.cwd());
  if (state === "unknown") { notices.push(`${label}: hc cannot be asked; lease kept, nothing replaced`); return; }
  if (state === "blocked") { notices.push(`${label}: worker ${task.runtime!.address} is blocked; a human must look`); return; }
  if (state === "none") return;
  if (state === "working") {
    if (leaseOverrun(lease)) notices.push(`${label}: worker ${task.runtime!.address} ${overrunNotice(lease, config.execution?.lease_minutes ?? 45).replace("<address>", task.runtime!.address)}`);
    return;
  }
  if (await hasResult(id, task)) {
    const path = join(changeDir(id), "handoffs", `${task.task_id}.result.yaml`);
    if (!config.recovery?.auto_import?.includes(task.role as Role)) { notices.push(`${label}: result ready; check and import it`); return; }
    try {
      await commandImportResult(id, task.task_id, path, isOnline);
      notices.push(`${label}: result imported`);
    } catch (error) {
      notices.push(`${label}: import refused: ${error instanceof Error ? error.message : String(error)}`);
    }
    return;
  }
  if (state === "lost") return replace(id, task, config, isOnline, label, notices);
  if (!isOnline) return;
  if (!lease.nudge) {
    const text = state === "error" ? "执行曾被中断（休眠、断网或接口错误）。请先用 git status 确认已完成部分，从中断处继续，完成后写好 result.yaml。" : "任务尚未交付 result.yaml。若已完成请按任务要求写好结果；若未完成请继续。";
    try { await hcCommand(["send", task.runtime!.address, text, "--json"], process.cwd()); } catch { notices.push(`${label}: worker is ${state} and could not be reminded`); return; }
    const change = await readChange(id);
    const current = change.leases.find((item) => item.id === lease.id);
    if (current) current.nudge = stamp();
    record(change, "worker_nudged", `${task.task_id}: ${state}`);
    await saveChange(change);
    return;
  }
  if (awakeSince(lease.nudge) < NUDGE_GRACE_MS) return;
  if (state === "stopped") { notices.push(`${label}: worker stopped without a result after a reminder; a human must look`); return; }
  // Still failing after a reminder: end this worker, and start another only once it is certainly gone.
  if ((task.attempt ?? 0) < (config.recovery?.max_redispatch ?? 2)) {
    await hcCommand(["kill", task.runtime!.address, "--json"], process.cwd()).catch(() => undefined);
    if (await workerState(task.runtime, process.cwd()) !== "lost") { notices.push(`${label}: failing worker ${task.runtime!.address} could not be ended`); return; }
  }
  await replace(id, task, config, isOnline, label, notices);
}

// Hands the interrupted work to a new worker in the same working copy, under a new lease.
async function replace(id: string, task: Task, config: Config, isOnline: boolean, label: string, notices: string[]): Promise<void> {
  const limit = config.recovery?.max_redispatch ?? 2;
  if ((task.attempt ?? 0) >= limit) { notices.push(`${label}: worker lost without a result after ${task.attempt ?? 0} continuation(s) (max_redispatch ${limit}); a human must decide`); return; }
  if (!isOnline) return;
  await commandDispatch(id, task.role as Role, task.target_spec, false, task);
  notices.push(`${label}: worker lost without a result; continued by a new worker (attempt ${(task.attempt ?? 0) + 1} of ${limit})`);
}

async function notify(config: Config, addresses: string[], notices: string[]): Promise<boolean> {
  const text = `SpecFlow reconcile：${notices.join("；")}。请先执行 specflow brief，再按手册继续。`;
  for (const address of addresses) {
    const state = await terminalState(address, process.cwd());
    if (!["working", "stopped"].includes(state)) continue;
    try { await hcCommand(["send", address, text, "--json"], process.cwd()); return true; } catch { /* try the next one */ }
  }
  const command = config.recovery?.notify_command;
  if (!command) return false;
  try { await execFile(command[0]!, [...command.slice(1), text], { timeout: 15_000 }); return true; } catch { return false; }
}
