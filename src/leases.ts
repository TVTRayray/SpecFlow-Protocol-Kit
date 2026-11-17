import { join } from "node:path";
import { type Change, moveSpec, record } from "./state.js";
import { type Config } from "./config.js";
import { hcWorkerAlive } from "./hc.js";
import { changeDir } from "./store.js";
import { type Task } from "./task.js";
import { exists, fail, readYaml } from "./util.js";

// Lease ids past their time whose hc worker is still running. Such a lease is renewed, not expired: the clock
// only decides for workers nobody can observe (manual handoffs, ended or vanished terminals).
export async function liveOverdueLeases(change: Change, project = process.cwd()): Promise<Set<string>> {
  const alive = new Set<string>();
  for (const lease of change.leases) {
    if (Date.parse(lease.expires_at) > Date.now()) continue;
    const handoff = join(changeDir(change.change_id, project), "handoffs", `${lease.task_id}.yaml`);
    if (!(await exists(handoff))) continue;
    if (await hcWorkerAlive((await readYaml<Task>(handoff)).runtime, project)) alive.add(lease.id);
  }
  return alive;
}

export function renewLeases(change: Change, alive: Set<string>, config: Config, audit = true): void {
  const expires = new Date(Date.now() + (config.execution?.lease_minutes ?? 45) * 60_000).toISOString();
  for (const lease of change.leases) {
    if (!alive.has(lease.id)) continue;
    lease.expires_at = expires;
    if (audit) record(change, "lease_renewed", `${lease.id}:${lease.task_id}: worker still running`);
  }
}

// Renews leases whose worker is alive, then expires the rest that are overdue.
export async function settleLeases(change: Change, config: Config, preserveLeaseId?: string): Promise<void> {
  renewLeases(change, await liveOverdueLeases(change), config);
  expireLeases(change, preserveLeaseId);
}

export function expireLeases(change: Change, preserveLeaseId?: string): void {
  const timestamp = Date.now();
  const expired = change.leases.filter((lease) => lease.id !== preserveLeaseId && Date.parse(lease.expires_at) <= timestamp);
  if (!expired.length) return;
  change.leases = change.leases.filter((lease) => lease.id === preserveLeaseId || Date.parse(lease.expires_at) > timestamp);
  for (const lease of expired) {
    if (lease.spec_id && lease.previous_spec_state) {
      const spec = change.specs.find((item) => item.id === lease.spec_id);
      if (spec?.state === "implementing") moveSpec(spec, lease.previous_spec_state);
    }
    record(change, "lease_expired", `${lease.id}:${lease.task_id}`);
  }
}

export function ensureNoActiveLease(change: Change, specId?: string): void {
  const active = change.leases.find((lease) => !specId || lease.spec_id === specId);
  if (active) fail(`Active lease ${active.id} exists for ${active.spec_id ?? "this change"}.`);
}
