import { cp, readFile, readdir, rm } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { type Change, type Role, type SpecItem, type SubagentRole, completeIfAllPassed, dependenciesPassed, describeChange, getSpec, holdSpec, moveSpec, promoteReadySpecs, record, setPhase, specDomain } from "../state.js";
import { assertDesignQa, assertDesignReady, completedArtifact, reportVerdicts } from "../artifacts.js";
import { ADAPTERS, type Config, implementerPaths, readConfig, resolveRoute } from "../config.js";
import { describeRuntime, findHcWorker, hcCommand, hcCommandLine, hcStatus, launchCertainlyFailed, launchHcWorker, workerState } from "../hc.js";
import { ensureNoActiveLease, leaseOverdue, leaseTerm, releaseLease, settleLeases } from "../leases.js";
import { assertTaskScope, git, nulList, scopeBaseline, worktreeBlobs } from "../scope.js";
import { registerSpecs } from "./plan.js";
import { changeDir, flowDir, readAllChanges, readChange, saveChange, withChangeLock } from "../store.js";
import { changeCommit, headCommit, prepareReviewWorktree } from "../worktree.js";
import { type Result, type Task, taskPrompt, validateResult } from "../task.js";
import { exists, fail, id, readYaml, templatesDir, writeYaml } from "../util.js";

// Read-only references outside the change: the PRDs, all System Specs and the Delta Specs of changes still being
// executed for change-wide work (planning, spec-less subagents), and the System Spec of its own domain for work on one
// spec (so MODIFIED and REMOVED requirements can be checked against what exists).
async function taskContext(change: Change, spec?: SpecItem): Promise<string[]> {
  const dir = join(flowDir(), "system-specs");
  if (!spec) {
    const ahead = (await readAllChanges()).filter((item) => item.change_id !== change.change_id && ["executing", "awaiting_archive_approval"].includes(item.phase));
    return [...(change.prds ?? []), ...((await exists(dir)) && (await readdir(dir)).some((entry) => entry.endsWith(".md")) ? [".specflow/system-specs/"] : []), ...ahead.map((item) => `.specflow/changes/${item.change_id}/specs/`)];
  }
  const current = `.specflow/system-specs/${specDomain(spec)}.md`;
  return (await exists(join(process.cwd(), current))) ? [current] : [];
}

