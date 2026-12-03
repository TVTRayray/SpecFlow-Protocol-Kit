import { join } from "node:path";
import { type Change, type Role, type SubagentRole } from "./state.js";
import { flowDir } from "./store.js";
import { exists, fail, readYaml } from "./util.js";

export interface RouteOverride {
  role?: Role;
  label?: string;
  route: string;
}

export interface Config {
  artifacts?: { required_before_implementation?: string[]; required_before_archive?: string[] };
  execution?: { lease_minutes?: number; runtime_mode?: "managed" | "operator"; sequential_specs?: boolean; pipeline?: boolean; worktree_dir?: string; max_active_changes?: number; max_executing_changes?: number; max_parallel_workers?: number; auto_start_next_ready_spec?: boolean; implementer_paths?: string[]; derived_paths?: DerivedPath[]; scope_exempt?: string[] };
  quality?: { test_commands?: string[]; auto_repair?: { enabled?: boolean; max_attempts?: number; only_for?: string[]; escalate_for?: string[] } };
  agents?: Record<string, { adapter?: string }>;
  routing?: { planner?: string; implementer?: string; reviewer?: string; overrides?: RouteOverride[] };
  subagents?: { default?: "forbidden" | "orchestrator_only"; allowed_callers?: string[]; allowed_roles?: SubagentRole[]; max_depth?: number; max_concurrency?: number; max_runtime_minutes?: number; writable_paths?: string[]; require_bounded_task?: boolean; can_spawn_subagents?: boolean; adapter?: string };
  hc?: HcConfig;
  recovery?: RecoveryConfig;
}

// What `specflow reconcile` may do after sleep, network loss or a reboot. Off unless enabled.
export interface RecoveryConfig {
  enabled?: boolean;
  auto_import?: Role[];
  max_redispatch?: number;
  stable_seconds?: number;
  online_command?: string[];
  notify_command?: string[];
}

// A generated file (e.g. Cargo.lock) that a task may change only together with one of its in-scope sources.
export interface DerivedPath {
  path: string;
  when_changed: string[];
}

export const ADAPTERS = ["manual", "hc"];

export interface HcConfig {
  command?: Partial<Record<Role, string[]>>;
  args?: Partial<Record<Role, string[]>>;
  spec_args?: Record<string, Partial<Record<Role, string[]>>>;
  inherit_env?: string[];
  labels?: Record<string, string>;
  prompt_append?: Partial<Record<Role | "all", string>>;
  report_to?: string;
  outlive_parent?: boolean;
}

export function validateConfig(config: Config): void {
  const execution = config.execution;
  if (execution?.max_active_changes !== undefined && execution.max_active_changes < 1) fail("max_active_changes must be at least 1.");
  if (execution?.max_parallel_workers !== undefined && execution.max_parallel_workers < 1) fail("max_parallel_workers must be at least 1.");
  if (execution?.max_executing_changes !== undefined && execution.max_executing_changes < 1) fail("max_executing_changes must be at least 1.");
  if (execution?.pipeline && execution.sequential_specs === false) fail("execution.pipeline has one writer and requires sequential_specs: true.");
  if (execution?.pipeline && (execution.max_parallel_workers ?? 2) < 2) fail("execution.pipeline runs a writer and a reviewer and requires max_parallel_workers of at least 2.");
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
  const recovery = config.recovery;
  for (const key of ["online_command", "notify_command"] as const) if (recovery?.[key] !== undefined && (!globList(recovery[key]) || !recovery[key]!.length)) fail(`recovery.${key} must be a nonempty list of strings.`);
  if (recovery?.auto_import !== undefined && (!Array.isArray(recovery.auto_import) || recovery.auto_import.some((role) => !["planner", "implementer", "reviewer"].includes(role)))) fail("recovery.auto_import must list planner, implementer or reviewer.");
  for (const key of ["max_redispatch", "stable_seconds"] as const) if (recovery?.[key] !== undefined && !(Number.isInteger(recovery[key]) && recovery[key]! >= 0)) fail(`recovery.${key} must be a non-negative integer.`);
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

export async function readConfig(project = process.cwd()): Promise<Config> {
  const path = join(flowDir(project), "config.yaml");
  if (!(await exists(path))) fail(`SpecFlow is not initialized in ${project}. Run: specflow init`);
  const config = await readYaml<Config>(path);
  validateConfig(config);
  return config;
}

export function implementerPaths(config: Config): string[] {
  return config.execution?.implementer_paths ?? ["src/**", "tests/**"];
}

export function resolveRoute(config: Config, change: Change, role: Role): string {
  const override = config.routing?.overrides?.find((rule) => (!rule.role || rule.role === role) && (!rule.label || change.labels?.includes(rule.label)));
  return override?.route ?? config.routing?.[role] ?? "manual";
}
