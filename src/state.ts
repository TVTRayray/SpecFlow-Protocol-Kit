// The SpecFlow state model: a change stores only its phase (plus an optional change-level hold); progress lives
// in the specs. Every state change goes through moveSpec / setPhase, which enforce the transition tables below.
// docs: 01-methodology/state-machine.md mirrors these tables, and a test keeps them equal.

import { type Stamp } from "./clock.js";

export type Role = "planner" | "implementer" | "reviewer";
export type SubagentRole = "codebase_researcher" | "test_auditor" | "independent_reviewer";

export type Phase = "planning" | "awaiting_plan_approval" | "executing" | "awaiting_archive_approval" | "archived" | "cancelled";
export type SpecState = "todo" | "ready" | "implementing" | "reviewing" | "repairing" | "qa_passed" | "decision_required" | "blocked";
export type Release = "qa_passed" | "implemented";
export type HoldKind = "decision_required" | "blocked";

export interface SpecItem {
  id: string;
  title: string;
  state: SpecState;
  depends_on: string[];
  paths?: string[];
  // The System Spec domain this spec's Delta Spec merges into at archive; defaults to the spec id.
  domain?: string;
  // When specs depending on this one may be implemented: after its QA (default), or already once its implementation
  // is accepted. Their own review always waits for this spec's QA.
  release?: Release;
  // Pipeline: the accepted implementer task whose files `specflow commit` has not committed yet.
  uncommitted?: string;
  // Upstream specs repaired after this one was implemented; its reviewer checks that it still holds.
  rechecks?: string[];
  qa_attempts: number;
  qa_report?: string | null;
  // Where a held spec continues when a human resolves it with "previous".
  resume_state?: SpecState;
  updated_at?: string;
}

export interface Lease {
  id: string;
  task_id: string;
  role: Role | "subagent";
  subagent_role?: SubagentRole;
  spec_id?: string;
  expires_at: string;
  // When the lease was granted or renewed, so time asleep is not counted against it.
  granted?: Stamp;
  // The worker launch has not been confirmed yet; reconcile finds out whether it happened.
  launching?: boolean;
  // Reconcile's reminder to a worker that stopped without a result.
  nudge?: Stamp;
  // How often the lease ran out while its worker still ran. A worker past its lease may be stalled: say so.
  renewals?: number;
  // The spec state to restore when this lease ends without a result.
  previous_spec_state?: SpecState;
}

export interface Hold {
  kind: HoldKind;
  reason?: string;
}

export interface Change {
  change_id: string;
  phase: Phase;
  // A pause that belongs to the change rather than one spec (a planner that needs a decision).
  hold?: Hold;
  created_at: string;
  updated_at: string;
  specs: SpecItem[];
  leases: Lease[];
  history: Array<{ at: string; event: string; detail?: string }>;
  labels?: string[];
  // Source requirement documents (project-root-relative), handed to planners read-only.
  prds?: string[];
}

export const PHASE_TRANSITIONS: Record<Phase, Phase[]> = {
  planning: ["awaiting_plan_approval", "cancelled"],
  awaiting_plan_approval: ["executing", "planning"],
  executing: ["awaiting_archive_approval", "planning", "cancelled"],
  awaiting_archive_approval: ["executing", "archived"],
  archived: [],
  cancelled: [],
};

export const SPEC_TRANSITIONS: Record<SpecState, SpecState[]> = {
  todo: ["ready"],
  ready: ["implementing", "todo"],
  implementing: ["reviewing", "ready", "repairing", "decision_required", "blocked", "todo"],
  reviewing: ["qa_passed", "repairing", "decision_required", "blocked", "todo"],
  repairing: ["implementing", "todo"],
  qa_passed: ["repairing"],
  decision_required: ["ready", "repairing", "reviewing", "todo"],
  blocked: ["ready", "repairing", "reviewing", "todo"],
};

export const HOLD_STATES: SpecState[] = ["decision_required", "blocked"];
// Specs that occupy the single slot of sequential execution.
const IN_FLIGHT: SpecState[] = ["ready", "implementing", "reviewing", "repairing", "decision_required", "blocked"];

export function now(): string {
  return new Date().toISOString();
}

export function record(change: Change, event: string, detail?: string): void {
  change.history.push({ at: now(), event, ...(detail ? { detail } : {}) });
}

export function getSpec(change: Change, specId: string): SpecItem {
  const spec = change.specs.find((item) => item.id === specId);
  if (!spec) throw new Error(`Unknown spec ${specId} in change ${change.change_id}`);
  return spec;
}

export function specDomain(spec: SpecItem): string {
  return spec.domain ?? spec.id;
}

export function setPhase(change: Change, to: Phase): void {
  if (change.phase === to) return;
  if (!PHASE_TRANSITIONS[change.phase].includes(to)) throw new Error(`Illegal phase transition ${change.phase} -> ${to} for ${change.change_id}.`);
  change.phase = to;
}

export function moveSpec(spec: SpecItem, to: SpecState): void {
  if (spec.state === to) return;
  if (!SPEC_TRANSITIONS[spec.state].includes(to)) throw new Error(`Illegal spec transition ${spec.state} -> ${to} for ${spec.id}.`);
  if (HOLD_STATES.includes(spec.state)) delete spec.resume_state;
  spec.state = to;
  spec.updated_at = now();
}

