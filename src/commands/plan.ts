import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { type Change, type SpecItem, type SpecState, describeChange, getSpec, heldSpecs, moveSpec, now, promoteReadySpecs, record, setPhase } from "../state.js";
import { assertDesignReady } from "../artifacts.js";
import { implementerPaths, readConfig } from "../config.js";
import { changeDir, flowDir, readAllChanges, readChange, saveChange } from "../store.js";
import { type Task } from "../task.js";
import { exists, fail, readYaml, templatesDir, writeYaml } from "../util.js";

export async function commandInit(target = process.cwd()): Promise<void> {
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

export async function commandNew(changeId: string, prds: string[], labels: string[]): Promise<void> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(changeId)) fail("change-id must be lowercase kebab-case.");
  const config = await readConfig();
  if (config.execution?.max_active_changes !== undefined) {
    const activeCount = (await readAllChanges()).filter((change) => !["archived", "cancelled"].includes(change.phase)).length;
    if (activeCount >= config.execution.max_active_changes) fail(`Cannot create change: max_active_changes (${config.execution.max_active_changes}) reached.`);
  }
  const dir = changeDir(changeId);
  if (await exists(dir)) fail(`Change ${changeId} already exists.`);
  // PRDs are stored project-root-relative, so every checkout and worker resolves them the same way.
  const sources: string[] = [];
  for (const prd of prds) {
    const path = relative(process.cwd(), resolve(prd));
    if (!path || path.startsWith("..") || isAbsolute(path)) fail(`PRD ${prd} must be inside the project.`);
    if (!(await exists(path))) fail(`PRD ${prd} does not exist.`);
    sources.push(path);
  }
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
  if (sources.length) await writeFile(proposal, `${await readFile(proposal, "utf8")}\n## Input PRDs\n\n${sources.map((prd) => `- ${prd}`).join("\n")}\n`);
  const change: Change = { change_id: changeId, phase: "planning", created_at: now(), updated_at: now(), specs: [], leases: [], history: [], ...(labels.length ? { labels } : {}), ...(sources.length ? { prds: sources } : {}) };
  record(change, "change_created", sources.length ? `PRDs: ${sources.join(", ")}` : "No PRD supplied");
  await saveChange(change);
  console.log(`Created change ${changeId} at ${relative(process.cwd(), dir)}`);
}

export async function commandAddSpec(changeId: string, specId: string, title: string, dependencies: string[], paths: string[], domain?: string): Promise<void> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(specId)) fail("spec-id must be lowercase kebab-case.");
  if (domain !== undefined && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(domain)) fail("--domain must be a lowercase kebab-case System Spec domain.");
  const change = await readChange(changeId);
  if (change.phase !== "planning") fail(`Specs can only be added while planning (currently ${change.phase}).`);
  if (change.specs.some((spec) => spec.id === specId)) fail(`Spec ${specId} already exists.`);
  for (const dependency of dependencies) getSpec(change, dependency);
  const specPath = join(changeDir(changeId), "specs", `${specId}.md`);
  const specTemplate = await readFile(join(templatesDir, "spec.template.md"), "utf8");
  await writeFile(specPath, specTemplate.replaceAll("<domain>", domain ?? specId).replaceAll("<change-id>", changeId).replaceAll("<spec-id>", specId));
  change.specs.push({ id: specId, title, state: "todo", depends_on: dependencies, ...(paths.length ? { paths } : {}), ...(domain && domain !== specId ? { domain } : {}), qa_attempts: 0, qa_report: null });
  record(change, "spec_added", `${specId}${dependencies.length ? ` depends_on:${dependencies.join(",")}` : ""}${paths.length ? ` paths:${paths.join(",")}` : ""}${domain && domain !== specId ? ` domain:${domain}` : ""}`);
  await saveChange(change);
  console.log(`Added spec ${specId} to ${changeId}.`);
}

// Points a spec's Delta Spec at another System Spec domain. Domains only matter at archive, so this is allowed
// until then; validate dry-runs the merge with the new domain.
export async function commandSetDomain(changeId: string, specId: string, domain: string): Promise<void> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(domain)) fail("domain must be a lowercase kebab-case System Spec domain.");
  const change = await readChange(changeId);
  if (["archived", "cancelled"].includes(change.phase)) fail(`Cannot change a domain in phase ${change.phase}.`);
  const spec = getSpec(change, specId);
  const previous = spec.domain ?? spec.id;
  if (previous === domain) fail(`Spec ${specId} already targets domain ${domain}.`);
  if (domain === spec.id) delete spec.domain;
  else spec.domain = domain;
  record(change, "spec_domain_set", `${specId}: ${previous} -> ${domain}`);
  await saveChange(change);
  console.log(`Spec ${specId} now merges into system-specs/${domain}.md.`);
}

