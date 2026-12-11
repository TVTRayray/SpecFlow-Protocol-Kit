import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { describeChange, specDomain } from "../state.js";
import { archiveArtifactErrors, planArchive } from "./archive.js";
import { readConfig } from "../config.js";
import { describeRuntime } from "../hc.js";
import { leaseExpiry, leaseOverdue, observeWorkers } from "../leases.js";
import { formatActions, nextActions, relativeTime } from "../next.js";
import { changeDir, changeIds, flowDir, readChange } from "../store.js";
import { type Task } from "../task.js";
import { exists, fail, readYaml } from "../util.js";

export async function commandStatus(changeId?: string): Promise<void> {
  await readConfig();
  const ids = changeId ? [changeId] : (await readdir(join(flowDir(), "changes"), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  if (!ids.length) return console.log("No active changes.");
  for (const id of ids) {
    const change = await readChange(id);
    const summary = change.specs.length ? change.specs.map((spec) => `${spec.id}:${spec.state}`).join(", ") : "no specs yet";
    console.log(`${change.change_id}  ${describeChange(change)}  ${summary}`);
  }
}

export async function commandNext(changeId: string | undefined, json: boolean): Promise<void> {
  const config = await readConfig();
  const ids = await changeIds(changeId);
  const results = await Promise.all(ids.map(async (id) => {
    const source = await readChange(id);
    const { change, actions } = nextActions(source, config, await observeWorkers(source));
    return { change_id: change.change_id, phase: change.phase, ...(change.hold ? { hold: change.hold } : {}), status: describeChange(change), actions };
  }));
  if (json) return console.log(JSON.stringify(changeId ? results[0] : results, null, 2));
  if (!results.length) return console.log("No active changes.");
  console.log(results.map((result) => [`${result.change_id}  ${result.status}`, ...formatActions(result.actions)].join("\n")).join("\n\n"));
}

export async function commandBrief(changeId: string | undefined, eventCount: number): Promise<void> {
  const config = await readConfig();
  const ids = await changeIds(changeId);
  if (!ids.length) return console.log("No active changes.");
  const sections: string[] = [];
  for (const id of ids) {
    const source = await readChange(id);
    const workers = await observeWorkers(source);
    const { change, expired, actions } = nextActions(source, config, workers);
    const lines = [`# ${change.change_id}  phase: ${describeChange(change)}  updated ${relativeTime(source.updated_at)}${change.labels?.length ? `  labels: ${change.labels.join(", ")}` : ""}`];
    const passed = change.specs.filter((spec) => spec.state === "qa_passed").length;
    lines.push("", `Specs (${passed}/${change.specs.length} qa_passed)`);
    const width = Math.max(0, ...change.specs.map((spec) => spec.id.length));
    for (const spec of change.specs) {
      const extras = [specDomain(spec) !== spec.id ? `domain: ${specDomain(spec)}` : "", spec.depends_on.length ? `deps: ${spec.depends_on.join(", ")}` : "", spec.qa_attempts ? `repairs: ${spec.qa_attempts}` : "", spec.qa_report ? `qa: ${spec.qa_report}` : ""].filter(Boolean).join("  ");
      lines.push(`  ${spec.id.padEnd(width)}  ${spec.state.padEnd(12)}${extras ? `  ${extras}` : ""}`.trimEnd());
    }
    lines.push("", "Leases");
    if (!source.leases.length) lines.push("  (none)");
    for (const lease of source.leases) {
      const handoff = join(changeDir(id), "handoffs", `${lease.task_id}.yaml`);
      const runtime = (await exists(handoff)) ? (await readYaml<Task>(handoff)).runtime : undefined;
      const state = workers.get(lease.id) ?? "none";
      const when = relativeTime(new Date(leaseExpiry(lease)).toISOString());
      const status = (expired.some((item) => item.id === lease.id) ? `EXPIRED ${when}`
        : leaseOverdue(lease) ? (state === "unknown" ? `overdue ${when}, worker unknown (kept)` : `overdue ${when}, worker alive (renewed on next write)`)
        : `expires ${when}`) + (["none", "working"].includes(state) ? "" : `  [${lease.launching ? "launch unconfirmed" : state}]`)
        + (lease.renewals ? `  [past its lease ${lease.renewals}×: may be stalled]` : "");
      lines.push(`  ${lease.task_id}  ${lease.role}${lease.spec_id ? `:${lease.spec_id}` : ""}  ${status}${runtime ? `  ${describeRuntime(runtime)}` : ""}`);
    }
    const recent = eventCount > 0 ? source.history.slice(-eventCount) : [];
    lines.push("", `Recent events (last ${recent.length} of ${source.history.length})`);
    for (const event of recent) {
      const detail = event.detail && event.detail.length > 160 ? `${event.detail.slice(0, 157)}...` : event.detail;
      lines.push(`  ${event.at.slice(0, 16).replace("T", " ")}  ${event.event}${detail ? `  ${detail}` : ""}`);
    }
    lines.push("", "Next", ...formatActions(actions));
    sections.push(lines.join("\n"));
  }
  console.log(sections.join("\n\n"));
}

export async function commandValidate(changeId?: string): Promise<void> {
  const config = await readConfig();
  const ids = changeId ? [changeId] : (await readdir(join(flowDir(), "changes"), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const errors: string[] = [];
  for (const id of ids) {
    const change = await readChange(id);
    if (!change.change_id || !change.phase || !Array.isArray(change.specs)) errors.push(`${id}: malformed state.yaml`);
    for (const spec of change.specs) for (const dependency of spec.depends_on) if (!change.specs.some((other) => other.id === dependency)) errors.push(`${id}/${spec.id}: missing dependency ${dependency}`);
    // Dry-run the archive merge, so a delta that cannot apply to its System Spec domain shows up before acceptance.
    if (!["archived", "cancelled"].includes(change.phase)) errors.push(...(await planArchive(change, changeDir(id))).errors.map((error) => `${id}/${error}`));
    for (const spec of change.specs) if (spec.state === "implementing" && !change.leases.some((lease) => lease.spec_id === spec.id)) errors.push(`${id}/${spec.id}: implementing without a lease`);
    if (change.phase === "awaiting_plan_approval") for (const required of config.artifacts?.required_before_implementation ?? []) if (required === "delta_spec" ? !(await readdir(join(changeDir(id), "specs"))).length : !(await exists(join(changeDir(id), `${required}.md`)))) errors.push(`${id}: missing required artifact ${required}`);
    if (change.phase === "awaiting_archive_approval") errors.push(...(await archiveArtifactErrors(change, config, changeDir(id))).map((error) => `${id}: ${error}`));
  }
  if (errors.length) fail(`Validation failed:\n${errors.map((error) => `- ${error}`).join("\n")}`);
  console.log(`Validation passed${changeId ? ` for ${changeId}` : ""}.`);
}
