import { readFile, readdir, rename } from "node:fs/promises";
import { join, relative } from "node:path";
import { type Change, now, record, setPhase, specDomain } from "../state.js";
import { type Requirement, assertDesignQa, hasDeltaRequirements, parseDelta, parseDesignImpact, parseSystemRequirements, renderSystemSpec } from "../artifacts.js";
import { type Config, readConfig } from "../config.js";
import { changeDir, flowDir, readChange, updateProjectIndex } from "../store.js";
import { exists, fail, writeAtomic, writeYaml } from "../util.js";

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
export async function planArchive(change: Change, source: string, project = process.cwd()): Promise<{ plans: DomainPlan[]; errors: string[] }> {
  const files = (await readdir(join(source, "specs"))).filter((entry) => entry.endsWith(".md")).sort();
  const sources = [
    ...change.specs.map((spec) => ({ file: `${spec.id}.md`, domain: specDomain(spec), label: spec.id })),
    ...files.filter((file) => !change.specs.some((spec) => `${spec.id}.md` === file)).map((file) => ({ file, domain: file.slice(0, -3), label: file })),
  ];
  const errors: string[] = [];
  const domains = new Map<string, { requirements: Map<string, Requirement>; actions: string[] }>();
  for (const { file, domain, label } of sources) {
    if (!files.includes(file)) { errors.push(`${label}: missing Delta Spec specs/${file}`); continue; }
    const delta = parseDelta(await readFile(join(source, "specs", file), "utf8"));
    if (!hasDeltaRequirements(delta)) { errors.push(`${label}: no recognized Delta Spec requirements; use ADDED, MODIFIED, or REMOVED Requirements sections`); continue; }
    if (!domains.has(domain)) {
      const current = join(flowDir(project), "system-specs", `${domain}.md`);
      domains.set(domain, { requirements: (await exists(current)) ? parseSystemRequirements(await readFile(current, "utf8")) : new Map(), actions: [] });
    }
    const target = domains.get(domain)!;
    const apply = (operation: string, requirement: Requirement, shouldExist: boolean, change: () => void) => {
      if (target.requirements.has(requirement.name) !== shouldExist) {
        errors.push(`${label} -> ${domain}: ${operation} requirement ${shouldExist ? "does not exist" : "already exists"}: ${requirement.name}`);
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
  return { plans, errors };
}

export async function commandArchive(changeId: string): Promise<void> {
  const config = await readConfig();
  const change = await readChange(changeId);
  if (change.phase !== "awaiting_archive_approval") fail(`Cannot archive change in phase ${change.phase}.`);
  const source = changeDir(changeId);
  const { plans, errors: mergeErrors } = await planArchive(change, source);
  const archiveErrors = [...await archiveArtifactErrors(change, config, source), ...mergeErrors];
  if (archiveErrors.length) fail(`Cannot archive:\n${archiveErrors.map((error) => `- ${error}`).join("\n")}`);
  const target = join(flowDir(), "history", `${new Date().toISOString().slice(0, 10)}-${changeId}`);
  if (await exists(target)) fail(`Archive target already exists: ${target}`);
  const systemSpecs = join(flowDir(), "system-specs");
  for (const plan of plans) await writeAtomic(join(systemSpecs, `${plan.domain}.md`), plan.output);
  const report = ["# Sync Report", "", ...plans.flatMap((plan) => [`## ${plan.domain}`, ...plan.actions.map((action) => `- ${action}`), ""])].join("\n");
  await writeAtomic(join(source, "sync_report.md"), report);
  setPhase(change, "archived");
  record(change, "archive_completed", `Merged ${change.specs.length} spec(s) into ${plans.length} System Spec domain(s): ${plans.map((plan) => plan.domain).join(", ")}.`);
  change.updated_at = now();
  await writeYaml(join(source, "state.yaml"), change);
  await rename(source, target);
  await updateProjectIndex();
  console.log(`Archived ${changeId} to ${relative(process.cwd(), target)}; merged into ${plans.length} System Spec domain(s): ${plans.map((plan) => plan.domain).join(", ")}.`);
}