export async function commandAddPath(changeId: string, specId: string, paths: string[], reason: string, confirmed: boolean): Promise<void> {
  if (!confirmed) fail("Widening a spec's write scope requires --confirm (human-approved).");
  if (!reason.trim()) fail("add-path requires a nonempty --reason.");
  if (!paths.length) fail("add-path requires at least one --path.");
  const config = await readConfig();
  const change = await readChange(changeId);
  if (["archived", "cancelled"].includes(change.phase)) fail(`Cannot change scope in phase ${change.phase}.`);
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

export async function commandSubmitPlan(changeId: string): Promise<void> {
  const config = await readConfig();
  const change = await readChange(changeId);
  if (change.phase !== "planning") fail(`Cannot submit a plan in phase ${change.phase}.`);
  if (change.hold) fail(`Cannot submit a plan while the change is ${change.hold.kind}; resolve it first.`);
  if (!change.specs.length) fail("Cannot submit a plan without specs.");
  const dir = changeDir(changeId);
  await assertDesignReady(dir);
  for (const required of config.artifacts?.required_before_implementation ?? []) {
    const present = required === "delta_spec"
      ? (await readdir(join(dir, "specs"))).some((entry) => entry.endsWith(".md"))
      : await exists(join(dir, `${required}.md`));
    if (!present) fail(`Cannot submit plan: missing required artifact ${required}.`);
  }
  setPhase(change, "awaiting_plan_approval");
  record(change, "plan_submitted");
  await saveChange(change);
  console.log(`Submitted ${changeId} for plan approval.`);
}

export async function commandApprove(changeId: string): Promise<void> {
  const config = await readConfig();
  const change = await readChange(changeId);
  if (change.phase !== "awaiting_plan_approval") fail(`Cannot approve change in phase ${change.phase}. Planner must first submit a plan for approval.`);
  if (!change.specs.length) fail("Cannot approve a plan without specs. Add specs to state.yaml first.");
  setPhase(change, "executing");
  record(change, "plan_approved");
  promoteReadySpecs(change, config.execution?.sequential_specs ?? true);
  await saveChange(change);
  console.log(`Approved ${changeId}; ready: ${change.specs.filter((spec) => spec.state === "ready").map((spec) => spec.id).join(", ") || "none"}.`);
}

export async function commandResolve(changeId: string, target: string, reason: string, specId?: string): Promise<void> {
  const config = await readConfig();
  const allowed = ["previous", "planning", "ready", "repairing", "reviewing", "cancelled"];
  if (!allowed.includes(target)) fail(`resolve target must be one of: ${allowed.join(", ")}.`);
  const change = await readChange(changeId);
  // Find what waits on the human: the named spec, the change itself, or the only held spec.
  let spec: SpecItem | undefined;
  if (specId) {
    spec = getSpec(change, specId);
    if (!["decision_required", "blocked"].includes(spec.state)) fail(`Spec ${specId} is not waiting on a decision (${spec.state}).`);
  } else if (!change.hold) {
    const held = heldSpecs(change);
    if (held.length > 1) fail(`Several specs wait on a decision (${held.map((item) => item.id).join(", ")}); pass --spec <spec-id>.`);
    spec = held[0] ?? fail(`Nothing to resolve: ${changeId} has no change or spec waiting on a decision.`);
  }
  // A spec left implementing without a lease has no worker; give it back before applying the decision.
  for (const item of change.specs) {
    if (item.state === "implementing" && !change.leases.some((lease) => lease.spec_id === item.id)) {
      moveSpec(item, "ready");
      record(change, "spec_released", `${item.id}: implementing without a lease`);
    }
  }
  const subject = spec ? `${spec.id}: ` : "";
  if (target === "cancelled" || target === "planning") {
    if (change.leases.length) fail(`Cannot return ${changeId} to ${target} while tasks are running (${change.leases.map((lease) => lease.task_id).join(", ")}).`);
    if (target === "planning") {
      // Replanning restarts every spec that has not passed QA from the revised plan.
      for (const item of change.specs) if (item.state !== "qa_passed" && item.state !== "todo") moveSpec(item, "todo");
    }
    setPhase(change, target);
  } else if (spec) {
    const resume = target === "previous" ? spec.resume_state ?? fail(`No previous state was recorded for ${spec.id}.`) : target as SpecState;
    if (!["ready", "repairing", "reviewing"].includes(resume)) fail(`Cannot resume spec ${spec.id} to ${resume}.`);
    // Only a spec paused during or after review has an implementation to review.
    if (resume === "reviewing" && !["reviewing", "repairing"].includes(spec.resume_state ?? "")) fail(`Cannot resume spec ${spec.id} to reviewing: it was paused before its implementation finished (resumes ${spec.resume_state ?? "?"}).`);
    moveSpec(spec, resume);
  } else if (target !== "previous") {
    // A change-level hold from before phases existed: apply the decision to the specs as the old runtime did.
    if (change.phase !== "executing") fail(`Target ${target} needs an executing change (currently ${change.phase}).`);
    if (target === "repairing") {
      // A human answering a reviewer escalation with "send it back" returns the reviewed spec to its implementer.
      for (const item of change.specs) {
        if (item.state === "reviewing" && !change.leases.some((lease) => lease.spec_id === item.id)) {
          moveSpec(item, "repairing");
          record(change, "spec_returned_to_implementer", item.id);
        }
      }
      if (!change.specs.some((item) => item.state === "repairing")) fail("Cannot resolve to repairing without a spec to repair.");
    }
  }
  delete change.hold;
  if (change.phase === "executing") promoteReadySpecs(change, config.execution?.sequential_specs ?? true);
  record(change, "human_resolution", `${subject}${target}${reason ? `: ${reason}` : ""}`);
  await saveChange(change);
  console.log(`Resolved ${spec ? `${spec.id} in ` : ""}${changeId}: ${describeChange(change)}${spec && change.phase === "executing" ? `, ${spec.id} is ${spec.state}` : ""}.`);
}
