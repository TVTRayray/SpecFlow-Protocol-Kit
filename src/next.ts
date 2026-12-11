import { type Change, type Lease, dependenciesPassed } from "./state.js";
import { type Config } from "./config.js";
import { type WorkerState } from "./hc.js";
import { leaseExpiry, leaseOverrun, overrunNotice, settleWith } from "./leases.js";

export interface NextAction {
  kind: "dispatch" | "wait" | "operator" | "human" | "anomaly";
  detail: string;
  command?: string;
  spec_id?: string;
  task_id?: string;
}

export function relativeTime(iso: string): string {
  const minutes = Math.round((Date.parse(iso) - Date.now()) / 60_000);
  const size = Math.abs(minutes);
  const text = size >= 60 ? `${Math.floor(size / 60)}h${String(size % 60).padStart(2, "0")}m` : `${size}m`;
  return minutes >= 0 ? `in ${text}` : `${text} ago`;
}

// Read-only: derives the operator's next steps from a copy of the change, settling leases exactly as the next
// dispatch would; `workers` is what hc reports about the worker behind each lease.
export function nextActions(source: Change, config: Config, workers = new Map<string, WorkerState>()): { change: Change; expired: Lease[]; actions: NextAction[] } {
  const change = structuredClone(source);
  const before = change.leases;
  settleWith(change, workers, config);
  const expired = before.filter((lease) => !change.leases.includes(lease));
  const c = change.change_id;
  const actions: NextAction[] = [];
  const label = (lease: Lease) => `${lease.role === "subagent" ? `subagent:${lease.subagent_role ?? "?"}` : lease.role}${lease.spec_id ? `:${lease.spec_id}` : ""}`;
  for (const lease of expired) {
    actions.push({ kind: "operator", spec_id: lease.spec_id, task_id: lease.task_id, detail: `Lease for ${label(lease)} task ${lease.task_id} expired ${relativeTime(new Date(leaseExpiry(lease)).toISOString())}. If its worker finished, import the result now; the next dispatch reclaims the lease and rejects that result afterwards.` });
  }
  // Archiving moves the folder last, so an archived change still in changes/ was interrupted on the way.
  if (change.phase === "archived") actions.push({ kind: "human", detail: "Archive was interrupted after merging; run it again to finish.", command: `specflow archive ${c}` });
  if (["archived", "cancelled"].includes(change.phase)) return { change, expired, actions };
  for (const lease of change.leases) {
    const state = workers.get(lease.id);
    const result = `specflow import-result ${c} ${lease.task_id} .specflow/changes/${c}/handoffs/${lease.task_id}.result.yaml`;
    if (lease.launching) { actions.push({ kind: "operator", spec_id: lease.spec_id, task_id: lease.task_id, detail: `The launch of ${label(lease)} task ${lease.task_id} was never confirmed (interrupted or hc timed out). Find out whether its worker runs before dispatching again.`, command: "specflow reconcile" }); continue; }
    if (state === "blocked") { actions.push({ kind: "human", spec_id: lease.spec_id, task_id: lease.task_id, detail: `The worker of ${label(lease)} task ${lease.task_id} is blocked on a permission or question; a human inspects it.` }); continue; }
    if (state === "lost") { actions.push({ kind: "operator", spec_id: lease.spec_id, task_id: lease.task_id, detail: `The worker of ${label(lease)} task ${lease.task_id} is gone. If it wrote a result, import it (${result}); otherwise continue its work with a new worker.`, command: `specflow continue ${c} ${lease.task_id}` }); continue; }
    if (state === "stopped" || state === "error") { actions.push({ kind: "operator", spec_id: lease.spec_id, task_id: lease.task_id, detail: `The worker of ${label(lease)} task ${lease.task_id} is no longer working (${state}). Import its result if it wrote one; otherwise look at it and remind it, or end it and use specflow continue.`, command: result }); continue; }
    if (state === "unknown") { actions.push({ kind: "wait", spec_id: lease.spec_id, task_id: lease.task_id, detail: `hc cannot be asked about ${label(lease)} task ${lease.task_id}; keep its lease and do not dispatch a replacement.`, command: result }); continue; }
    if (lease.role !== "subagent" && leaseOverrun(lease)) { actions.push({ kind: "operator", spec_id: lease.spec_id, task_id: lease.task_id, detail: `The worker of ${label(lease)} task ${lease.task_id} ${overrunNotice(lease, config.execution?.lease_minutes ?? 45)}.`, command: result }); continue; }
    actions.push({ kind: "wait", spec_id: lease.spec_id, task_id: lease.task_id, detail: `Wait for ${label(lease)} task ${lease.task_id} (lease expires ${relativeTime(new Date(leaseExpiry(lease)).toISOString())}); import its result when the worker reports.`, command: result });
  }
  if (change.hold) {
    actions.push({ kind: "human", detail: `Change is ${change.hold.kind}${change.hold.reason ? `: ${change.hold.reason}` : ""}. A human decides, then the operator records it.`, command: `specflow resolve ${c} <previous|planning|cancelled> --reason "<decision>"` });
    return { change, expired, actions };
  }
  switch (change.phase) {
    case "planning":
      if (change.leases.some((lease) => lease.role === "planner")) break;
      if (!change.specs.length) actions.push({ kind: "dispatch", detail: "No specs yet: dispatch the planner to write proposal, Delta Specs and tasks.", command: `specflow dispatch ${c} planner` });
      else actions.push({ kind: "operator", detail: "Check the planning artifacts, then submit the plan for human approval.", command: `specflow submit-plan ${c}` });
      break;
    case "awaiting_plan_approval":
      // Older runtimes let a planner submit a plan without registering specs; it can only go back to planning.
      if (!change.specs.length) actions.push({ kind: "human", detail: "Plan was submitted without specs and cannot be approved. A human returns it to planning; then register the planner's specs with add-spec (existing spec files are kept) and submit-plan.", command: `specflow resolve ${c} planning --reason "<plan has no registered specs>"` });
      else actions.push({ kind: "human", detail: "Plan is waiting for human approval (or a human sends it back with resolve planning).", command: `specflow approve ${c}` });
      break;
    case "awaiting_archive_approval":
      actions.push({ kind: "operator", detail: "All specs passed QA: run the full checks, record real results in test_report.md, then validate.", command: `specflow validate ${c}` });
      actions.push({ kind: "human", detail: "After human acceptance, archive merges the Delta Specs into System Specs.", command: `specflow archive ${c}` });
      break;
    case "executing": {
      const max = config.execution?.max_parallel_workers;
      let free = max === undefined ? Number.POSITIVE_INFINITY : max - change.leases.length;
      let deferred = 0;
      const pipeline = config.execution?.pipeline === true;
      const busy = new Set(change.leases.map((lease) => lease.role));
      const uncommitted = change.specs.filter((spec) => spec.uncommitted);
      for (const spec of uncommitted) actions.push({ kind: "operator", spec_id: spec.id, task_id: spec.uncommitted, detail: `Run the checks on the accepted implementation of ${spec.id} and commit exactly its files before anything else is dispatched.`, command: `specflow commit ${c} --task ${spec.uncommitted} -m "<message>"` });
      // A repair goes before new work: the specs that wait for it cannot be reviewed.
      const order = pipeline ? [...change.specs.filter((spec) => spec.state === "repairing"), ...change.specs.filter((spec) => spec.state !== "repairing")] : change.specs;
      for (const spec of order) {
        if (change.leases.some((lease) => lease.spec_id === spec.id)) continue;
        let action: NextAction | undefined;
        if (spec.state === "ready") action = { kind: "dispatch", spec_id: spec.id, detail: `Dispatch the implementer for ${spec.id}.`, command: `specflow dispatch ${c} implementer --spec ${spec.id}` };
        else if (spec.state === "repairing") action = { kind: "dispatch", spec_id: spec.id, detail: `Dispatch a repair round for ${spec.id} (attempt ${spec.qa_attempts}); fix only the findings in ${spec.qa_report ?? "the latest QA report"}.`, command: `specflow dispatch ${c} implementer --spec ${spec.id}` };
        else if (spec.state === "reviewing" && !dependenciesPassed(change, spec)) action = { kind: "wait", spec_id: spec.id, detail: `Review of ${spec.id} waits for QA of ${spec.depends_on.filter((id) => change.specs.find((item) => item.id === id)?.state !== "qa_passed").join(", ")}.` };
        else if (spec.state === "reviewing") action = { kind: "dispatch", spec_id: spec.id, detail: `Dispatch the reviewer for ${spec.id}.`, command: `specflow dispatch ${c} reviewer --spec ${spec.id}` };
        else if (spec.state === "implementing") action = { kind: "anomaly", spec_id: spec.id, detail: `Spec ${spec.id} is implementing without a lease; inspect state.yaml history before dispatching.` };
        else if (spec.state === "decision_required" || spec.state === "blocked") {
          const cause = [...change.history].reverse().find((event) => ["decision_required", "task_blocked"].includes(event.event) && event.detail?.startsWith(`${spec.id}:`));
          action = { kind: "human", spec_id: spec.id, detail: `Spec ${spec.id} is ${spec.state}${cause?.detail ? ` (${cause.detail.slice(spec.id.length + 1).trim()})` : ""}; previous resumes ${spec.resume_state ?? "?"}. A human decides, then the operator records it.`, command: `specflow resolve ${c} --spec ${spec.id} <previous|ready|repairing|reviewing|planning|cancelled> --reason "<decision>"` };
        }
        if (!action) continue;
        if (action.kind === "dispatch") {
          if (uncommitted.length) continue;
          const role = spec.state === "reviewing" ? "reviewer" : "implementer";
          if (free <= 0 || (pipeline && busy.has(role))) { deferred += 1; continue; }
          busy.add(role);
          free -= 1;
        }
        actions.push(action);
      }
      if (deferred) actions.push({ kind: "wait", detail: `${deferred} more dispatch(es) become possible when a worker finishes (max_parallel_workers: ${max ?? "unlimited"}${pipeline ? ", pipeline: one writer and one reviewer" : ""}).` });
      if (!actions.length) {
        const waiting = change.specs.filter((spec) => spec.state === "todo").map((spec) => `${spec.id} (needs ${spec.depends_on.join(", ") || "nothing"})`);
        actions.push({ kind: "anomaly", detail: change.specs.length && change.specs.every((spec) => spec.state === "qa_passed")
          ? "All specs passed QA but the change is still executing; inspect state.yaml."
          : `No runnable spec.${waiting.length ? ` Waiting on dependencies: ${waiting.join("; ")}.` : ""}` });
      }
    }
  }
  return { change, expired, actions };
}

export function formatActions(actions: NextAction[]): string[] {
  if (!actions.length) return ["  (nothing to do)"];
  return actions.flatMap((action) => [`  [${action.kind}] ${action.detail}`, ...(action.command ? [`      $ ${action.command}`] : [])]);
}
