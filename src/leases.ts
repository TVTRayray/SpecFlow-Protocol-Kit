import { join } from "node:path";
import { type Change, type Lease, moveSpec, record } from "./state.js";
import { type Config } from "./config.js";
import { type Stamp, sleptSince, stamp } from "./clock.js";
import { type WorkerState, workerState } from "./hc.js";
import { changeDir } from "./store.js";
import { type Task } from "./task.js";
import { exists, fail, readYaml } from "./util.js";

// A lease is a budget of awake time: the machine sleeping or being off extends it, see leaseExpiry.
export function leaseTerm(minutes: number): { expires_at: string; granted: Stamp } {
  return { expires_at: new Date(Date.now() + minutes * 60_000).toISOString(), granted: stamp() };
}

export function leaseExpiry(lease: Lease): number {
  return Date.parse(lease.expires_at) + sleptSince(lease.granted);
}

export function leaseOverdue(lease: Lease): boolean {
  return leaseExpiry(lease) <= Date.now();
}

// A worker still running after its lease ran out: done but silent, waiting on something, or slow. A person looks.
export function leaseOverrun(lease: Lease): boolean {
  return (lease.renewals ?? 0) > 0 || leaseOverdue(lease);
}

export function overrunNotice(lease: Lease, minutes: number): string {
  const times = Math.max(lease.renewals ?? 0, 1);
  return `has run past its lease (${times} × lease_minutes ${minutes}); it may be stalled. Look at its terminal (hc read <address> --lines 60): if it finished without a result, remind it to write one; if it is stuck, end it (hc kill) and run specflow continue; if it is still progressing, keep waiting`;
}

// The worker state behind each lease; the clock alone decides only for workers nobody can observe.
export async function observeWorkers(change: Change, project = process.cwd(), overdueOnly = false): Promise<Map<string, WorkerState>> {
  const states = new Map<string, WorkerState>();
  for (const lease of change.leases) {
    if (overdueOnly && !leaseOverdue(lease)) continue;
    const handoff = join(changeDir(change.change_id, project), "handoffs", `${lease.task_id}.yaml`);
    const runtime = (await exists(handoff)) ? (await readYaml<Task>(handoff)).runtime : undefined;
    // A launch that was never confirmed may have started a worker, so its lease cannot simply run out.
    states.set(lease.id, lease.launching ? "unknown" : await workerState(runtime, project));
  }
  return states;
}

// Settles every overdue lease: a worker that still runs renews it, one hc cannot be asked about keeps it unchanged,
// and a lost or unobservable worker ends it.
export function settleWith(change: Change, workers: Map<string, WorkerState>, config: Config, preserveLeaseId?: string): void {
  for (const lease of [...change.leases]) {
    if (!leaseOverdue(lease)) continue;
    const state = workers.get(lease.id) ?? "none";
    if (state === "unknown") continue;
    if (state !== "lost" && state !== "none") {
      Object.assign(lease, leaseTerm(config.execution?.lease_minutes ?? 45), { renewals: (lease.renewals ?? 0) + 1 });
      record(change, "lease_renewed", `${lease.id}:${lease.task_id}: worker still running (${lease.renewals} time(s) past its lease)`);
    } else if (lease.id !== preserveLeaseId) {
      releaseLease(change, lease);
      record(change, "lease_expired", `${lease.id}:${lease.task_id}`);
    }
  }
}

export async function settleLeases(change: Change, config: Config, preserveLeaseId?: string): Promise<void> {
  settleWith(change, await observeWorkers(change, process.cwd(), true), config, preserveLeaseId);
}

// Ends a lease without a result: the spec returns to the state it was dispatched from.
export function releaseLease(change: Change, lease: Lease): void {
  change.leases = change.leases.filter((item) => item.id !== lease.id);
  const spec = lease.spec_id && lease.previous_spec_state ? change.specs.find((item) => item.id === lease.spec_id) : undefined;
  if (spec?.state === "implementing") moveSpec(spec, lease.previous_spec_state!);
}

export function ensureNoActiveLease(change: Change, specId?: string): void {
  const active = change.leases.find((lease) => !specId || lease.spec_id === specId);
  if (active) fail(`Active lease ${active.id} exists for ${active.spec_id ?? "this change"}.`);
}