export async function commandDispatch(changeId: string, role: Role, specId?: string, allowFallback = false, continues?: Task): Promise<void> {
  if (!(["planner", "implementer", "reviewer"] as const).includes(role)) fail("role must be planner, implementer, or reviewer.");
  const config = await readConfig();
  let change = await readChange(changeId);
  let before = structuredClone(change);
  const replaced = continues && change.leases.find((lease) => lease.id === continues.lease_id);
  if (replaced) {
    releaseLease(change, replaced);
    record(change, "worker_replaced", `${replaced.id}:${replaced.task_id}`);
  }
  await settleLeases(change, config);
  if (!replaced) before = structuredClone(change);
  const maxWorkers = config.execution?.max_parallel_workers;
  if (maxWorkers !== undefined && change.leases.length >= maxWorkers) fail(`Cannot dispatch: max_parallel_workers (${maxWorkers}) reached.`);
  if (change.hold) fail(`Cannot dispatch while ${changeId} is ${change.hold.kind}; resolve it first.`);
  let spec: SpecItem | undefined;
  if (role !== "planner") {
    if (change.phase !== "executing") fail(`Cannot dispatch the ${role} while the change is ${change.phase}.`);
    if (!specId) fail(`--spec is required for ${role}.`);
    spec = getSpec(change, specId);
    if (role === "implementer") await assertDesignReady(changeDir(changeId));
    if (role === "implementer" && !["ready", "repairing"].includes(spec.state)) fail(`Spec ${spec.id} is not ready for implementation (${spec.state}).`);
    if (role === "reviewer" && spec.state !== "reviewing") fail(`Spec ${spec.id} is not ready for review (${spec.state}).`);
    ensureNoActiveLease(change, spec.id);
    if (role === "reviewer" && !dependenciesPassed(change, spec)) fail(`Spec ${spec.id} cannot be reviewed before its dependencies passed QA.`);
    if (config.execution?.pipeline) {
      const pending = change.specs.find((item) => item.uncommitted);
      if (pending) fail(`Commit the accepted implementation of ${pending.id} first: specflow commit ${changeId} --task ${pending.uncommitted} -m "<message>"`);
      const same = change.leases.find((lease) => lease.role === role);
      if (same) fail(`Cannot dispatch: the pipeline has one ${role === "reviewer" ? "reviewer" : "writer"} and ${same.task_id} is running.`);
    }
  } else {
    if (change.phase !== "planning") fail(`Planner can only be dispatched while planning (currently ${change.phase}).`);
    ensureNoActiveLease(change);
  }
  const route = resolveRoute(config, change, role);
  const adapterName = config.agents?.[route]?.adapter ?? route;
  if (!ADAPTERS.includes(adapterName)) fail(`Route ${route} resolves to unknown adapter ${adapterName} (expected ${ADAPTERS.join(", ")}).`);
  const taskId = id(role);
  const leaseId = id("lease");
  const designInputs: string[] = [];
  if (role !== "planner") for (const artifact of ["design.md", "ux-design.md"]) if (await completedArtifact(changeDir(changeId), artifact)) designInputs.push(artifact);
  const changeGlob = `.specflow/changes/${changeId}/**`;
  // A continuation answers for everything since the interrupted task started, so it keeps that task's baseline.
  let baseline = continues?.scope_baseline ?? await scopeBaseline(process.cwd());
  const review: Pick<Task, "workspace" | "control_root" | "commit" | "rechecks"> = {};
  if (role === "reviewer" && config.execution?.pipeline) {
    // The slot is shared by the project; preparing it under a running reviewer would pull its files away.
    const other = (await readAllChanges()).find((item) => item.change_id !== changeId && item.leases.some((lease) => lease.role === "reviewer"));
    if (other) fail(`Cannot dispatch: the review worktree is used by ${other.change_id}.`);
    const commit = continues?.commit ?? await changeCommit(process.cwd(), changeId);
    const workspace = await prepareReviewWorktree(config, process.cwd(), commit);
    Object.assign(review, { workspace, control_root: process.cwd(), commit, ...(spec?.rechecks?.length ? { rechecks: spec.rechecks } : {}) });
    baseline = await scopeBaseline(workspace);
  }
  const task: Task = {
    task_id: taskId, change_id: changeId, role, ...(spec ? { target_spec: spec.id } : {}), adapter: adapterName, lease_id: leaseId,
    inputs: role === "planner" ? ["proposal.md"] : ["proposal.md", "tasks.md", `specs/${spec?.id}.md`, ...designInputs],
    ...await taskContext(change, spec).then((context) => context.length ? { context } : {}),
    allowed_paths: role === "implementer" ? [...(spec?.paths?.length ? spec.paths : implementerPaths(config)), changeGlob] : [changeGlob],
    expected_outputs: role === "reviewer" ? ["qa_report", "result"] : ["result"], test_commands: config.quality?.test_commands ?? [], next_on_success: role === "implementer" ? "reviewing" : "ready", subagents: "forbidden",
    ...(baseline ? { scope_baseline: baseline } : {}),
    ...review,
    dispatched_at: continues?.dispatched_at ?? new Date().toISOString(),
    ...(continues ? { continues: continues.task_id, attempt: (continues.attempt ?? 0) + 1 } : {}),
  };
  const handoffPath = join(changeDir(changeId), "handoffs", `${taskId}.yaml`);
  await writeYaml(handoffPath, task);
  const reviewPath = join(changeDir(changeId), "reviews", `${taskId}.md`);
  if (role === "reviewer") await cp(join(templatesDir, "qa-report.template.md"), reviewPath);
  change.leases.push({
    id: leaseId,
    task_id: taskId,
    role,
    ...(spec ? { spec_id: spec.id, previous_spec_state: spec.state } : {}),
    ...leaseTerm(config.execution?.lease_minutes ?? 45),
    ...(adapterName === "hc" ? { launching: true } : {}),
  });
  if (role === "implementer" && spec) moveSpec(spec, "implementing");
  record(change, "task_dispatched", `${role}:${taskId}${spec ? `:${spec.id}` : ""}:route=${route}`);
  if (!baseline) record(change, "scope_unchecked", `${taskId}: not a git worktree; import cannot verify allowed_paths`);
  // The lease is on disk before the worker starts: an interruption leaves an unconfirmed launch that reconcile can
  // settle by the worker's task label, never a worker without a lease.
  await saveChange(change);
  let fallback: string | undefined;
  if (adapterName === "hc") {
    try {
      task.runtime = await launchHcWorker(task, config.hc ?? {}, continues?.runtime?.report_to);
      await confirmLaunch(change, task);
    } catch (error) {
      const detail = error instanceof Error ? (error as Error & { stderr?: string }).stderr?.trim() || error.message : String(error);
      if (!launchCertainlyFailed(error)) {
        const found = await findHcWorker(taskId, process.cwd());
        if (typeof found === "string") fail(`hc launch outcome unknown: ${detail}\nTask ${taskId} keeps its lease. Run specflow reconcile once hc responds; do not dispatch it again.`);
        await adoptWorker(change, task, found, config);
      } else if (!allowFallback) {
        // A silent fallback leaves an unattended manual handoff behind; take no lease unless the operator opts in.
        change = before;
        await saveChange(change);
        for (const path of [handoffPath, ...(role === "reviewer" ? [reviewPath] : [])]) await rm(path, { force: true });
        fail(`hc launch failed: ${detail}\nNothing was dispatched. Fix hc (is the core running?) and retry, or re-run with --allow-fallback to hand the task over manually.`);
      } else {
        fallback = `hc launch failed: ${detail}`;
        delete change.leases.find((lease) => lease.id === leaseId)!.launching;
        record(change, "adapter_fallback", fallback);
        await saveChange(change);
      }
    }
  }
  if (fallback) console.error(`specflow: warning: ${fallback}; falling back to a manual handoff.`);
  const worker = task.runtime ? ` ${describeRuntime(task.runtime)}.` : ` Manual handoff: specflow prompt ${changeId} ${taskId}.`;
  console.log(`Dispatched ${role} task ${taskId}. Handoff: .specflow/changes/${changeId}/handoffs/${taskId}.yaml.${worker}`);
}

