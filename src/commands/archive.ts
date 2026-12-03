import { readFile, readdir, rename, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { type Change, now, record, setPhase, specDomain } from "../state.js";
import { type Requirement, type SpecHashes, assertDesignQa, contentHash, hasDeltaRequirements, parseDelta, parseDesignImpact, parseSystemRequirements, renderSystemSpec, systemSpecHashes } from "../artifacts.js";
import { type Config, readConfig } from "../config.js";
import { changeDir, flowDir, readAllChanges, readChange, saveChange, updateProjectIndex, withProjectLock } from "../store.js";
import { exists, fail, readYaml, writeAtomic, writeYaml } from "../util.js";

export async function archiveArtifactErrors(change: Change, config: Config, source: string): Promise<string[]> {
  const errors: string[] = [];
  for (const required of config.artifacts?.required_before_archive ?? []) {
    if (required === "qa_report") {
      const complete = (await Promise.all(change.specs.map(async (spec) => Boolean(spec.qa_report && await exists(join(source, spec.qa_report!)))))).every(Boolean);
      if (!complete) errors.push("every spec must have an existing qa_report");
    } else {
      const artifact = required === "test_report" ? "test_report.md" : `${required}.md`;
      const artifactPath = join(source, artifact);
      if (!(await exists(artifactPath))) errors.push(`missing required artifact ${required}`);
      else if (required === "test_report" && /<command>|<result>/.test(await readFile(artifactPath, "utf8"))) errors.push("test_report.md still contains template placeholders");
    }
  }
  const impact = parseDesignImpact(await readFile(join(source, "proposal.md"), "utf8"));
  if (impact !== "none") {
    for (const spec of change.specs) {
      if (!spec.qa_report) continue;
      try { await assertDesignQa(source, join(source, spec.qa_report)); }
      catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
    }
  }
  return errors;
}

interface DomainPlan {
  domain: string;
  output: string;
  actions: string[];
}

// Merges every Delta Spec into its System Spec domain in memory. A spec's delta lives at specs/<spec-id>.md and
// targets system-specs/<domain>.md (domain defaults to the spec id); specs sharing a domain apply in plan order,
// so a later spec may modify what an earlier one added. A delta file that belongs to no spec keeps its file name as
// the domain. Returns every problem instead of stopping at the first, so validate can report them all.
export async function planArchive(change: Change, source: string, project = process.cwd()): Promise<{ plans: DomainPlan[]; errors: string[]; moved: string[] }> {
  const files = (await readdir(join(source, "specs"))).filter((entry) => entry.endsWith(".md")).sort();
  const sources = [
    ...change.specs.map((spec) => ({ file: `${spec.id}.md`, domain: specDomain(spec), label: spec.id })),
    ...files.filter((file) => !change.specs.some((spec) => `${spec.id}.md` === file)).map((file) => ({ file, domain: file.slice(0, -3), label: file })),
  ];
  const errors: string[] = [];
  // Requirements as they were when the change was created. Another change archived since then may have rewritten one;
  // applying this delta anyway would silently drop that change. Changes from before spec-base.yaml are not checked.
  const basePath = join(source, "spec-base.yaml");
  const base = (await exists(basePath)) ? await readYaml<SpecHashes>(basePath) : undefined;
  const changedSince = new Set<string>();
  const moved: string[] = [];
  const domains = new Map<string, { requirements: Map<string, Requirement>; actions: string[] }>();
  for (const { file, domain, label } of sources) {
    if (!files.includes(file)) { errors.push(`${label}: missing Delta Spec specs/${file}`); continue; }
    const delta = parseDelta(await readFile(join(source, "specs", file), "utf8"));
    if (!hasDeltaRequirements(delta)) { errors.push(`${label}: no recognized Delta Spec requirements; use ADDED, MODIFIED, or REMOVED Requirements sections`); continue; }
    if (!domains.has(domain)) {
      const current = join(flowDir(project), "system-specs", `${domain}.md`);
      const requirements = (await exists(current)) ? parseSystemRequirements(await readFile(current, "utf8")) : new Map<string, Requirement>();
      if (base) for (const { name, body } of requirements.values()) if (base[domain]?.[name] !== contentHash(body)) changedSince.add(`${domain}\n${name}`);
      domains.set(domain, { requirements, actions: [] });
    }
    const target = domains.get(domain)!;
    const apply = (operation: string, requirement: Requirement, shouldExist: boolean, change: () => void) => {
      if (target.requirements.has(requirement.name) !== shouldExist) {
        errors.push(`${label} -> ${domain}: ${operation} requirement ${shouldExist ? "does not exist" : "already exists"}: ${requirement.name}`);
        return;
      }
      if (shouldExist && changedSince.delete(`${domain}\n${requirement.name}`)) {
        moved.push(`${label} -> ${domain}: ${operation} requirement changed in the System Spec since this change was created: ${requirement.name}. Realign the delta with the current text, then specflow rebase-specs.`);
        return;
      }
      change();
      target.actions.push(`${operation} ${requirement.name} (${label})`);
    };
    for (const requirement of delta.added) apply("ADDED", requirement, false, () => target.requirements.set(requirement.name, requirement));
    for (const requirement of delta.modified) apply("MODIFIED", requirement, true, () => target.requirements.set(requirement.name, requirement));
    for (const requirement of delta.removed) apply("REMOVED", requirement, true, () => target.requirements.delete(requirement.name));
  }
  const plans = [...domains].map(([domain, { requirements, actions }]) => ({ domain, output: renderSystemSpec(domain, requirements), actions }));
  return { plans, errors: [...errors, ...moved], moved };
}

// Merging writes several files and then moves the folder, so the decided outcome is written down first. Running archive
// again after an interruption finishes exactly that outcome instead of planning a new one on half-merged specs.
interface ArchiveJournal {
  target: string;
  plans: Array<DomainPlan & { before: string | null; after: string }>;
}

async function fileHash(path: string): Promise<string | null> {
  return (await exists(path)) ? contentHash(await readFile(path, "utf8")) : null;
}

export async function commandArchive(changeId: string): Promise<void> {
  await withProjectLock(() => archive(changeId));
}

async function archive(changeId: string): Promise<void> {
  const config = await readConfig();
  const change = await readChange(changeId);
  const source = changeDir(changeId);
  const systemSpecs = join(flowDir(), "system-specs");
  const journalPath = join(source, "archive-journal.yaml");
  const resuming = await exists(journalPath);
  if (change.phase !== "awaiting_archive_approval" && !(resuming && change.phase === "archived")) fail(`Cannot archive change in phase ${change.phase}.`);
  if (!resuming) {
    // Another change's worker reads the System Specs and is checked against the files it started from.
    const busy = (await readAllChanges()).filter((item) => item.change_id !== changeId && item.leases.length);
    if (busy.length) fail(`Cannot archive while tasks of ${busy.map((item) => item.change_id).join(", ")} are running.`);
    const { plans, errors: mergeErrors } = await planArchive(change, source);
    const archiveErrors = [...await archiveArtifactErrors(change, config, source), ...mergeErrors];
    if (archiveErrors.length) fail(`Cannot archive:\n${archiveErrors.map((error) => `- ${error}`).join("\n")}`);
    const target = `${new Date().toISOString().slice(0, 10)}-${changeId}`;
    if (await exists(join(flowDir(), "history", target))) fail(`Archive target already exists: ${join(flowDir(), "history", target)}`);
    const journal: ArchiveJournal = { target, plans: [] };
    for (const plan of plans) journal.plans.push({ ...plan, before: await fileHash(join(systemSpecs, `${plan.domain}.md`)), after: contentHash(plan.output) });
    await writeYaml(journalPath, journal);
  }
  const { target: name, plans } = await readYaml<ArchiveJournal>(journalPath);
  const target = join(flowDir(), "history", name);
  const pending: typeof plans = [];
  for (const plan of plans) {
    const current = await fileHash(join(systemSpecs, `${plan.domain}.md`));
    if (current === plan.after) continue;
    if (current !== plan.before) fail(`Cannot finish the interrupted archive: system-specs/${plan.domain}.md changed since it began. Compare it with ${relative(process.cwd(), journalPath)} and restore one of the two versions.`);
    pending.push(plan);
  }
  for (const plan of pending) await writeAtomic(join(systemSpecs, `${plan.domain}.md`), plan.output);
  const report = ["# Sync Report", "", ...plans.flatMap((plan) => [`## ${plan.domain}`, ...plan.actions.map((action) => `- ${action}`), ""])].join("\n");
  await writeAtomic(join(source, "sync_report.md"), report);
  if (change.phase !== "archived") {
    setPhase(change, "archived");
    record(change, "archive_completed", `Merged ${change.specs.length} spec(s) into ${plans.length} System Spec domain(s): ${plans.map((plan) => plan.domain).join(", ")}.`);
    change.updated_at = now();
    await writeYaml(join(source, "state.yaml"), change);
  }
  await rename(source, target);
  await rm(join(target, "archive-journal.yaml"), { force: true });
  await updateProjectIndex();
  console.log(`Archived ${changeId} to ${relative(process.cwd(), target)}; merged into ${plans.length} System Spec domain(s): ${plans.map((plan) => plan.domain).join(", ")}.`);
}

// After a human or planner has realigned the deltas with the current System Specs, those become the new base.
export async function commandRebaseSpecs(changeId: string, reason: string, confirmed: boolean): Promise<void> {
  if (!confirmed) fail("rebase-specs requires --confirm: the deltas must already be realigned with the current System Specs.");
  if (!reason.trim() || reason.startsWith("--")) fail("rebase-specs requires a nonempty --reason.");
  const change = await readChange(changeId);
  if (["archived", "cancelled"].includes(change.phase)) fail(`Cannot rebase specs in phase ${change.phase}.`);
  await withProjectLock(async () => writeYaml(join(changeDir(changeId), "spec-base.yaml"), await systemSpecHashes(join(flowDir(), "system-specs"))));
  record(change, "specs_rebased", reason.trim());
  await saveChange(change);
  console.log(`Recorded the current System Specs as the base of ${changeId}.`);
}
