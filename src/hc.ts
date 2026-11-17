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

export async function hcCommand(args: string[], project: string): Promise<any> {
  const { stdout } = await execFile("hc", args, { cwd: project, env: process.env, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(stdout);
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

// A worker is alive while hc still has its terminal and the process has not ended.
export async function hcWorkerAlive(runtime: Task["runtime"], project: string): Promise<boolean> {
  if (runtime?.provider !== "hc") return false;
  try {
    const response = await hcCommand(["get", runtime.address, "--json"], project);
    return !(response?.ended === true || response?.state === "finished");
  } catch {
    return false;
  }
}

// Starts the task's agent in a background hc terminal, with the task prompt as its launch argument.
export async function launchHcWorker(task: Task, hc: HcConfig): Promise<HcRuntime> {
  const role = task.role as Role;
  const command = hc.command?.[role] ?? ["claude"];
  const nativeArgs = (task.target_spec ? hc.spec_args?.[task.target_spec]?.[role] : undefined) ?? hc.args?.[role] ?? [];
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
  const name = hcWorkerName(role, task.target_spec, task.task_id);
  const labels: Record<string, string> = { ...(hc.labels ?? {}), "specflow.change": task.change_id, "specflow.task": task.task_id, "specflow.role": role, ...(task.target_spec ? { "specflow.spec": task.target_spec } : {}) };
  const response = await hcCommand([
    "run", "--bg", "--json", "--name", name, "--cwd", process.cwd(),
    ...(hc.outlive_parent === false ? [] : ["--outlive-parent"]),
    ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
    "--", ...(forwarded.length ? ["env", ...forwarded] : []), ...command, ...nativeArgs, prompt,
  ], process.cwd());
  const address = response?.address;
  if (typeof address !== "string" || !address) fail("hc did not return a terminal address.");
  return { provider: "hc", address, name, state: "working", ...(reportTo ? { report_to: reportTo } : {}), command: [...command, ...nativeArgs] };
}