// Replaces a worker that is certainly gone without a result, on request: the manual counterpart of reconcile.
export async function commandContinue(changeId: string, taskId: string): Promise<void> {
  const change = await readChange(changeId);
  const lease = change.leases.find((item) => item.task_id === taskId) ?? fail(`Task ${taskId} has no active lease.`);
  if (lease.launching) fail(`The launch of ${taskId} is unconfirmed; run specflow reconcile first.`);
  if (lease.role === "subagent") fail("A subagent task is not continued; dispatch a new one.");
  const handoffs = join(changeDir(changeId), "handoffs");
  const task = await readYaml<Task>(join(handoffs, `${taskId}.yaml`));
  if (await exists(join(handoffs, `${taskId}.result.yaml`))) fail(`Task ${taskId} wrote a result; import it, or remove it if it is unusable.`);
  const state = await workerState(task.runtime, process.cwd());
  if (state !== "lost") fail(`Cannot continue ${taskId}: its worker is ${state === "none" ? "not run by hc" : state}, not gone.${["stopped", "error"].includes(state) ? ` End it first: hc kill ${task.runtime!.address}` : ""}`);
  await commandDispatch(changeId, task.role as Role, task.target_spec, false, task);
}

// Commits exactly what an accepted task left behind (and the change folder), never another worker's unfinished files.
export async function commandCommit(changeId: string, message: string, taskId?: string): Promise<void> {
  if (!message.trim()) fail("commit requires -m <message>.");
  const change = await readChange(changeId);
  const project = process.cwd();
  const top = (await git(["rev-parse", "--show-toplevel"], project)).trim();
  const inTop = (path: string) => relative(top, join(project, path));
  const paths = [`.specflow/changes/${changeId}`, ".specflow/state.yaml"].map(inTop);
  const spec = taskId ? change.specs.find((item) => item.uncommitted === taskId) ?? fail(`Task ${taskId} has no accepted, uncommitted implementation.`) : undefined;
  if (taskId) {
    const { imported } = await readYaml<Task>(join(changeDir(changeId), "handoffs", `${taskId}.yaml`));
    const accepted = Object.entries(imported?.files ?? {}).map(([path, hash]) => [inTop(path), hash] as const);
    const current = await worktreeBlobs(accepted.map(([path]) => path), top);
    const drifted = accepted.filter(([path, hash]) => current[path] !== hash).map(([path]) => path);
    if (drifted.length) fail(`Files changed after ${taskId} was accepted:\n${drifted.map((path) => `- ${path}`).join("\n")}`);
    paths.push(...accepted.map(([path]) => path));
  }
  const status = async () => nulList(await git(["--literal-pathspecs", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", ...paths], top)).map((entry) => entry.slice(3));
  if (!spec && !(await status()).length) {
    console.log(`Nothing new to commit; ${changeId} is at ${(await changeCommit(project, changeId)).slice(0, 12)}.`);
    return;
  }
  // The state is saved before committing and goes into the same commit, so the work tree is clean afterwards.
  // The commit's hash is not stored: reviews read it back from git (changeCommit).
  const before = structuredClone(change);
  if (spec) delete spec.uncommitted;
  record(change, "committed", taskId ?? message.split("\n")[0]);
  await saveChange(change);
  const dirty = await status();
  try {
    await git(["--literal-pathspecs", "add", "-A", "--", ...dirty], top);
    await git(["--literal-pathspecs", "commit", "--quiet", "-m", message, "--only", "--", ...dirty], top);
  } catch (error) {
    await saveChange(before);
    throw error;
  }
  console.log(`Committed ${dirty.length} file(s); ${changeId} is at ${(await headCommit(project)).slice(0, 12)}.`);
}

async function confirmLaunch(change: Change, task: Task): Promise<void> {
  const runtime = task.runtime!;
  await writeYaml(join(changeDir(change.change_id), "handoffs", `${task.task_id}.yaml`), task);
  delete change.leases.find((lease) => lease.id === task.lease_id)?.launching;
  record(change, "hc_worker_started", `${runtime.name}:${runtime.address}: ${runtime.command.join(" ")}${runtime.report_to ? ` -> ${runtime.report_to}` : ""}`);
  await saveChange(change);
}

// Takes over a worker that was started but never recorded.
export async function adoptWorker(change: Change, task: Task, worker: { address: string; name: string }, config: Config): Promise<void> {
  const reportTo = config.hc?.report_to ?? process.env.HC_TERMINAL_ID;
  task.runtime = { provider: "hc", ...worker, state: "working", ...(reportTo ? { report_to: reportTo } : {}), command: hcCommandLine(task, config.hc ?? {}) };
  await confirmLaunch(change, task);
}

export async function commandDispatchSubagent(changeId: string, subagentRole: SubagentRole, specId: string | undefined, taskDescription: string): Promise<void> {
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
    ...await taskContext(change, specId ? getSpec(change, specId) : undefined).then((context) => context.length ? { context } : {}),
    expected_outputs: ["result"], test_commands: [], next_on_success: "report", subagents: "orchestrator_only",
  };
  const baseline = await scopeBaseline(process.cwd());
  if (baseline) task.scope_baseline = baseline;
  change.leases.push({ id: leaseId, task_id: taskId, role: "subagent", subagent_role: subagentRole, ...(specId ? { spec_id: specId } : {}), ...leaseTerm(minutes) });
  record(change, "subagent_dispatched", `${subagentRole}:${taskId}${taskDescription ? `:${taskDescription}` : ""}`);
  await writeYaml(join(changeDir(changeId), "handoffs", `${taskId}.yaml`), task);
  await saveChange(change);
  console.log(`Dispatched read-only ${subagentRole} task ${taskId}. Handoff: .specflow/changes/${changeId}/handoffs/${taskId}.yaml`);
}

export async function commandPrompt(changeId: string, taskId: string): Promise<void> {
  const path = join(changeDir(changeId), "handoffs", `${taskId}.yaml`);
  const task = await readYaml<Task>(path);
  console.log(taskPrompt(task));
}

export async function commandMonitor(changeId: string, taskId: string, wait: boolean, timeout: string): Promise<void> {
  const task = await readYaml<Task>(join(changeDir(changeId), "handoffs", `${taskId}.yaml`));
  if (task.runtime?.provider === "hc") {
    const runtime = task.runtime;
    const seconds = String(Math.max(1, Math.round(Number(timeout) / 1000)));
    // Asked outside the change lock: a long wait must not keep other commands from importing or dispatching.
    const response = await hcCommand(wait ? ["wait", runtime.address, "--json", "--timeout", seconds] : ["get", runtime.address, "--json"], process.cwd(), wait ? Number(seconds) * 1000 + 30_000 : 30_000);
    const ended = response?.ended === true || response?.state === "finished";
    const state = ended ? "exited" : hcStatus(response) ?? String((wait ? response?.reason : undefined) ?? "unknown");
    await withChangeLock(changeId, async () => {
      const path = join(changeDir(changeId), "handoffs", `${taskId}.yaml`);
      const current = await readYaml<Task>(path);
      current.runtime = { ...runtime, state, approval_required: state === "blocked" };
      await writeYaml(path, current);
      const change = await readChange(changeId);
      record(change, "hc_probe", `${runtime.name}:${runtime.address}:${state}`);
      await saveChange(change);
    });
    return console.log(`hc worker ${runtime.name} (${runtime.address}): ${state}${state === "blocked" ? `. A person is needed; inspect it with hc read ${runtime.address} --lines 0 before approving.` : ""}`);
  }
  fail(`Task ${taskId} has no running worker (manual handoff).`);
}

export async function commandApproveAgent(changeId: string, taskId: string, key: string, confirmed: boolean): Promise<void> {
  if (!confirmed) fail("Agent approval requires --confirm after inspecting the worker's prompt (hc read <address> --lines 0).");
  const taskPath = join(changeDir(changeId), "handoffs", `${taskId}.yaml`);
  const task = await readYaml<Task>(taskPath);
  if (task.runtime?.provider === "hc") {
    const runtime = task.runtime;
    const current = await hcCommand(["get", runtime.address, "--json"], process.cwd());
    if (hcStatus(current) !== "blocked") fail(`Worker ${runtime.address} is not currently blocked (${hcStatus(current) ?? current?.state ?? "unknown"}); refusing to send an approval key.`);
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

export async function commandImportResult(changeId: string, taskId: string, resultPath: string, autoStart = true): Promise<void> {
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
  if (leaseOverdue(matchingLease!)) record(change, "late_result_imported", `${task.lease_id}:${taskId}`);
  const sequential = config.execution?.sequential_specs ?? true;
  const pipeline = config.execution?.pipeline === true;
  if (result.outcome === "blocked" || result.outcome === "needs_decision") {
    const kind = result.outcome === "blocked" ? "blocked" : "decision_required";
    const reason = result.summary ?? result.outcome;
    if (task.role === "subagent") record(change, "subagent_blocked", `${task.subagent_role}:${taskId}: ${reason}`);
    else if (task.target_spec) {
      // The pause belongs to the spec: the implementer gives it back, a reviewer leaves it to be re-reviewed.
      const spec = getSpec(change, task.target_spec);
      holdSpec(change, spec, kind, task.role === "implementer" ? matchingLease!.previous_spec_state ?? "ready" : "reviewing", reason);
    } else {
      change.hold = { kind, reason };
      record(change, kind === "blocked" ? "task_blocked" : "decision_required", reason);
    }
  }
  else if (task.role === "implementer") {
    const spec = getSpec(change, task.target_spec!);
    moveSpec(spec, "reviewing");
    record(change, "implementation_completed", spec.id);
    if (pipeline) {
      if (task.scope_baseline) spec.uncommitted = taskId;
      // Specs already built on this one were built on what a repair has just changed.
      if (matchingLease!.previous_spec_state === "repairing") {
        for (const item of change.specs) if (item.depends_on.includes(spec.id) && ["implementing", "reviewing", "repairing", "decision_required", "blocked"].includes(item.state)) item.rechecks = [...new Set([...(item.rechecks ?? []), spec.id])];
      }
    }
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
    if (verdict === "pass") {
      moveSpec(spec, "qa_passed");
      record(change, "qa_passed", spec.id);
      delete spec.rechecks;
      promoteReadySpecs(change, sequential, pipeline);
      completeIfAllPassed(change);
    } else if (verdict === "repair") {
      const repair = config.quality?.auto_repair;
      const category = result.category ?? "unclassified";
      const escalates = (repair?.escalate_for ?? []).includes(category);
      const allowed = !escalates && repair?.enabled && (repair.only_for ?? []).includes(category);
      if (!allowed || spec.qa_attempts >= (repair?.max_attempts ?? 0)) holdSpec(change, spec, "decision_required", "repairing", allowed ? "repeated_failure" : category);
      else { spec.qa_attempts += 1; moveSpec(spec, "repairing"); record(change, "repair_dispatched", `${spec.id}:attempt-${spec.qa_attempts}`); }
    } else holdSpec(change, spec, "decision_required", "reviewing", result.category ?? "review_escalation");
  } else {
    // A completed planner registers the specs it proposes, and submits the plan only if it then has specs.
    if (result.proposed_specs !== undefined) {
      try { await registerSpecs(change, result.proposed_specs, true); }
      catch (error) { fail(`Planner proposed_specs rejected: ${error instanceof Error ? error.message : String(error)}`); }
    }
    if (!change.specs.length) fail("Planner result registers no specs: list them in proposed_specs (id, title, depends_on, optional paths/domain), or register them with add-spec, then import again.");
    setPhase(change, "awaiting_plan_approval");
    record(change, "plan_submitted", `planner:${taskId}`);
  }
  if (pipeline && change.phase === "executing") promoteReadySpecs(change, sequential, true);
  const canonicalResult = join(changeDir(changeId), "handoffs", `${taskId}.result.yaml`);
  if (resolve(resultPath) !== resolve(canonicalResult)) await cp(resolve(resultPath), canonicalResult);
  leaseIndex = change.leases.findIndex((lease) => lease.id === task.lease_id);
  change.leases.splice(leaseIndex, 1);
  const nextSpec = autoStart && task.role === "reviewer" && config.execution?.auto_start_next_ready_spec && change.phase === "executing" && !change.hold
    ? change.specs.find((item) => item.state === "ready")
    : undefined;
  await saveChange(change);
  console.log(`Imported ${task.role} result for ${taskId}${task.target_spec ? `; ${task.target_spec} is ${getSpec(change, task.target_spec).state}` : ""}; change: ${describeChange(change)}.`);
  // The import stands even if the follow-up dispatch fails, so the caller can still clean up the finished worker.
  if (nextSpec) {
    try { await commandDispatch(changeId, "implementer", nextSpec.id); }
    catch (error) { console.error(`specflow: warning: auto-dispatch of ${nextSpec.id} failed: ${error instanceof Error ? error.message : String(error)}\nRun: specflow dispatch ${changeId} implementer --spec ${nextSpec.id}`); }
  }
}

export async function commandReopenQa(changeId: string, specId: string, reason: string, confirmed: boolean): Promise<void> {
  if (!confirmed) fail("Reopening QA requires --confirm.");
  if (!reason.trim()) fail("Reopening QA requires a nonempty --reason.");
  if (!specId) fail("Reopening QA requires --spec <spec-id>.");
  const change = await readChange(changeId);
  if (change.phase !== "awaiting_archive_approval") fail(`Cannot reopen QA in phase ${change.phase}.`);
  const spec = getSpec(change, specId);
  if (spec.state !== "qa_passed") fail(`Cannot reopen QA for spec ${specId} in state ${spec.state}.`);
  if (change.leases.length) fail("Cannot reopen QA while leases are active.");
  record(change, "qa_reopened", JSON.stringify({ spec: specId, reason: reason.trim(), previous_qa_report: spec.qa_report ?? null }));
  spec.qa_report = null;
  moveSpec(spec, "repairing");
  setPhase(change, "executing");
  await saveChange(change);
  console.log(`Reopened QA for ${specId} in ${changeId}; ${specId} is repairing.`);
}
