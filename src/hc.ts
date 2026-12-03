import { type HcConfig } from "./config.js";
import { type Role } from "./state.js";
import { type Task, taskPrompt } from "./task.js";
import { execFile, fail } from "./util.js";

export interface HcRuntime {
  provider: "hc";
  address: string;
  name: string;
  state: string;
  report_to?: string;
  command: string[];
  approval_required?: boolean;
}

// What can be said about a task's worker. `lost` needs proof (hc answered that the terminal ended or is gone);
// `unknown` means hc could not be asked, so nothing may be concluded; `none` is a handoff hc does not run.
export type WorkerState = "working" | "blocked" | "error" | "stopped" | "lost" | "unknown" | "none";

export async function hcCommand(args: string[], project: string, timeout = 30_000): Promise<any> {
  const { stdout } = await execFile("hc", args, { cwd: project, env: process.env, timeout, maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(stdout);
}

// `hc get` reports status as { app, state }, `hc ls` and older versions as a string.
export function hcStatus(response: any): string | undefined {
  const status = typeof response?.status === "object" ? response.status?.state : response?.status;
  return typeof status === "string" ? status : undefined;
}

// hc names: 1-32 chars of a-z 0-9 - _, unique among live terminals; the task suffix keeps repeat dispatches distinct.
export function hcWorkerName(role: Role, specId: string | undefined, taskId: string): string {
  const short = { planner: "plan", implementer: "impl", reviewer: "rev" }[role];
  const suffix = taskId.slice(-5).toLowerCase().replace(/[^a-z0-9]/g, "x");
  const middle = (specId ?? "change").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 32 - short.length - suffix.length - 2);
  return `${short}-${middle}-${suffix}`;
}

export function describeRuntime(runtime: Task["runtime"]): string {
  return runtime ? `worker: ${runtime.name} (${runtime.address}, ${runtime.state})` : "";
}

export async function terminalState(address: string, project: string): Promise<WorkerState> {
  try {
    const response = await hcCommand(["get", address, "--json"], project, 10_000);
    if (response?.ended === true || response?.state === "finished") return "lost";
    const status = hcStatus(response);
    if (status === "blocked" || status === "error") return status;
    return status === "done" || status === "idle" ? "stopped" : "working";
  } catch (error) {
    // Exit 3 is hc's not_found, 11 its finished. Anything else (timeout, no core, no hc) proves nothing.
    return [3, 11].includes((error as { code?: unknown }).code as number) ? "lost" : "unknown";
  }
}

export async function workerState(runtime: Task["runtime"], project: string): Promise<WorkerState> {
  return runtime?.provider === "hc" ? terminalState(runtime.address, project) : "none";
}

// The terminal hc started for a task, found by the label every worker carries. `unknown`: hc could not be asked.
export async function findHcWorker(taskId: string, project: string): Promise<{ address: string; name: string } | "absent" | "unknown"> {
  try {
    const response = await hcCommand(["ls", "--all", "--json", "--label", `specflow.task=${taskId}`], project, 10_000);
    if (!Array.isArray(response?.terminals)) return "unknown";
    const found = response.terminals.find((item: any) => typeof item?.address === "string");
    return found ? { address: found.address, name: String(found.name ?? found.address) } : "absent";
  } catch {
    return "unknown";
  }
}

// Whether a failed launch certainly started nothing: hc itself refused (exit code) or is not installed. A timeout or
// an unreadable answer is ambiguous, because the worker may be running.
export function launchCertainlyFailed(error: unknown): boolean {
  const { code, killed } = error as { code?: unknown; killed?: boolean };
  return !killed && (code === "ENOENT" || (typeof code === "number" && code !== 0));
}

export function hcCommandLine(task: Task, hc: HcConfig): string[] {
  const role = task.role as Role;
  return [...(hc.command?.[role] ?? ["claude"]), ...((task.target_spec ? hc.spec_args?.[task.target_spec]?.[role] : undefined) ?? hc.args?.[role] ?? [])];
}

// Starts the task's agent in a background hc terminal, with the task prompt as its launch argument.
export async function launchHcWorker(task: Task, hc: HcConfig, inheritedReport?: string): Promise<HcRuntime> {
  const role = task.role as Role;
  const command = hcCommandLine(task, hc);
  // Workers report to a fixed name when configured, so a restarted orchestrator keeps receiving them.
  const reportTo = hc.report_to ?? process.env.HC_TERMINAL_ID ?? inheritedReport;
  const prompt = [
    taskPrompt(task),
    hc.prompt_append?.all,
    hc.prompt_append?.[role],
    reportTo ? `完成（已写好 result.yaml）或卡住时，运行 hc send ${reportTo} "<一句话结果或阻塞原因>" 通知编排者。` : undefined,
  ].filter((part): part is string => Boolean(part?.trim())).join("\n\n");
  // hc terminals start from the core's environment, not the caller's; forward selected variables through env(1).
  const forwarded = (hc.inherit_env ?? []).flatMap((name) => process.env[name] !== undefined ? [`${name}=${process.env[name]}`] : []);
  const name = hcWorkerName(role, task.target_spec, task.task_id);
  const labels: Record<string, string> = { ...(hc.labels ?? {}), "specflow.change": task.change_id, "specflow.task": task.task_id, "specflow.role": role, ...(task.target_spec ? { "specflow.spec": task.target_spec } : {}) };
  const response = await hcCommand([
    "run", "--bg", "--json", "--name", name, "--cwd", task.workspace ?? process.cwd(),
    ...(hc.outlive_parent === false ? [] : ["--outlive-parent"]),
    ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
    "--", ...(forwarded.length ? ["env", ...forwarded] : []), ...command, prompt,
  ], process.cwd());
  const address = response?.address;
  if (typeof address !== "string" || !address) fail("hc did not return a terminal address.");
  return { provider: "hc", address, name, state: "working", ...(reportTo ? { report_to: reportTo } : {}), command };
}