export function holdSpec(change: Change, spec: SpecItem, kind: HoldKind, resume: SpecState, reason?: string): void {
  moveSpec(spec, kind);
  spec.resume_state = resume;
  record(change, kind === "blocked" ? "task_blocked" : "decision_required", `${spec.id}: ${reason ?? kind}`);
}

export function heldSpecs(change: Change): SpecItem[] {
  return change.specs.filter((spec) => HOLD_STATES.includes(spec.state));
}

export function dependenciesPassed(change: Change, spec: SpecItem): boolean {
  return spec.depends_on.every((dependency) => getSpec(change, dependency).state === "qa_passed");
}

// Pipeline: a dependency that still awaits review may be built on when the plan releases it at implementation and it
// is itself built only on passed specs, so unreviewed work is never stacked more than one layer deep.
function dependenciesAvailable(change: Change, spec: SpecItem): boolean {
  return spec.depends_on.every((id) => {
    const dependency = getSpec(change, id);
    return dependency.state === "qa_passed" || (dependency.state === "reviewing" && dependency.release === "implemented" && dependenciesPassed(change, dependency));
  });
}

// Pipeline: one spec is written while another is reviewed. A spec paused out of its implementation keeps the writer
// slot, because its unfinished files are still in the working copy.
function occupiesWriter(spec: SpecItem): boolean {
  return ["ready", "implementing", "repairing"].includes(spec.state) || (HOLD_STATES.includes(spec.state) && spec.resume_state !== "reviewing");
}

function promotePipeline(change: Change): void {
  for (const spec of change.specs) {
    if (spec.state !== "ready" || dependenciesAvailable(change, spec)) continue;
    moveSpec(spec, "todo");
    record(change, "spec_withdrawn", `${spec.id}: a dependency is being repaired or decided`);
  }
  const inFlight = change.specs.filter((spec) => IN_FLIGHT.includes(spec.state));
  if (inFlight.length >= 2 || inFlight.some(occupiesWriter)) return;
  const spec = change.specs.find((item) => item.state === "todo" && dependenciesAvailable(change, item));
  if (!spec) return;
  moveSpec(spec, "ready");
  record(change, "spec_ready", `${spec.id}${dependenciesPassed(change, spec) ? "" : ": before its dependencies passed QA"}`);
}

// Makes todo specs whose dependencies passed ready: all of them, or (sequential) one when nothing else is in flight.
export function promoteReadySpecs(change: Change, sequential: boolean, pipeline = false): void {
  if (pipeline) return promotePipeline(change);
  let eligible = change.specs.filter((spec) => spec.state === "todo" && dependenciesPassed(change, spec));
  if (sequential) eligible = change.specs.some((spec) => IN_FLIGHT.includes(spec.state)) ? [] : eligible.slice(0, 1);
  for (const spec of eligible) {
    moveSpec(spec, "ready");
    record(change, "spec_ready", spec.id);
  }
}

export function completeIfAllPassed(change: Change): void {
  if (change.phase === "executing" && change.specs.length && change.specs.every((spec) => spec.state === "qa_passed")) {
    setPhase(change, "awaiting_archive_approval");
    record(change, "archive_ready");
  }
}

// One line for people and indexes: the phase plus anything waiting on a human.
export function describeChange(change: Change): string {
  const holds = [...(change.hold ? [change.hold.kind] : []), ...heldSpecs(change).map((spec) => `${spec.id}:${spec.state}`)];
  return `${change.phase}${holds.length ? ` [${holds.join(", ")}]` : ""}`;
}

type LegacyChange = Omit<Change, "phase"> & { phase?: Phase; state?: string; resume_state?: string; commit?: string; leases: Array<Lease & { previous_change_state?: string }> };

function legacyPhase(state: string | undefined, change: LegacyChange): Phase {
  switch (state) {
    case "draft":
    case "planning":
      return "planning";
    case "awaiting_plan_approval":
    case "awaiting_archive_approval":
    case "archived":
    case "cancelled":
      return state;
    case "ready":
    case "implementing":
    case "reviewing":
    case "repairing":
      return "executing";
    default:
      return change.specs.some((spec) => spec.state !== "todo") ? "executing" : "planning";
  }
}

// Reads a state.yaml written before phases existed. The old change-level state becomes a phase; an old
// blocked/decision_required state becomes a change-level hold, so it still needs a human resolution.
export function migrateChange(raw: LegacyChange): Change {
  // The pinned commit is now read from git (worktree.ts changeCommit): a hash stored here could never be committed with it.
  delete raw.commit;
  if (raw.phase) return raw as Change;
  const { state, resume_state: resume, ...rest } = raw;
  const change = rest as Change;
  if (state === "blocked" || state === "decision_required") {
    change.phase = legacyPhase(resume, raw);
    const cause = [...raw.history].reverse().find((event) => ["decision_required", "task_blocked", "blocked"].includes(event.event));
    change.hold = { kind: state, ...(cause?.detail ? { reason: cause.detail } : {}) };
  } else change.phase = legacyPhase(state, raw);
  for (const lease of change.leases as Array<Lease & { previous_change_state?: string }>) delete lease.previous_change_state;
  return change;
}
