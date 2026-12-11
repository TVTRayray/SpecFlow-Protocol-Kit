import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "yaml";

const execFile = promisify(execFileCallback);
const cli = join(process.cwd(), "dist", "cli.js");

async function run(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFile(process.execPath, [cli, ...args], { cwd });
  return stdout;
}

test("initializes and advances a planned change to a ready spec", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await assert.rejects(() => run(project, "new", "add-theme", "--prd", "docs/prd.md"), /PRD docs\/prd\.md does not exist/);
    await assert.rejects(() => run(project, "new", "add-theme", "--prd", "../outside.md"), /must be inside the project/);
    await writeFile(join(project, "docs", "prd.md"), "# PRD\n");
    await run(project, "new", "add-theme", "--prd", "./docs/prd.md");
    assert.match(await readFile(join(project, ".specflow", "changes", "add-theme", "proposal.md"), "utf8"), /## Input PRDs\n\n- docs\/prd\.md\n/);
    await assert.rejects(() => run(project, "new", "another-change"), /max_active_changes/);
    await run(project, "add-spec", "add-theme", "theme-toggle", "Theme toggle");
    await writeFile(join(project, ".specflow", "changes", "add-theme", "specs", "theme-toggle.md"), "# Delta Spec: theme-toggle\n\n## ADDED Requirements\n\n### Requirement: Theme Selection\n\nThe system MUST allow theme selection.\n");
    await run(project, "submit-plan", "add-theme");
    await run(project, "approve", "add-theme");
    const state = parse(await readFile(join(project, ".specflow", "changes", "add-theme", "state.yaml"), "utf8")) as { phase: string; specs: Array<{ state: string }> };
    assert.equal(state.phase, "executing");
    assert.equal(state.specs[0]?.state, "ready");
    const status = await run(project, "status", "add-theme");
    assert.match(status, /add-theme\s+executing\s+theme-toggle:ready/);
    const projectState = parse(await readFile(join(project, ".specflow", "state.yaml"), "utf8")) as { active_changes: Array<{ change_id: string; status: string; updated_at: string }> };
    assert.equal(projectState.active_changes.length, 1);
    assert.equal(projectState.active_changes[0]?.change_id, "add-theme");
    assert.equal(projectState.active_changes[0]?.status, "executing");
    assert.match(projectState.active_changes[0]?.updated_at ?? "", /^\d{4}-\d{2}-\d{2}T/);
    await run(project, "validate", "add-theme");
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("does not approve an unsubmitted plan", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "bad-plan");
    await assert.rejects(() => run(project, "approve", "bad-plan"), /Cannot approve change in phase planning/);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("runs an implementer and reviewer handoff through QA pass and archive", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "add-theme");
    await run(project, "add-spec", "add-theme", "theme-toggle", "Theme toggle");
    await run(project, "submit-plan", "add-theme");
    await run(project, "approve", "add-theme");

    const handoffDir = join(project, ".specflow", "changes", "add-theme", "handoffs");
    await run(project, "dispatch", "add-theme", "implementer", "--spec", "theme-toggle");
    const implementationTask = parse(await readFile(join(handoffDir, (await readdir(handoffDir))[0]!), "utf8")) as { task_id: string; lease_id: string };
    const implementationResult = join(project, "implementation-result.yaml");
    await writeFile(implementationResult, stringify({ task_id: implementationTask.task_id, lease_id: implementationTask.lease_id, outcome: "completed", evidence: { changed_files: ["src/theme.ts"], test_results: ["npm test: passed"] } }));
    await run(project, "import-result", "add-theme", implementationTask.task_id, implementationResult);

    await run(project, "dispatch", "add-theme", "reviewer", "--spec", "theme-toggle");
    const handoffs = await readdir(handoffDir);
    const reviewerFile = handoffs.find((file) => file !== `${implementationTask.task_id}.yaml` && file.endsWith(".yaml") && !file.endsWith(".result.yaml"));
    assert.ok(reviewerFile);
    const reviewerTask = parse(await readFile(join(handoffDir, reviewerFile), "utf8")) as { task_id: string; lease_id: string };
    await writeFile(join(project, ".specflow", "changes", "add-theme", "reviews", `${reviewerTask.task_id}.md`), "# QA Report\n\n## Verdict\n\n`pass`\n");
    const reviewerResult = join(project, "reviewer-result.yaml");
    await writeFile(reviewerResult, stringify({ task_id: reviewerTask.task_id, lease_id: reviewerTask.lease_id, outcome: "completed", verdict: "pass" }));
    await run(project, "import-result", "add-theme", reviewerTask.task_id, reviewerResult);

    const state = parse(await readFile(join(project, ".specflow", "changes", "add-theme", "state.yaml"), "utf8")) as { phase: string };
    assert.equal(state.phase, "awaiting_archive_approval");
    await writeFile(join(project, ".specflow", "changes", "add-theme", "specs", "theme-toggle.md"), "# Delta Spec: theme-toggle\n\n## ADDED Requirements\n\n### Requirement: Theme Selection\n\nThe system MUST allow theme selection.\n\n#### Scenario: Toggle\n\n- **GIVEN** a user\n- **WHEN** the user changes theme\n- **THEN** the preference is saved.\n");
    await assert.rejects(() => run(project, "validate", "add-theme"), /template placeholders/);
    await assert.rejects(() => run(project, "archive", "add-theme"), /template placeholders/);
    await writeFile(join(project, ".specflow", "changes", "add-theme", "test_report.md"), "# Test Report\n\n## Commands\n\n- npm test\n\n## Results\n\n- 5 passed\n");
    await writeFile(join(project, ".specflow", "changes", "add-theme", "specs", "theme-toggle.md"), "# Delta Spec: theme-toggle\n\n## Requirements\n\n### Requirement: Theme Selection\n\nThe system MUST allow theme selection.\n");
    await assert.rejects(() => run(project, "validate", "add-theme"), /no recognized Delta Spec requirements/);
    await assert.rejects(() => run(project, "archive", "add-theme"), /no recognized Delta Spec requirements/);
    await writeFile(join(project, ".specflow", "changes", "add-theme", "specs", "theme-toggle.md"), "# Delta Spec: theme-toggle\n\n## ADDED Requirements\n\n### Requirement: Theme Selection\n\nThe system MUST allow theme selection.\n\n#### Scenario: Toggle\n\n- **GIVEN** a user\n- **WHEN** the user changes theme\n- **THEN** the preference is saved.\n");
    await run(project, "archive", "add-theme");
    const history = await readdir(join(project, ".specflow", "history"));
    assert.equal(history.length, 1);
    const archiveDir = join(project, ".specflow", "history", history[0]!);
    const archived = await readFile(join(archiveDir, "sync_report.md"), "utf8");
    assert.match(archived, /ADDED Theme Selection/);
    const archivedState = parse(await readFile(join(archiveDir, "state.yaml"), "utf8")) as { phase: string; history: Array<{ event: string; detail?: string }> };
    assert.equal(archivedState.phase, "archived");
    const archiveEvent = archivedState.history.at(-1);
    assert.equal(archiveEvent?.event, "archive_completed");
    assert.equal(archiveEvent?.detail, "Merged 1 spec(s) into 1 System Spec domain(s): theme-toggle.");
    const projectState = parse(await readFile(join(project, ".specflow", "state.yaml"), "utf8")) as { active_changes: unknown[] };
    assert.deepEqual(projectState.active_changes, []);
    const systemSpec = await readFile(join(project, ".specflow", "system-specs", "theme-toggle.md"), "utf8");
    assert.match(systemSpec, /### Requirement: Theme Selection/);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("returns an allowed QA finding to a bounded repair loop", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "repair-flow");
    await run(project, "add-spec", "repair-flow", "feature", "Feature");
    await run(project, "submit-plan", "repair-flow");
    await run(project, "approve", "repair-flow");
    const handoffDir = join(project, ".specflow", "changes", "repair-flow", "handoffs");
    await run(project, "dispatch", "repair-flow", "implementer", "--spec", "feature");
    const implementationFile = (await readdir(handoffDir))[0]!;
    const implementationTask = parse(await readFile(join(handoffDir, implementationFile), "utf8")) as { task_id: string; lease_id: string };
    const prompt = await run(project, "prompt", "repair-flow", implementationTask.task_id);
    assert.match(prompt, /禁止创建 subagent/);
    assert.match(prompt, /先 grep -n 定位与 feature 相关的章节/);
    const implementationResult = join(project, "implementation-result.yaml");
    await writeFile(implementationResult, stringify({ task_id: implementationTask.task_id, lease_id: implementationTask.lease_id, outcome: "completed", evidence: { changed_files: ["src/feature.ts"], test_results: ["npm test: passed"] } }));
    await run(project, "import-result", "repair-flow", implementationTask.task_id, implementationResult);
    await run(project, "dispatch", "repair-flow", "reviewer", "--spec", "feature");
    const reviewerFile = (await readdir(handoffDir)).find((file) => file.startsWith("reviewer-") && file.endsWith(".yaml"));
    assert.ok(reviewerFile);
    const reviewerTask = parse(await readFile(join(handoffDir, reviewerFile), "utf8")) as { task_id: string; lease_id: string };
    const reviewerResult = join(project, "reviewer-result.yaml");
    await writeFile(reviewerResult, stringify({ task_id: reviewerTask.task_id, lease_id: reviewerTask.lease_id, outcome: "completed", verdict: "repair", category: "missing_test" }));
    // The copied template still lists every verdict, and a report must agree with its result.
    await assert.rejects(() => run(project, "import-result", "repair-flow", reviewerTask.task_id, reviewerResult), /exactly one of pass, repair or escalation \(found: pass, repair, escalation\)/);
    const reportPath = join(project, ".specflow", "changes", "repair-flow", "reviews", `${reviewerTask.task_id}.md`);
    await writeFile(reportPath, "# QA Report\n\n## Verdict\n\n`pass`\n");
    await assert.rejects(() => run(project, "import-result", "repair-flow", reviewerTask.task_id, reviewerResult), /QA report verdict pass does not match result verdict repair/);
    await writeFile(reportPath, "# QA Report\n\n## Verdict\n\n`repair`（缺少边界测试）\n\n## Findings\n\n- 不是 pass\n");
    await run(project, "import-result", "repair-flow", reviewerTask.task_id, reviewerResult);
    const state = parse(await readFile(join(project, ".specflow", "changes", "repair-flow", "state.yaml"), "utf8")) as { phase: string; specs: Array<{ state: string; qa_attempts: number }> };
    assert.equal(state.phase, "executing");
    assert.equal(state.specs[0]?.state, "repairing");
    assert.equal(state.specs[0]?.qa_attempts, 1);
    await run(project, "dispatch", "repair-flow", "implementer", "--spec", "feature");
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("prevents duplicate planner leases and reclaims expired leases", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "planner-flow");
    await run(project, "dispatch", "planner-flow", "planner");
    await assert.rejects(() => run(project, "dispatch", "planner-flow", "planner"), /Active lease/);
    const statePath = join(project, ".specflow", "changes", "planner-flow", "state.yaml");
    const state = parse(await readFile(statePath, "utf8")) as { leases: Array<{ expires_at: string }>; history: Array<{ event: string }> };
    state.leases[0]!.expires_at = new Date(0).toISOString();
    await writeFile(statePath, stringify(state));
    await run(project, "dispatch", "planner-flow", "planner");
    const refreshed = parse(await readFile(statePath, "utf8")) as { leases: unknown[]; history: Array<{ event: string }> };
    assert.equal(refreshed.leases.length, 1);
    assert.ok(refreshed.history.some((event) => event.event === "lease_expired"));
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("restores an implementable spec after its lease expires", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "expired-writer");
    await run(project, "add-spec", "expired-writer", "feature", "Feature");
    await run(project, "submit-plan", "expired-writer");
    await run(project, "approve", "expired-writer");
    await run(project, "dispatch", "expired-writer", "implementer", "--spec", "feature");
    const statePath = join(project, ".specflow", "changes", "expired-writer", "state.yaml");
    const state = parse(await readFile(statePath, "utf8")) as { leases: Array<{ expires_at: string }>; specs: Array<{ state: string }> };
    state.leases[0]!.expires_at = new Date(0).toISOString();
    await writeFile(statePath, stringify(state));
    await run(project, "dispatch", "expired-writer", "implementer", "--spec", "feature");
    const refreshed = parse(await readFile(statePath, "utf8")) as { leases: unknown[]; specs: Array<{ state: string }> };
    assert.equal(refreshed.leases.length, 1);
    assert.equal(refreshed.specs[0]?.state, "implementing");
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("gates visual changes on completed UX evidence", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "visual-change");
    const changeDir = join(project, ".specflow", "changes", "visual-change");
    await run(project, "add-spec", "visual-change", "screen", "Screen");
    await writeFile(join(changeDir, "proposal.md"), "# Proposal\n\n## Design Impact\n\n- 档位：visual\n- 证据路径：mockup/截图\n");
    await assert.rejects(() => run(project, "submit-plan", "visual-change"), /completed ux-design/);
    await writeFile(join(changeDir, "ux-design.md"), "# UX Design\n\n## Flow\n\nThe user can switch screens.\n");
    await writeFile(join(changeDir, "proposal.md"), "# Proposal\n\n## Design Impact\n\n- 档位：visual\n- 证据路径：`docs/mockup.png`、https://example.com/figma\n");
    await assert.rejects(() => run(project, "submit-plan", "visual-change"), /evidence docs\/mockup\.png does not exist/);
    await writeFile(join(project, "docs", "mockup.png"), "png");
    await run(project, "submit-plan", "visual-change");
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("scopes implementer paths per spec and passes completed design inputs", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    const configPath = join(project, ".specflow", "config.yaml");
    const config = parse(await readFile(configPath, "utf8")) as { execution: Record<string, unknown> };
    config.execution.implementer_paths = ["app/**", "e2e/**"];
    config.execution.sequential_specs = false;
    await writeFile(configPath, stringify(config));
    await run(project, "new", "scoped");
    const changeDir = join(project, ".specflow", "changes", "scoped");
    await run(project, "add-spec", "scoped", "backend", "Backend", "--path", "server/**", "--path", "Cargo.toml");
    await run(project, "add-spec", "scoped", "frontend", "Frontend");
    await writeFile(join(changeDir, "design.md"), "# Design\n\nUse a single store.\n");
    await run(project, "submit-plan", "scoped");
    await run(project, "approve", "scoped");

    const handoffDir = join(changeDir, "handoffs");
    await run(project, "dispatch", "scoped", "implementer", "--spec", "backend");
    await run(project, "dispatch", "scoped", "implementer", "--spec", "frontend");
    const tasks = await Promise.all((await readdir(handoffDir)).map(async (file) => parse(await readFile(join(handoffDir, file), "utf8")) as { target_spec: string; allowed_paths: string[]; inputs: string[] }));
    const backend = tasks.find((task) => task.target_spec === "backend");
    const frontend = tasks.find((task) => task.target_spec === "frontend");
    assert.deepEqual(backend?.allowed_paths, ["server/**", "Cargo.toml", ".specflow/changes/scoped/**"]);
    assert.deepEqual(frontend?.allowed_paths, ["app/**", "e2e/**", ".specflow/changes/scoped/**"]);
    assert.ok(backend?.inputs.includes("design.md"));
    assert.ok(!backend?.inputs.includes("ux-design.md"));
    const state = parse(await readFile(join(changeDir, "state.yaml"), "utf8")) as { specs: Array<{ id: string; paths?: string[] }> };
    assert.deepEqual(state.specs.find((spec) => spec.id === "backend")?.paths, ["server/**", "Cargo.toml"]);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("imports a result written at its canonical handoff path and states the result schema", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "canonical");
    await run(project, "add-spec", "canonical", "only", "Only");
    await run(project, "submit-plan", "canonical");
    await run(project, "approve", "canonical");
    const handoffDir = join(project, ".specflow", "changes", "canonical", "handoffs");
    await run(project, "dispatch", "canonical", "implementer", "--spec", "only");
    const task = parse(await readFile(join(handoffDir, (await readdir(handoffDir))[0]!), "utf8")) as { task_id: string; lease_id: string };
    const prompt = await run(project, "prompt", "canonical", task.task_id);
    assert.match(prompt, new RegExp(`lease_id: ${task.lease_id}`));
    assert.match(prompt, /evidence\.changed_files/);
    const canonical = join(handoffDir, `${task.task_id}.result.yaml`);
    await writeFile(canonical, stringify({ task_id: task.task_id, lease_id: task.lease_id, outcome: "completed", evidence: { changed_files: ["src/a.ts"], test_results: ["npm test: passed"] } }));
    await run(project, "import-result", "canonical", task.task_id, canonical);
    const state = parse(await readFile(join(project, ".specflow", "changes", "canonical", "state.yaml"), "utf8")) as { phase: string; specs: Array<{ state: string }> };
    assert.deepEqual([state.phase, state.specs[0]?.state], ["executing", "reviewing"]);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("dispatches a bounded read-only subagent without changing the main flow", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "research-flow");
    await run(project, "dispatch-subagent", "research-flow", "codebase_researcher", "--task", "inspect the existing architecture");
    const handoffDir = join(project, ".specflow", "changes", "research-flow", "handoffs");
    const handoffFile = (await readdir(handoffDir)).find((file) => file.startsWith("subagent-") && file.endsWith(".yaml"));
    assert.ok(handoffFile);
    const task = parse(await readFile(join(handoffDir, handoffFile), "utf8")) as { task_id: string; lease_id: string; allowed_paths: string[]; subagents: string };
    assert.deepEqual(task.allowed_paths, []);
    assert.equal(task.subagents, "orchestrator_only");
    const result = join(project, "subagent-result.yaml");
    await writeFile(result, stringify({ task_id: task.task_id, lease_id: task.lease_id, outcome: "completed", summary: "architecture inspected" }));
    await run(project, "import-result", "research-flow", task.task_id, result);
    const state = parse(await readFile(join(project, ".specflow", "changes", "research-flow", "state.yaml"), "utf8")) as { phase: string; leases: unknown[]; history: Array<{ event: string }> };
    assert.equal(state.phase, "planning");
    assert.equal(state.leases.length, 0);
    assert.ok(state.history.some((event) => event.event === "subagent_completed"));
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("applies label route overrides", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    const configPath = join(project, ".specflow", "config.yaml");
    const config = parse(await readFile(configPath, "utf8")) as any;
    config.agents.security = { adapter: "codex" };
    await writeFile(configPath, stringify(config));
    await assert.rejects(() => run(project, "status"), /agents\.security\.adapter must be one of manual, hc \(got codex\)/);
    config.agents.security = { adapter: "manual" };
    config.routing.overrides = [{ role: "planner", label: "security", route: "security" }];
    config.execution.max_parallel_workers = 1;
    config.execution.sequential_specs = false;
    await writeFile(configPath, stringify(config));
    await run(project, "new", "security-flow", "--label", "security");
    await run(project, "add-spec", "security-flow", "first", "First");
    await run(project, "add-spec", "security-flow", "second", "Second");
    await run(project, "dispatch", "security-flow", "planner");
    const handoffDir = join(project, ".specflow", "changes", "security-flow", "handoffs");
    const plannerFile = (await readdir(handoffDir)).find((file) => file.startsWith("planner-") && file.endsWith(".yaml"));
    assert.ok(plannerFile);
    const planner = parse(await readFile(join(handoffDir, plannerFile), "utf8")) as { adapter: string };
    assert.equal(planner.adapter, "manual");
    const state = parse(await readFile(join(project, ".specflow", "changes", "security-flow", "state.yaml"), "utf8")) as { history: Array<{ event: string; detail?: string }> };
    assert.match(state.history.find((event) => event.event === "task_dispatched")?.detail ?? "", /:route=security$/);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("holds a spec whose implementer needs a decision, and resolve resumes it for redispatch", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "decide");
    await run(project, "add-spec", "decide", "only", "Only");
    await run(project, "submit-plan", "decide");
    await run(project, "approve", "decide");
    const changeDir = join(project, ".specflow", "changes", "decide");
    const handoffDir = join(changeDir, "handoffs");
    await run(project, "dispatch", "decide", "implementer", "--spec", "only");
    const task = parse(await readFile(join(handoffDir, (await readdir(handoffDir))[0]!), "utf8")) as { task_id: string; lease_id: string };
    const result = join(project, "result.yaml");
    await writeFile(result, stringify({ task_id: task.task_id, lease_id: task.lease_id, outcome: "needs_decision", summary: "token conflict" }));
    await run(project, "import-result", "decide", task.task_id, result);
    let state = parse(await readFile(join(changeDir, "state.yaml"), "utf8")) as { phase: string; hold?: unknown; leases: unknown[]; specs: Array<{ state: string; resume_state?: string }> };
    assert.deepEqual([state.phase, state.hold, state.leases.length], ["executing", undefined, 0]);
    assert.deepEqual([state.specs[0]?.state, state.specs[0]?.resume_state], ["decision_required", "ready"]);
    await assert.rejects(() => run(project, "dispatch", "decide", "implementer", "--spec", "only"), /not ready for implementation \(decision_required\)/);
    await run(project, "resolve", "decide", "previous", "--reason", "use darker token");
    state = parse(await readFile(join(changeDir, "state.yaml"), "utf8")) as { phase: string; hold?: unknown; leases: unknown[]; specs: Array<{ state: string; resume_state?: string }> };
    assert.deepEqual([state.specs[0]?.state, state.specs[0]?.resume_state], ["ready", undefined]);
    await run(project, "dispatch", "decide", "implementer", "--spec", "only");
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("resolve to repairing returns a reviewer-escalated spec to the implementer", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "escalate");
    await run(project, "add-spec", "escalate", "only", "Only");
    await run(project, "submit-plan", "escalate");
    await run(project, "approve", "escalate");
    const changeDir = join(project, ".specflow", "changes", "escalate");
    const handoffDir = join(changeDir, "handoffs");
    await run(project, "dispatch", "escalate", "implementer", "--spec", "only");
    const impl = parse(await readFile(join(handoffDir, (await readdir(handoffDir))[0]!), "utf8")) as { task_id: string; lease_id: string };
    const implResult = join(project, "impl.yaml");
    await writeFile(implResult, stringify({ task_id: impl.task_id, lease_id: impl.lease_id, outcome: "completed", evidence: { changed_files: ["src/a.ts"], test_results: ["ok"] } }));
    await run(project, "import-result", "escalate", impl.task_id, implResult);
    await run(project, "dispatch", "escalate", "reviewer", "--spec", "only");
    const reviewerFile = (await readdir(handoffDir)).find((file) => file.startsWith("reviewer-") && !file.endsWith(".result.yaml"))!;
    const review = parse(await readFile(join(handoffDir, reviewerFile), "utf8")) as { task_id: string; lease_id: string };
    await writeFile(join(changeDir, "reviews", `${review.task_id}.md`), "# QA Report\n\n## Verdict\n\n`escalation`\n");
    const reviewResult = join(project, "review.yaml");
    await writeFile(reviewResult, stringify({ task_id: review.task_id, lease_id: review.lease_id, outcome: "completed", verdict: "escalation", category: "permission_insufficient" }));
    await run(project, "import-result", "escalate", review.task_id, reviewResult);
    await run(project, "resolve", "escalate", "repairing", "--reason", "remove out-of-scope guard");
    const state = parse(await readFile(join(changeDir, "state.yaml"), "utf8")) as { phase: string; specs: Array<{ state: string }> };
    assert.equal(state.phase, "executing");
    assert.equal(state.specs[0]?.state, "repairing");
    await run(project, "dispatch", "escalate", "implementer", "--spec", "only");
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("add-path widens a spec scope with an audit record before the next dispatch", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "widen");
    await run(project, "add-spec", "widen", "only", "Only", "--path", "src/a.ts");
    await run(project, "submit-plan", "widen");
    await run(project, "approve", "widen");
    await assert.rejects(() => run(project, "add-path", "widen", "only", "--path", "src/b.ts", "--reason", "gap"), /--confirm/);
    await run(project, "add-path", "widen", "only", "--path", "src/b.ts", "--reason", "planning gap", "--confirm");
    const changeDir = join(project, ".specflow", "changes", "widen");
    const state = parse(await readFile(join(changeDir, "state.yaml"), "utf8")) as { specs: Array<{ paths: string[] }>; history: Array<{ event: string }> };
    assert.deepEqual(state.specs[0]?.paths, ["src/a.ts", "src/b.ts"]);
    assert.ok(state.history.some((entry) => entry.event === "spec_paths_added"));
    await run(project, "dispatch", "widen", "implementer", "--spec", "only");
    const handoffDir = join(changeDir, "handoffs");
    const task = parse(await readFile(join(handoffDir, (await readdir(handoffDir))[0]!), "utf8")) as { allowed_paths: string[] };
    assert.ok(task.allowed_paths.includes("src/b.ts"));
    // Widening during a running task also widens that task, so its result can be imported.
    assert.match(await run(project, "add-path", "widen", "only", "--path", "src/c.ts", "--reason", "late", "--confirm"), /and its running task/);
    const widened = parse(await readFile(join(handoffDir, (await readdir(handoffDir))[0]!), "utf8")) as { allowed_paths: string[] };
    assert.deepEqual(widened.allowed_paths, ["src/a.ts", "src/b.ts", ".specflow/changes/widen/**", "src/c.ts"]);

    // A spec on the default scope keeps that default when widened.
    const configPath = join(project, ".specflow", "config.yaml");
    await writeFile(configPath, (await readFile(configPath, "utf8")).replace("max_active_changes: 1", "max_active_changes: 2"));
    await run(project, "new", "defaults");
    await run(project, "add-spec", "defaults", "plain", "Plain");
    await run(project, "add-path", "defaults", "plain", "--path", "Cargo.lock", "--reason", "lockfile", "--confirm");
    const defaults = parse(await readFile(join(project, ".specflow", "changes", "defaults", "state.yaml"), "utf8")) as { specs: Array<{ paths: string[] }> };
    assert.deepEqual(defaults.specs[0]?.paths, ["src/**", "tests/**", "Cargo.lock"]);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("migrates a legacy change-level decision and releases a spec left implementing without a lease", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "legacy");
    await run(project, "add-spec", "legacy", "only", "Only");
    await run(project, "submit-plan", "legacy");
    await run(project, "approve", "legacy");
    const statePath = join(project, ".specflow", "changes", "legacy", "state.yaml");
    const legacy = parse(await readFile(statePath, "utf8")) as Record<string, unknown> & { specs: Array<{ state: string }> };
    delete legacy.phase;
    legacy.state = "decision_required";
    legacy.resume_state = "implementing";
    legacy.specs[0]!.state = "implementing";
    legacy.history = [...(legacy.history as unknown[]), { at: new Date().toISOString(), event: "decision_required", detail: "token conflict" }];
    await writeFile(statePath, stringify(legacy));
    assert.match(await run(project, "status", "legacy"), /^legacy {2}executing \[decision_required\] {2}only:implementing$/m);
    assert.match(await run(project, "next", "legacy"), /\[human\] Change is decision_required: token conflict/);
    await assert.rejects(() => run(project, "dispatch", "legacy", "implementer", "--spec", "only"), /while legacy is decision_required/);
    await run(project, "resolve", "legacy", "previous", "--reason", "decided");
    const state = parse(await readFile(statePath, "utf8")) as Record<string, unknown> & { specs: Array<{ state: string }> };
    assert.deepEqual([state.phase, state.hold, state.state, state.resume_state], ["executing", undefined, undefined, undefined]);
    assert.equal(state.specs[0]?.state, "ready");
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("imports a matching result after its lease expires", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "late-result");
    await run(project, "add-spec", "late-result", "runtime", "Runtime");
    await run(project, "submit-plan", "late-result");
    await run(project, "approve", "late-result");
    await run(project, "dispatch", "late-result", "implementer", "--spec", "runtime");

    const changeDir = join(project, ".specflow", "changes", "late-result");
    const statePath = join(changeDir, "state.yaml");
    const handoffFile = (await readdir(join(changeDir, "handoffs"))).find((file) => file.startsWith("implementer-") && file.endsWith(".yaml"));
    assert.ok(handoffFile);
    const task = parse(await readFile(join(changeDir, "handoffs", handoffFile), "utf8")) as { task_id: string; lease_id: string };
    const state = parse(await readFile(statePath, "utf8")) as any;
    state.leases[0].expires_at = "2000-01-01T00:00:00.000Z";
    await writeFile(statePath, stringify(state));
    const resultPath = join(project, "late-result.yaml");
    await writeFile(resultPath, stringify({ task_id: task.task_id, lease_id: task.lease_id, outcome: "completed", evidence: { changed_files: ["src/runtime.ts"], test_results: ["npm test: passed"] } }));

    await run(project, "import-result", "late-result", task.task_id, resultPath);
    const imported = parse(await readFile(statePath, "utf8")) as { phase: string; specs: Array<{ state: string }>; leases: unknown[]; history: Array<{ event: string }> };
    assert.deepEqual([imported.phase, imported.specs[0]?.state], ["executing", "reviewing"]);
    assert.equal(imported.leases.length, 0);
    assert.ok(imported.history.some((event) => event.event === "late_result_imported"));
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("rejects an expired result after replacement work starts", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "replaced-result");
    await run(project, "add-spec", "replaced-result", "runtime", "Runtime");
    await run(project, "submit-plan", "replaced-result");
    await run(project, "approve", "replaced-result");
    await run(project, "dispatch", "replaced-result", "implementer", "--spec", "runtime");

    const changeDir = join(project, ".specflow", "changes", "replaced-result");
    const statePath = join(changeDir, "state.yaml");
    const handoffDir = join(changeDir, "handoffs");
    const oldFile = (await readdir(handoffDir)).find((file) => file.startsWith("implementer-") && file.endsWith(".yaml"));
    assert.ok(oldFile);
    const oldTask = parse(await readFile(join(handoffDir, oldFile), "utf8")) as { task_id: string; lease_id: string };
    const state = parse(await readFile(statePath, "utf8")) as any;
    state.leases[0].expires_at = "2000-01-01T00:00:00.000Z";
    await writeFile(statePath, stringify(state));
    await run(project, "dispatch", "replaced-result", "implementer", "--spec", "runtime");
    const resultPath = join(project, "stale-result.yaml");
    await writeFile(resultPath, stringify({ task_id: oldTask.task_id, lease_id: oldTask.lease_id, outcome: "completed", evidence: { changed_files: ["src/runtime.ts"], test_results: ["npm test: passed"] } }));

    await assert.rejects(() => run(project, "import-result", "replaced-result", oldTask.task_id, resultPath), /Lease is no longer active/);
    const current = parse(await readFile(statePath, "utf8")) as { leases: Array<{ task_id: string }> };
    assert.equal(current.leases.length, 1);
    assert.notEqual(current.leases[0]?.task_id, oldTask.task_id);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("reopens one passed spec with audit history, guards, and a new QA cycle", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "reopen-flow");
    const dir = join(project, ".specflow", "changes", "reopen-flow");
    for (const name of ["first", "second"]) {
      await run(project, "add-spec", "reopen-flow", name, name);
      await writeFile(join(dir, "specs", `${name}.md`), `# Delta Spec: ${name}\n\n## ADDED Requirements\n\n### Requirement: ${name}\n\nThe system MUST support ${name}.\n`);
      await writeFile(join(dir, "reviews", `${name}-old.md`), "# QA Report\n\npass\n");
    }
    await run(project, "submit-plan", "reopen-flow");
    await run(project, "approve", "reopen-flow");
    const statePath = join(dir, "state.yaml");
    const indexPath = join(project, ".specflow", "state.yaml");
    const state = parse(await readFile(statePath, "utf8")) as {
      phase: string; updated_at: string; leases: unknown[];
      specs: Array<{ id: string; state: string; qa_attempts: number; qa_report?: string | null; updated_at?: string }>;
      history: Array<{ event: string; detail?: string }>;
    };
    state.phase = "awaiting_archive_approval";
    for (const spec of state.specs) {
      spec.state = "qa_passed";
      spec.qa_report = `reviews/${spec.id}-old.md`;
      spec.qa_attempts = spec.id === "first" ? 2 : 1;
    }
    await writeFile(statePath, stringify(state));
    const unchanged = async (args: string[], error: RegExp) => {
      const before = await readFile(statePath);
      const indexBefore = await readFile(indexPath);
      const filesBefore = await readdir(join(dir, "reviews"));
      await assert.rejects(() => run(project, "reopen-qa", "reopen-flow", ...args), error);
      assert.deepEqual(await readFile(statePath), before);
      assert.deepEqual(await readFile(indexPath), indexBefore);
      assert.deepEqual(await readdir(join(dir, "reviews")), filesBefore);
    };
    await unchanged(["--spec", "first", "--reason", "new defect"], /--confirm/);
    await unchanged(["--spec", "first", "--reason", "  ", "--confirm"], /nonempty --reason/);
    await unchanged(["--spec", "first", "--reason", "--confirm"], /nonempty --reason/);
    await unchanged(["--reason", "defect", "--confirm"], /requires --spec/);
    await unchanged(["--spec", "missing", "--reason", "defect", "--confirm"], /Unknown spec/);
    state.specs[0]!.state = "reviewing";
    await writeFile(statePath, stringify(state));
    await unchanged(["--spec", "first", "--reason", "defect", "--confirm"], /state reviewing/);
    state.specs[0]!.state = "qa_passed";
    state.leases = [{ id: "active" }];
    await writeFile(statePath, stringify(state));
    await unchanged(["--spec", "first", "--reason", "defect", "--confirm"], /leases are active/);
    state.leases = [];
    state.phase = "executing";
    await writeFile(statePath, stringify(state));
    await unchanged(["--spec", "first", "--reason", "defect", "--confirm"], /phase executing/);
    state.phase = "awaiting_archive_approval";
    await writeFile(statePath, stringify(state));

    await run(project, "reopen-qa", "reopen-flow", "--spec", "first", "--reason", "  regression found  ", "--confirm");
    const reopened = parse(await readFile(statePath, "utf8")) as typeof state;
    assert.equal(reopened.phase, "executing");
    assert.notEqual(reopened.updated_at, state.updated_at);
    assert.equal(reopened.specs[0]?.state, "repairing");
    assert.match(reopened.specs[0]?.updated_at ?? "", /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(reopened.specs[0]?.qa_attempts, 2);
    assert.equal(reopened.specs[0]?.qa_report, null);
    assert.deepEqual(reopened.specs[1], state.specs[1]);
    assert.equal(await readFile(join(dir, "reviews", "first-old.md"), "utf8"), "# QA Report\n\npass\n");
    assert.deepEqual(JSON.parse(reopened.history.at(-1)?.detail ?? ""), { spec: "first", reason: "regression found", previous_qa_report: "reviews/first-old.md" });
    assert.equal(reopened.history.at(-1)?.event, "qa_reopened");
    assert.deepEqual(reopened.history.slice(0, -1), state.history);
    const index = parse(await readFile(indexPath, "utf8")) as { active_changes: Array<{ status: string }> };
    assert.equal(index.active_changes[0]?.status, "executing");
    await run(project, "validate", "reopen-flow");
    await assert.rejects(() => run(project, "archive", "reopen-flow"), /Cannot archive change in phase executing/);
    await unchanged(["--spec", "first", "--reason", "again", "--confirm"], /phase executing/);

    await run(project, "dispatch", "reopen-flow", "implementer", "--spec", "first");
    const handoffDir = join(dir, "handoffs");
    const implementationFile = (await readdir(handoffDir)).find((file) => file.startsWith("implementer-") && file.endsWith(".yaml"));
    assert.ok(implementationFile);
    const implementation = parse(await readFile(join(handoffDir, implementationFile), "utf8")) as { task_id: string; lease_id: string };
    const resultPath = join(project, "result.yaml");
    await writeFile(resultPath, stringify({ task_id: implementation.task_id, lease_id: implementation.lease_id, outcome: "completed", evidence: { changed_files: ["src/first.ts"], test_results: ["npm test: passed"] } }));
    await run(project, "import-result", "reopen-flow", implementation.task_id, resultPath);
    await run(project, "dispatch", "reopen-flow", "reviewer", "--spec", "first");
    const reviewerFile = (await readdir(handoffDir)).find((file) => file.startsWith("reviewer-") && file.endsWith(".yaml"));
    assert.ok(reviewerFile);
    const reviewer = parse(await readFile(join(handoffDir, reviewerFile), "utf8")) as { task_id: string; lease_id: string };
    await writeFile(join(dir, "reviews", `${reviewer.task_id}.md`), "# QA Report\n\n## Verdict\n\n`pass`\n");
    await writeFile(resultPath, stringify({ task_id: reviewer.task_id, lease_id: reviewer.lease_id, outcome: "completed", verdict: "pass" }));
    await run(project, "import-result", "reopen-flow", reviewer.task_id, resultPath);
    const finished = parse(await readFile(statePath, "utf8")) as typeof state;
    assert.equal(finished.phase, "awaiting_archive_approval");
    assert.equal(finished.specs[0]?.qa_report, `reviews/${reviewer.task_id}.md`);
    assert.equal(finished.specs[0]?.qa_attempts, 2);
    assert.deepEqual(finished.specs[1], state.specs[1]);
    await writeFile(join(dir, "test_report.md"), "# Test Report\n\n## Commands\n\n- npm test\n\n## Results\n\n- passed\n");
    await run(project, "validate", "reopen-flow");
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

interface NextResult { change_id: string; phase: string; status: string; actions: Array<{ kind: string; command?: string; spec_id?: string; task_id?: string; detail: string }> }

async function next(project: string, changeId: string): Promise<NextResult> {
  return JSON.parse(await run(project, "next", changeId, "--json")) as NextResult;
}

test("next walks the operator through plan, dispatch, wait, review and archive", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "flow");
    let result = await next(project, "flow");
    assert.equal(result.actions[0]?.command, "specflow dispatch flow planner");
    await run(project, "add-spec", "flow", "core", "Core");
    await run(project, "add-spec", "flow", "ui", "UI", "--depends-on", "core");
    assert.equal((await next(project, "flow")).actions[0]?.command, "specflow submit-plan flow");
    await run(project, "submit-plan", "flow");
    result = await next(project, "flow");
    assert.deepEqual(result.actions.map((action) => [action.kind, action.command]), [["human", "specflow approve flow"]]);
    await run(project, "approve", "flow");
    assert.equal((await next(project, "flow")).actions[0]?.command, "specflow dispatch flow implementer --spec core");

    const changeDir = join(project, ".specflow", "changes", "flow");
    const handoffDir = join(changeDir, "handoffs");
    await run(project, "dispatch", "flow", "implementer", "--spec", "core");
    const task = parse(await readFile(join(handoffDir, (await readdir(handoffDir))[0]!), "utf8")) as { task_id: string; lease_id: string };
    result = await next(project, "flow");
    assert.deepEqual(result.actions.map((action) => [action.kind, action.task_id]), [["wait", task.task_id]]);
    await writeFile(join(handoffDir, `${task.task_id}.result.yaml`), stringify({ task_id: task.task_id, lease_id: task.lease_id, outcome: "completed", evidence: { changed_files: ["src/core.ts"], test_results: ["npm test: passed"] } }));
    await run(project, "import-result", "flow", task.task_id, join(handoffDir, `${task.task_id}.result.yaml`));
    assert.equal((await next(project, "flow")).actions[0]?.command, "specflow dispatch flow reviewer --spec core");

    const brief = await run(project, "brief", "flow");
    assert.match(brief, /# flow\s+phase: executing/);
    assert.match(brief, /Specs \(0\/2 qa_passed\)/);
    assert.match(brief, /ui\s+todo\s+deps: core/);
    assert.match(brief, /implementation_completed\s+core/);
    assert.match(brief, /\$ specflow dispatch flow reviewer --spec core/);

    const state = parse(await readFile(join(changeDir, "state.yaml"), "utf8")) as { phase: string; specs: Array<{ state: string }> };
    for (const spec of state.specs) spec.state = "qa_passed";
    state.phase = "awaiting_archive_approval";
    await writeFile(join(changeDir, "state.yaml"), stringify(state));
    result = await next(project, "flow");
    assert.deepEqual(result.actions.map((action) => [action.kind, action.command]), [["operator", "specflow validate flow"], ["human", "specflow archive flow"]]);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("next and brief are read-only and report expired leases as the next dispatch would see them", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "late");
    await run(project, "add-spec", "late", "feature", "Feature");
    await run(project, "submit-plan", "late");
    await run(project, "approve", "late");
    await run(project, "dispatch", "late", "implementer", "--spec", "feature");
    const statePath = join(project, ".specflow", "changes", "late", "state.yaml");
    const state = parse(await readFile(statePath, "utf8")) as { leases: Array<{ expires_at: string; task_id: string }> };
    state.leases[0]!.expires_at = new Date(Date.now() - 5 * 60_000).toISOString();
    await writeFile(statePath, stringify(state));
    const before = await readFile(statePath, "utf8");
    const indexBefore = await readFile(join(project, ".specflow", "state.yaml"), "utf8");

    const result = await next(project, "late");
    assert.equal(result.phase, "executing");
    assert.deepEqual(result.actions.map((action) => action.kind), ["operator", "dispatch"]);
    assert.equal(result.actions[0]?.task_id, state.leases[0]!.task_id);
    assert.match(result.actions[0]?.detail ?? "", /expired 5m ago/);
    assert.equal(result.actions[1]?.command, "specflow dispatch late implementer --spec feature");
    const brief = await run(project, "brief", "late", "--events", "2");
    assert.match(brief, /EXPIRED 5m ago/);
    assert.match(brief, /Recent events \(last 2 of \d+\)/);

    assert.equal(await readFile(statePath, "utf8"), before);
    assert.equal(await readFile(join(project, ".specflow", "state.yaml"), "utf8"), indexBefore);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("next surfaces the pending human decision and respects max_parallel_workers", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    const configPath = join(project, ".specflow", "config.yaml");
    const config = parse(await readFile(configPath, "utf8")) as { execution: { max_parallel_workers?: number; sequential_specs?: boolean } };
    config.execution.max_parallel_workers = 1;
    config.execution.sequential_specs = false;
    await writeFile(configPath, stringify(config));
    await run(project, "new", "pair");
    await run(project, "add-spec", "pair", "a", "A");
    await run(project, "add-spec", "pair", "b", "B");
    await run(project, "submit-plan", "pair");
    await run(project, "approve", "pair");
    let result = await next(project, "pair");
    assert.deepEqual(result.actions.map((action) => action.kind), ["dispatch", "wait"]);
    assert.match(result.actions[1]?.detail ?? "", /1 more dispatch.*max_parallel_workers: 1/);

    const handoffDir = join(project, ".specflow", "changes", "pair", "handoffs");
    await run(project, "dispatch", "pair", "implementer", "--spec", "a");
    const task = parse(await readFile(join(handoffDir, (await readdir(handoffDir))[0]!), "utf8")) as { task_id: string; lease_id: string };
    const resultPath = join(project, "result.yaml");
    await writeFile(resultPath, stringify({ task_id: task.task_id, lease_id: task.lease_id, outcome: "needs_decision", summary: "token conflict" }));
    await run(project, "import-result", "pair", task.task_id, resultPath);
    result = await next(project, "pair");
    assert.equal(result.status, "executing [a:decision_required]");
    assert.equal(result.actions[0]?.kind, "human");
    assert.match(result.actions[0]?.detail ?? "", /Spec a is decision_required \(token conflict\); previous resumes ready/);
    assert.match(result.actions[0]?.command ?? "", /^specflow resolve pair --spec a /);
    // The hold is a's alone: the independent spec b can proceed in the freed worker slot.
    assert.deepEqual([result.actions[1]?.kind, result.actions[1]?.spec_id], ["dispatch", "b"]);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("rejects the removed herdr adapter and its config section", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    const configPath = join(project, ".specflow", "config.yaml");
    const config = parse(await readFile(configPath, "utf8")) as any;
    assert.equal(config.herdr, undefined);
    await writeFile(configPath, stringify({ ...config, herdr: { kind: { implementer: "claude" } } }));
    await assert.rejects(() => run(project, "status"), /herdr adapter was removed/);
    await writeFile(configPath, stringify({ ...config, agents: { ...config.agents, implementer: { adapter: "herdr" } } }));
    await assert.rejects(() => run(project, "status"), /agents\.implementer\.adapter must be one of manual, hc \(got herdr\)/);
    await writeFile(configPath, stringify({ ...config, routing: { ...config.routing, reviewer: "cursor" } }));
    await assert.rejects(() => run(project, "status"), /Route cursor is neither an agents entry nor an adapter/);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

async function fakeHc(project: string, script: string): Promise<{ env: NodeJS.ProcessEnv; calls: () => Promise<string[][]> }> {
  const bin = join(project, "fake-bin");
  const log = join(project, "hc-calls.jsonl");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "hc"), `#!/usr/bin/env node\nconst fs = require("fs");\nconst args = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");\n${script}\n`);
  await chmod(join(bin, "hc"), 0o755);
  return {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    calls: async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]),
  };
}

async function runEnv(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<string> {
  const { stdout } = await execFile(process.execPath, [cli, ...args], { cwd, env });
  return stdout;
}

async function hcProject(changeId: string): Promise<string> {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  await run(process.cwd(), "init", project);
  const configPath = join(project, ".specflow", "config.yaml");
  const config = parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
  config.agents = { implementer: { adapter: "hc" }, reviewer: { adapter: "hc" } };
  config.routing = { planner: "manual", implementer: "implementer", reviewer: "reviewer" };
  config.hc = {
    args: { implementer: ["--model", "claude-sonnet-5-5"] },
    spec_args: { hard: { implementer: ["--model", "claude-opus-5-5"] } },
    inherit_env: ["SF_TEST_PROXY", "SF_TEST_UNSET"],
    labels: { space: "demo" },
    prompt_append: { all: "先读 CLAUDE.md。", reviewer: "只读审查。" },
  };
  await writeFile(configPath, stringify(config));
  await run(project, "new", changeId);
  await run(project, "add-spec", changeId, "hard", "Hard slice");
  await run(project, "submit-plan", changeId);
  await run(project, "approve", changeId);
  return project;
}

test("hc adapter launches a labelled worker with per-spec args, forwarded env and a report address", async () => {
  const project = await hcProject("hc-flow");
  try {
    const hc = await fakeHc(project, `
if (args[0] === "run") console.log(JSON.stringify({ address: "t9", name: args[args.indexOf("--name") + 1], state: "live" }));
else if (args[0] === "get") console.log(JSON.stringify({ address: "t9", state: "live", status: "blocked" }));
else console.log("{}");`);
    const env: NodeJS.ProcessEnv = { ...hc.env, HC_TERMINAL_ID: "t5x", SF_TEST_PROXY: "http://proxy:1" };
    delete env.SF_TEST_UNSET;
    const output = await runEnv(project, env, "dispatch", "hc-flow", "implementer", "--spec", "hard");
    assert.match(output, /worker: impl-hard-\w{5} \(t9, working\)/);

    const [launch] = await hc.calls();
    assert.equal(launch?.[0], "run");
    assert.ok(launch?.includes("--outlive-parent"));
    assert.ok(launch?.includes("specflow.spec=hard"));
    assert.ok(launch?.includes("space=demo"));
    const argv = launch!.slice(launch!.indexOf("--") + 1);
    assert.deepEqual(argv.slice(0, 5), ["env", "SF_TEST_PROXY=http://proxy:1", "claude", "--model", "claude-opus-5-5"]);
    assert.equal(argv.length, 6);
    assert.match(argv[5]!, /^你正在执行 SpecFlow 工作单。角色：implementer/);
    assert.match(argv[5]!, /先读 CLAUDE\.md。/);
    assert.doesNotMatch(argv[5]!, /只读审查/);
    assert.match(argv[5]!, /hc send t5x /);

    const handoffDir = join(project, ".specflow", "changes", "hc-flow", "handoffs");
    const taskFile = (await readdir(handoffDir))[0]!;
    const task = parse(await readFile(join(handoffDir, taskFile), "utf8")) as { task_id: string; runtime: { provider: string; address: string; report_to: string } };
    assert.deepEqual([task.runtime.provider, task.runtime.address, task.runtime.report_to], ["hc", "t9", "t5x"]);
    assert.ok(launch?.includes(`specflow.task=${task.task_id}`));
    assert.match(await runEnv(project, env, "brief", "hc-flow"), /worker: impl-hard-\w{5} \(t9, working\)/);

    await assert.rejects(() => runEnv(project, env, "approve-agent", "hc-flow", task.task_id), /--confirm/);
    assert.match(await runEnv(project, env, "monitor", "hc-flow", task.task_id), /t9\): blocked/);
    await runEnv(project, env, "approve-agent", "hc-flow", task.task_id, "--key", "enter", "--confirm");
    const calls = await hc.calls();
    assert.deepEqual(calls.at(-1), ["keys", "t9", "enter", "--json"]);
    const state = parse(await readFile(join(project, ".specflow", "changes", "hc-flow", "state.yaml"), "utf8")) as { history: Array<{ event: string; detail?: string }> };
    assert.match(state.history.find((event) => event.event === "hc_worker_started")?.detail ?? "", /claude --model claude-opus-5-5 -> t5x$/);
    assert.ok(state.history.some((event) => event.event === "hc_permission_approved"));
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("hc adapter refuses to answer a worker that is not blocked, and dispatches nothing when launch fails unless fallback is allowed", async () => {
  const project = await hcProject("hc-fallback");
  try {
    const failing = await fakeHc(project, `process.stderr.write("hc: core is not running\\n"); process.exit(1);`);
    const statePath = join(project, ".specflow", "changes", "hc-fallback", "state.yaml");
    const handoffDir = join(project, ".specflow", "changes", "hc-fallback", "handoffs");
    await assert.rejects(() => runEnv(project, failing.env, "dispatch", "hc-fallback", "implementer", "--spec", "hard"), /hc launch failed: hc: core is not running\nNothing was dispatched/);
    const untouched = parse(await readFile(statePath, "utf8")) as { phase: string; specs: Array<{ state: string }>; leases: unknown[] };
    assert.deepEqual([untouched.specs[0]?.state, untouched.leases.length], ["ready", 0]);
    assert.deepEqual(await readdir(handoffDir), []);

    const output = await runEnv(project, failing.env, "dispatch", "hc-fallback", "implementer", "--spec", "hard", "--allow-fallback");
    assert.match(output, /Manual handoff: specflow prompt hc-fallback /);
    const state = parse(await readFile(statePath, "utf8")) as { specs: Array<{ state: string }>; leases: unknown[]; history: Array<{ event: string; detail?: string }> };
    assert.equal(state.specs[0]?.state, "implementing");
    assert.equal(state.leases.length, 1);
    assert.match(state.history.find((event) => event.event === "adapter_fallback")?.detail ?? "", /hc launch failed: hc: core is not running/);

    const taskPath = join(handoffDir, (await readdir(handoffDir))[0]!);
    const task = parse(await readFile(taskPath, "utf8")) as Record<string, unknown> & { task_id: string };
    task.runtime = { provider: "hc", address: "t9", name: "impl-hard-x", state: "working", command: ["claude"] };
    await writeFile(taskPath, stringify(task));
    const working = await fakeHc(project, `console.log(JSON.stringify({ address: "t9", state: "live", status: "working" }));`);
    await assert.rejects(() => runEnv(project, working.env, "approve-agent", "hc-fallback", task.task_id, "--confirm"), /not currently blocked \(working\)/);
    assert.ok(!(await working.calls()).some((call) => call[0] === "keys"));
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("rejects hc labels that would overwrite the runtime's own labels", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    const configPath = join(project, ".specflow", "config.yaml");
    const config = parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
    config.hc = { labels: { "specflow.task": "forged" } };
    await writeFile(configPath, stringify(config));
    await assert.rejects(() => run(project, "status"), /reserved specflow\. prefix/);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFile("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });
  return stdout;
}

async function writeIn(project: string, path: string, content: string): Promise<void> {
  await mkdir(join(project, path, ".."), { recursive: true });
  await writeFile(join(project, path), content);
}

async function taskOf(project: string, changeId: string, prefix: string): Promise<{ task_id: string; lease_id: string; allowed_paths: string[] }> {
  const dir = join(project, ".specflow", "changes", changeId, "handoffs");
  const files = (await readdir(dir)).filter((file) => file.startsWith(prefix) && !file.endsWith(".result.yaml")).sort();
  return parse(await readFile(join(dir, files.at(-1)!), "utf8"));
}

test("an upgrade of the vendored runtime during a task is not the task's write; an edit of it is", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  const manifest = (files: Record<string, string>) => Object.entries(files).map(([path, text]) => `${createHash("sha256").update(text).digest("hex")}  ${path}`).join("\n") + "\n";
  const install = async (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) await writeIn(project, `.spec-workflow/${path}`, text);
    await writeIn(project, ".spec-workflow/MANIFEST.sha256", manifest(files));
  };
  try {
    await run(process.cwd(), "init", project);
    await writeIn(project, "src/app.ts", "a\n");
    await install({ VERSION: "commit: old\n", "dist/specflow.mjs": "old\n" });
    await gitIn(project, "init", "-q");
    await gitIn(project, "add", "-A");
    await gitIn(project, "commit", "-qm", "base");
    await run(project, "new", "up");
    await run(project, "add-spec", "up", "core", "Core", "--path", "src/**");
    await run(project, "submit-plan", "up");
    await run(project, "approve", "up");
    await run(project, "dispatch", "up", "implementer", "--spec", "core");
    const task = await taskOf(project, "up", "implementer-");
    await writeIn(project, "src/app.ts", "b\n");
    await install({ VERSION: "commit: new\n", "dist/specflow.mjs": "new\n", "docs/guide.md": "g\n" });
    await writeIn(project, ".spec-workflow/dist/specflow.mjs", "edited by the worker\n");
    const resultPath = join(project, ".specflow", "changes", "up", "handoffs", `${task.task_id}.result.yaml`);
    await writeFile(resultPath, stringify({ task_id: task.task_id, lease_id: task.lease_id, outcome: "completed", evidence: { changed_files: ["src/app.ts"], test_results: ["ok"] } }));
    await assert.rejects(() => run(project, "import-result", "up", task.task_id, resultPath), /outside its allowed_paths:\n- \.spec-workflow\/MANIFEST\.sha256\n- \.spec-workflow\/VERSION\n- \.spec-workflow\/dist\/specflow\.mjs\n- \.spec-workflow\/docs\/guide\.md/);
    await writeIn(project, ".spec-workflow/dist/specflow.mjs", "new\n");
    await run(project, "import-result", "up", task.task_id, resultPath);
    const state = parse(await readFile(join(project, ".specflow", "changes", "up", "state.yaml"), "utf8")) as { history: Array<{ event: string; detail?: string }> };
    assert.match(state.history.find((event) => event.event === "scope_checked")?.detail ?? "", /exempt: \.spec-workflow\/MANIFEST\.sha256/);
    const accepted = ((await taskOf(project, "up", "implementer-")) as any).imported.files;
    assert.deepEqual(Object.keys(accepted), ["src/app.ts"], "the upgrade is not committed as the task's work");
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("import refuses files the task changed outside its allowed paths, allowing derived, exempt and pre-existing changes", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    const configPath = join(project, ".specflow", "config.yaml");
    const config = parse(await readFile(configPath, "utf8")) as any;
    config.execution.derived_paths = [{ path: "Cargo.lock", when_changed: ["**/Cargo.toml"] }];
    config.execution.scope_exempt = [".claude/settings.local.json"];
    await writeFile(configPath, stringify(config));
    for (const [path, content] of [["src/app.ts", "a\n"], ["crates/core/Cargo.toml", "[package]\n"], ["Cargo.lock", "v1\n"], ["README.md", "readme\n"], ["notes.md", "notes\n"]]) await writeIn(project, path!, content!);
    await gitIn(project, "init", "-q");
    await gitIn(project, "add", "-A");
    await gitIn(project, "commit", "-qm", "base");
    await writeIn(project, "notes.md", "edited by a person before dispatch\n");

    await run(project, "new", "scoped");
    await run(project, "add-spec", "scoped", "core", "Core", "--path", "src/**", "--path", "crates/**");
    await run(project, "submit-plan", "scoped");
    await run(project, "approve", "scoped");
    await run(project, "dispatch", "scoped", "implementer", "--spec", "core");
    const task = await taskOf(project, "scoped", "implementer-");

    await writeIn(project, "src/app.ts", "b\n");
    await writeIn(project, "src/new.ts", "new\n");
    await writeIn(project, "crates/core/Cargo.toml", "[package]\nname = \"core\"\n");
    await writeIn(project, "Cargo.lock", "v2\n");
    await writeIn(project, ".claude/settings.local.json", "{}\n");
    await writeIn(project, "README.md", "rewritten\n");
    await writeIn(project, "docs/extra.md", "extra\n");
    const resultPath = join(project, ".specflow", "changes", "scoped", "handoffs", `${task.task_id}.result.yaml`);
    await writeFile(resultPath, stringify({ task_id: task.task_id, lease_id: task.lease_id, outcome: "completed", evidence: { changed_files: ["src/app.ts"], test_results: ["ok"] } }));

    const refusal = await run(project, "import-result", "scoped", task.task_id, resultPath).then(() => "", (error: Error) => error.message);
    assert.match(refusal, /changed files outside its allowed_paths:\n- README\.md\n- docs\/extra\.md\nRevert them, or have a human approve the scope: specflow add-path scoped core/);
    assert.doesNotMatch(refusal, /notes\.md|Cargo\.lock|settings\.local/);
    assert.equal((parse(await readFile(join(project, ".specflow", "changes", "scoped", "state.yaml"), "utf8")) as { specs: Array<{ state: string }> }).specs[0]?.state, "implementing");

    await gitIn(project, "checkout", "--", "README.md");
    await run(project, "add-path", "scoped", "core", "--path", "docs/**", "--reason", "docs requested by contract", "--confirm");
    await run(project, "import-result", "scoped", task.task_id, resultPath);
    const state = parse(await readFile(join(project, ".specflow", "changes", "scoped", "state.yaml"), "utf8")) as { specs: Array<{ state: string }>; history: Array<{ event: string; detail?: string }> };
    assert.equal(state.specs[0]?.state, "reviewing");
    assert.match(state.history.find((event) => event.event === "scope_checked")?.detail ?? "", /in scope; derived: Cargo\.lock; exempt: \.claude\/settings\.local\.json$/);

    // The reviewer may only write the change folder; a lockfile change without its source is not derived.
    await run(project, "dispatch", "scoped", "reviewer", "--spec", "core");
    const review = await taskOf(project, "scoped", "reviewer-");
    await gitIn(project, "add", "-A");
    await gitIn(project, "commit", "-qm", "orchestrator commits the implementation mid-review");
    await writeIn(project, `.specflow/changes/scoped/reviews/${review.task_id}.md`, "# QA Report\n\n## Verdict\n\n`pass`\n");
    await writeIn(project, "Cargo.lock", "v3\n");
    const reviewResult = join(project, ".specflow", "changes", "scoped", "handoffs", `${review.task_id}.result.yaml`);
    await writeFile(reviewResult, stringify({ task_id: review.task_id, lease_id: review.lease_id, outcome: "completed", verdict: "pass" }));
    await assert.rejects(() => run(project, "import-result", "scoped", review.task_id, reviewResult), /outside its allowed_paths:\n- Cargo\.lock\n/);
    await gitIn(project, "checkout", "--", "Cargo.lock");
    await run(project, "import-result", "scoped", review.task_id, reviewResult);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("a lease whose hc worker is still running is renewed instead of expiring", async () => {
  const project = await hcProject("hc-live");
  try {
    const dead = join(project, "worker-dead");
    const hc = await fakeHc(project, `
if (args[0] === "run") console.log(JSON.stringify({ address: "t9", state: "live" }));
else if (args[0] === "get" && require("fs").existsSync(${JSON.stringify(dead)})) { process.stderr.write(JSON.stringify({ error: { kind: "not_found" } })); process.exit(3); }
else if (args[0] === "get") console.log(JSON.stringify({ address: "t9", state: "live", status: "working" }));
else console.log("{}");`);
    await runEnv(project, hc.env, "dispatch", "hc-live", "implementer", "--spec", "hard");
    const statePath = join(project, ".specflow", "changes", "hc-live", "state.yaml");
    const overdue = parse(await readFile(statePath, "utf8")) as any;
    overdue.leases[0].expires_at = new Date(Date.now() - 60_000).toISOString();
    await writeFile(statePath, stringify(overdue));

    assert.match(await runEnv(project, hc.env, "next", "hc-live"), /\[operator\] The worker of implementer:hard .* has run past its lease \(1 × lease_minutes/);
    assert.match(await runEnv(project, hc.env, "brief", "hc-live"), /worker alive \(renewed on next write\)/);
    await runEnv(project, hc.env, "dispatch-subagent", "hc-live", "codebase_researcher");
    const renewed = parse(await readFile(statePath, "utf8")) as any;
    const lease = renewed.leases.find((item: { role: string }) => item.role === "implementer");
    assert.ok(Date.parse(lease.expires_at) > Date.now());
    assert.ok(renewed.history.some((event: { event: string }) => event.event === "lease_renewed"));
    assert.equal(lease.renewals, 1);
    assert.match(await runEnv(project, hc.env, "brief", "hc-live"), /past its lease 1×: may be stalled/);
    assert.match(await runEnv(project, hc.env, "next", "hc-live"), /has run past its lease .*may be stalled/, "a renewed lease still asks for a look");

    lease.expires_at = new Date(Date.now() - 60_000).toISOString();
    await writeFile(statePath, stringify(renewed));
    await writeFile(dead, "");
    assert.match(await runEnv(project, hc.env, "next", "hc-live"), /\[operator\] Lease for implementer:hard .* expired/);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("concurrent commands on one change do not lose each other's writes", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "busy");
    await writeFile(join(project, ".specflow", "changes", ".busy.lock"), "999999999");
    const ids = ["a", "b", "c", "d", "e", "f"];
    await Promise.all(ids.map((specId) => run(project, "add-spec", "busy", specId, specId)));
    const state = parse(await readFile(join(project, ".specflow", "changes", "busy", "state.yaml"), "utf8")) as { specs: Array<{ id: string }> };
    assert.deepEqual(state.specs.map((spec) => spec.id).sort(), ids);
    assert.ok(!(await readdir(join(project, ".specflow", "changes"))).some((name) => name.endsWith(".lock") || name.endsWith(".tmp")));
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("design artifacts count as written when they differ from the template, even with angle brackets", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "generic");
    const dir = join(project, ".specflow", "changes", "generic");
    assert.match(await readFile(join(dir, "design.md"), "utf8"), /^# Design: generic$/m);
    await writeFile(join(dir, "design.md"), "# Design: generic\n\n## Chosen Approach\n\n- 用 `Vec<String>` 保存列表，渲染 `<button>`。\n");
    await run(project, "add-spec", "generic", "core", "Core");
    await run(project, "submit-plan", "generic");
    await run(project, "approve", "generic");
    await run(project, "dispatch", "generic", "implementer", "--spec", "core");
    const task = parse(await readFile(join(dir, "handoffs", (await readdir(join(dir, "handoffs")))[0]!), "utf8")) as { inputs: string[] };
    assert.ok(task.inputs.includes("design.md"));
    assert.ok(!task.inputs.includes("ux-design.md"));
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("parallel specs keep their own decisions; resolve targets one, and replanning restarts unfinished specs", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    const configPath = join(project, ".specflow", "config.yaml");
    const config = parse(await readFile(configPath, "utf8")) as any;
    config.execution.max_parallel_workers = 2;
    config.execution.sequential_specs = false;
    await writeFile(configPath, stringify(config));
    await run(project, "new", "pair");
    await run(project, "add-spec", "pair", "a", "A");
    await run(project, "add-spec", "pair", "b", "B");
    await run(project, "submit-plan", "pair");
    await run(project, "approve", "pair");
    const dir = join(project, ".specflow", "changes", "pair");
    const statePath = join(dir, "state.yaml");
    const read = async () => parse(await readFile(statePath, "utf8")) as { phase: string; specs: Array<{ id: string; state: string; resume_state?: string }> };
    const specState = async () => Object.fromEntries((await read()).specs.map((spec) => [spec.id, spec.state]));
    const finish = async (task: { task_id: string; lease_id: string }, fields: Record<string, unknown>) => {
      const path = join(dir, "handoffs", `${task.task_id}.result.yaml`);
      await writeFile(path, stringify({ task_id: task.task_id, lease_id: task.lease_id, ...fields }));
      return run(project, "import-result", "pair", task.task_id, path);
    };
    await run(project, "dispatch", "pair", "implementer", "--spec", "a");
    const implA = await taskOf(project, "pair", "implementer-");
    await run(project, "dispatch", "pair", "implementer", "--spec", "b");
    const implB = (await readdir(join(dir, "handoffs"))).filter((file) => file.startsWith("implementer-") && file !== `${implA.task_id}.yaml`)[0]!;
    const taskB = parse(await readFile(join(dir, "handoffs", implB), "utf8")) as { task_id: string; lease_id: string };

    await finish(implA, { outcome: "needs_decision", summary: "token conflict" });
    // Importing b's completion must not overwrite a's pending decision.
    await finish(taskB, { outcome: "completed", evidence: { changed_files: ["src/b.ts"], test_results: ["ok"] } });
    assert.deepEqual(await specState(), { a: "decision_required", b: "reviewing" });

    await run(project, "dispatch", "pair", "reviewer", "--spec", "b");
    const review = await taskOf(project, "pair", "reviewer-");
    await writeFile(join(dir, "reviews", `${review.task_id}.md`), "# QA Report\n\n## Verdict\n\n`escalation`\n");
    await finish(review, { outcome: "completed", verdict: "escalation", category: "architecture_decision" });
    assert.deepEqual(await specState(), { a: "decision_required", b: "decision_required" });
    assert.match(await run(project, "status", "pair"), /^pair {2}executing \[a:decision_required, b:decision_required\]/m);

    await assert.rejects(() => run(project, "resolve", "pair", "previous", "--reason", "x"), /Several specs wait on a decision \(a, b\); pass --spec/);
    await assert.rejects(() => run(project, "resolve", "pair", "--spec", "a", "reviewing", "--reason", "x"), /Cannot resume spec a to reviewing: it was paused before its implementation finished \(resumes ready\)/);
    await run(project, "resolve", "pair", "--spec", "b", "repairing", "--reason", "keep the adapter boundary");
    assert.deepEqual(await specState(), { a: "decision_required", b: "repairing" });
    const history = (parse(await readFile(statePath, "utf8")) as { history: Array<{ event: string; detail?: string }> }).history;
    assert.equal(history.at(-1)?.detail, "b: repairing: keep the adapter boundary");

    await run(project, "resolve", "pair", "planning", "--reason", "split the token work out");
    assert.deepEqual([(await read()).phase, await specState()], ["planning", { a: "todo", b: "todo" }]);
    assert.ok((await read()).specs.every((spec) => spec.resume_state === undefined));
    await run(project, "submit-plan", "pair");
    await run(project, "approve", "pair");
    assert.deepEqual(await specState(), { a: "ready", b: "ready" });
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("specs merge into their declared System Spec domain, in plan order, and validate dry-runs the merge", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    const systemSpecs = join(project, ".specflow", "system-specs");
    await writeFile(join(systemSpecs, "transport.md"), "# System Spec: transport\n\n## Requirements\n\n### Requirement: Retry\n\nThe system MUST retry twice.\n");
    await run(project, "new", "sync");
    const dir = join(project, ".specflow", "changes", "sync");
    await run(project, "add-spec", "sync", "transport-rsync", "rsync", "--domain", "transport");
    await run(project, "add-spec", "sync", "transport-ssh", "ssh", "--depends-on", "transport-rsync");
    await run(project, "add-spec", "sync", "status", "Status");
    assert.match(await readFile(join(dir, "specs", "transport-rsync.md"), "utf8"), /^# Delta Spec: transport\n[\s\S]*> Spec: `transport-rsync`，归档时合并到 `system-specs\/transport\.md`/);
    await assert.rejects(() => run(project, "add-spec", "sync", "bad", "Bad", "--domain", "Not Valid"), /--domain must be a lowercase kebab-case/);
    const delta = (body: string) => `# Delta Spec\n\n${body}`;
    await writeFile(join(dir, "specs", "transport-rsync.md"), delta("## ADDED Requirements\n\n### Requirement: Rsync\n\nThe system MUST sync with rsync.\n"));
    // The second spec modifies what the first adds; a removal of an unknown requirement must be reported.
    await writeFile(join(dir, "specs", "transport-ssh.md"), delta("## MODIFIED Requirements\n\n### Requirement: Rsync\n\nThe system MUST sync with rsync over ssh.\n\n## REMOVED Requirements\n\n### Requirement: Telnet\n\nObsolete.\n"));
    await writeFile(join(dir, "specs", "status.md"), delta("## ADDED Requirements\n\n### Requirement: Status\n\nThe system MUST report status.\n"));
    await assert.rejects(() => run(project, "validate", "sync"), /sync\/transport-ssh -> transport-ssh: MODIFIED requirement does not exist: Rsync\n- sync\/transport-ssh -> transport-ssh: REMOVED requirement does not exist: Telnet/);

    await run(project, "set-domain", "sync", "transport-ssh", "transport");
    await assert.rejects(() => run(project, "validate", "sync"), /^(?![\s\S]*Rsync)[\s\S]*transport-ssh -> transport: REMOVED requirement does not exist: Telnet/);
    await writeFile(join(dir, "specs", "transport-ssh.md"), delta("## MODIFIED Requirements\n\n### Requirement: Rsync\n\nThe system MUST sync with rsync over ssh.\n\n## REMOVED Requirements\n\n### Requirement: Retry\n\nReplaced by rsync.\n"));
    await run(project, "validate", "sync");
    assert.match(await run(project, "brief", "sync"), /transport-ssh\s+todo\s+domain: transport {2}deps: transport-rsync/);

    await run(project, "submit-plan", "sync");
    await run(project, "approve", "sync");
    const state = parse(await readFile(join(dir, "state.yaml"), "utf8")) as any;
    state.phase = "awaiting_archive_approval";
    for (const spec of state.specs) {
      spec.state = "qa_passed";
      spec.qa_report = `reviews/${spec.id}.md`;
      await writeFile(join(dir, "reviews", `${spec.id}.md`), "# QA Report\n\n## Verdict\n\n`pass`\n");
    }
    await writeFile(join(dir, "state.yaml"), stringify(state));
    await writeFile(join(dir, "test_report.md"), "# Test Report\n\n## Commands\n\n- npm test\n\n## Results\n\n- passed\n");
    assert.match(await run(project, "archive", "sync"), /merged into 2 System Spec domain\(s\): transport, status/);
    assert.deepEqual((await readdir(systemSpecs)).sort(), ["status.md", "transport.md"]);
    const transport = await readFile(join(systemSpecs, "transport.md"), "utf8");
    assert.match(transport, /### Requirement: Rsync\n\nThe system MUST sync with rsync over ssh\./);
    assert.doesNotMatch(transport, /Retry/);
    const history = join(project, ".specflow", "history", (await readdir(join(project, ".specflow", "history")))[0]!);
    assert.match(await readFile(join(history, "sync_report.md"), "utf8"), /## transport\n- ADDED Rsync \(transport-rsync\)\n- MODIFIED Rsync \(transport-ssh\)\n- REMOVED Retry \(transport-ssh\)/);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("tasks reference the current System Spec of their domain read-only, and planners all System Specs", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    const configPath = join(project, ".specflow", "config.yaml");
    await writeFile(configPath, (await readFile(configPath, "utf8")).replace("sequential_specs: true", "sequential_specs: false"));
    await writeFile(join(project, "docs", "prd.md"), "# PRD\n");
    await run(project, "new", "ctx", "--prd", "docs/prd.md");
    const dir = join(project, ".specflow", "changes", "ctx");
    await run(project, "dispatch", "ctx", "planner");
    assert.deepEqual((await taskOf(project, "ctx", "planner-") as { context?: string[] }).context, ["docs/prd.md"]);

    await writeFile(join(project, ".specflow", "system-specs", "transport.md"), "# System Spec: transport\n\n## Requirements\n\n### Requirement: Retry\n\nThe system MUST retry.\n");
    const state = parse(await readFile(join(dir, "state.yaml"), "utf8")) as any;
    state.leases = [];
    await writeFile(join(dir, "state.yaml"), stringify(state));
    await run(project, "dispatch", "ctx", "planner");
    const planner = await taskOf(project, "ctx", "planner-") as { task_id: string; context?: string[] };
    assert.deepEqual(planner.context, ["docs/prd.md", ".specflow/system-specs/"]);
    assert.match(await run(project, "prompt", "ctx", planner.task_id), /参考（只读，项目根相对路径）：docs\/prd\.md、\.specflow\/system-specs\/。/);
    const cleared = parse(await readFile(join(dir, "state.yaml"), "utf8")) as any;
    cleared.leases = [];
    await writeFile(join(dir, "state.yaml"), stringify(cleared));

    await run(project, "add-spec", "ctx", "rsync", "Rsync", "--domain", "transport");
    await run(project, "add-spec", "ctx", "status", "Status");
    for (const spec of ["rsync", "status"]) await writeFile(join(dir, "specs", `${spec}.md`), `# Delta Spec\n\n## ADDED Requirements\n\n### Requirement: ${spec}\n\nThe system MUST ${spec}.\n`);
    await run(project, "submit-plan", "ctx");
    await run(project, "approve", "ctx");
    await run(project, "dispatch", "ctx", "implementer", "--spec", "rsync");
    const rsync = await taskOf(project, "ctx", "implementer-") as { context?: string[] };
    assert.deepEqual(rsync.context, [".specflow/system-specs/transport.md"]);
    await run(project, "dispatch", "ctx", "implementer", "--spec", "status");
    const handoffs = (await readdir(join(dir, "handoffs"))).filter((file) => file.startsWith("implementer-"));
    const status = (await Promise.all(handoffs.map(async (file) => parse(await readFile(join(dir, "handoffs", file), "utf8")) as { target_spec: string; context?: string[] }))).find((task) => task.target_spec === "status");
    assert.equal(status?.context, undefined);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

async function importPlanner(project: string, changeId: string, fields: Record<string, unknown>): Promise<string> {
  const task = await taskOf(project, changeId, "planner-");
  const path = join(project, ".specflow", "changes", changeId, "handoffs", `${task.task_id}.result.yaml`);
  await writeFile(path, stringify({ task_id: task.task_id, lease_id: task.lease_id, outcome: "completed", summary: "plan", ...fields }));
  return run(project, "import-result", changeId, task.task_id, path);
}

test("a completed planner registers its proposed specs, keeping the spec files it wrote", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "planned");
    await run(project, "dispatch", "planned", "planner");
    const planner = await taskOf(project, "planned", "planner-");
    assert.match(await run(project, "prompt", "planned", planner.task_id), /proposed_specs（completed 时必填/);
    const dir = join(project, ".specflow", "changes", "planned");
    const written = "# Delta Spec: core\n\n## ADDED Requirements\n\n### Requirement: Core\n\nThe system MUST work.\n";
    await writeFile(join(dir, "specs", "core.md"), written);
    const output = await importPlanner(project, "planned", { proposed_specs: [
      { id: "ui", title: "UI", depends_on: ["core"], paths: ["web/**"], domain: "frontend" },
      { id: "core", title: "Core" },
    ] });
    assert.match(output, /change: awaiting_plan_approval/);
    const state = parse(await readFile(join(dir, "state.yaml"), "utf8")) as { phase: string; leases: unknown[]; specs: Array<Record<string, unknown>>; history: Array<{ event: string; detail?: string }> };
    assert.equal(state.phase, "awaiting_plan_approval");
    assert.deepEqual(state.leases, []);
    assert.deepEqual(state.specs.map(({ id, title, state: specState, depends_on, paths, domain }) => ({ id, title, specState, depends_on, paths, domain })), [
      { id: "ui", title: "UI", specState: "todo", depends_on: ["core"], paths: ["web/**"], domain: "frontend" },
      { id: "core", title: "Core", specState: "todo", depends_on: [], paths: undefined, domain: undefined },
    ]);
    assert.equal(await readFile(join(dir, "specs", "core.md"), "utf8"), written);
    assert.match(await readFile(join(dir, "specs", "ui.md"), "utf8"), /frontend/);
    assert.ok(state.history.some((event) => event.event === "spec_added" && event.detail === "core kept_existing_file"));
    assert.equal(state.history.at(-1)?.event, "plan_submitted");
    await run(project, "approve", "planned");
    const approved = parse(await readFile(join(dir, "state.yaml"), "utf8")) as { specs: Array<{ id: string; state: string }> };
    assert.deepEqual(approved.specs.map((spec) => [spec.id, spec.state]), [["ui", "todo"], ["core", "ready"]]);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("planner import refuses invalid proposed_specs and a plan without specs, changing nothing", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "bad");
    await run(project, "dispatch", "bad", "planner");
    const dir = join(project, ".specflow", "changes", "bad");
    const refuse = async (fields: Record<string, unknown>, pattern: RegExp) => {
      const before = await readFile(join(dir, "state.yaml"), "utf8");
      await assert.rejects(() => importPlanner(project, "bad", fields), pattern);
      assert.equal(await readFile(join(dir, "state.yaml"), "utf8"), before);
    };
    await refuse({}, /Planner result registers no specs: list them in proposed_specs/);
    await refuse({ proposed_specs: [] }, /Planner result registers no specs/);
    await refuse({ proposed_specs: { id: "a" } }, /proposed_specs rejected: Specs must be a list/);
    await refuse({ proposed_specs: [{ id: "a", title: "A", depends_on: ["missing"] }] }, /proposed_specs rejected: Spec a depends on unknown spec missing/);
    await refuse({ proposed_specs: [{ id: "a", title: "A", depends_on: ["b"] }, { id: "b", title: "B", depends_on: ["c"] }, { id: "c", title: "C", depends_on: ["a"] }] }, /dependencies form a cycle: a -> b -> c -> a/);
    await refuse({ proposed_specs: [{ id: "a", title: "A", depends_on: ["a"] }] }, /Spec a depends on itself/);
    await refuse({ proposed_specs: [{ id: "a", title: "A" }, { id: "a", title: "Again" }] }, /Spec a is listed twice/);
    await refuse({ proposed_specs: [{ id: "Bad_Id", title: "A" }] }, /Spec #1: id "Bad_Id" must be lowercase kebab-case/);
    await refuse({ proposed_specs: [{ id: "a" }] }, /Spec a: title is required/);
    await refuse({ proposed_specs: [{ id: "a", title: "A", domain: "Not Valid" }] }, /Spec a: domain must be a lowercase kebab-case/);
    assert.deepEqual(await readdir(join(dir, "specs")), []);

    // Specs registered with add-spec while the planner runs count, and a planner may relist them unchanged.
    await run(project, "add-spec", "bad", "base", "Base");
    await refuse({ proposed_specs: [{ id: "base", title: "Base", depends_on: ["extra"] }, { id: "extra", title: "Extra" }] }, /Spec base is already registered with different depends_on/);
    await importPlanner(project, "bad", { proposed_specs: [{ id: "base", title: "Base" }, { id: "extra", title: "Extra", depends_on: ["base"] }] });
    const state = parse(await readFile(join(dir, "state.yaml"), "utf8")) as { phase: string; specs: Array<{ id: string; depends_on: string[] }> };
    assert.equal(state.phase, "awaiting_plan_approval");
    assert.deepEqual(state.specs.map((spec) => [spec.id, spec.depends_on]), [["base", []], ["extra", ["base"]]]);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("add-spec keeps a spec file that already exists and writes the template only for a missing one", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "keep");
    const specs = join(project, ".specflow", "changes", "keep", "specs");
    await writeFile(join(specs, "core.md"), "# planner wrote this\n");
    assert.equal((await run(project, "add-spec", "keep", "core", "Core")).trim(), "Added spec core to keep; kept the existing specs/core.md.");
    assert.equal(await readFile(join(specs, "core.md"), "utf8"), "# planner wrote this\n");
    assert.equal((await run(project, "add-spec", "keep", "fresh", "Fresh", "--depends-on", "core")).trim(), "Added spec fresh to keep.");
    assert.match(await readFile(join(specs, "fresh.md"), "utf8"), /Delta Spec/);
    await assert.rejects(() => run(project, "add-spec", "keep", "core", "Core"), /Spec core already exists/);
    await assert.rejects(() => run(project, "add-spec", "keep", "late", "Late", "--depends-on", "nope"), /Spec late depends on unknown spec nope/);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("a plan stuck awaiting approval without specs is sent back to planning by resolve and recovers", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "stuck");
    const dir = join(project, ".specflow", "changes", "stuck");
    // What an older runtime left behind: a planner result imported without registering any spec.
    const statePath = join(dir, "state.yaml");
    const legacy = parse(await readFile(statePath, "utf8")) as any;
    legacy.phase = "awaiting_plan_approval";
    legacy.history.push({ at: new Date().toISOString(), event: "plan_submitted" });
    await writeFile(statePath, stringify(legacy));
    await writeFile(join(dir, "specs", "core.md"), "# planner wrote this\n");

    await assert.rejects(() => run(project, "approve", "stuck"), /Cannot approve a plan without specs\. Return it to planning \(specflow resolve stuck planning/);
    await assert.rejects(() => run(project, "add-spec", "stuck", "core", "Core"), /Specs can only be added while planning/);
    const advice = await next(project, "stuck");
    assert.deepEqual(advice.actions.map((action) => [action.kind, action.command]), [["human", "specflow resolve stuck planning --reason \"<plan has no registered specs>\""]]);
    await assert.rejects(() => run(project, "resolve", "stuck", "previous", "--reason", "x"), /Nothing to resolve: stuck has no change or spec waiting on a decision\. To send the plan back, resolve it to planning\./);

    assert.match(await run(project, "resolve", "stuck", "planning", "--reason", "plan has no registered specs"), /Resolved stuck: planning\./);
    const resolved = parse(await readFile(statePath, "utf8")) as { phase: string; history: Array<{ event: string; detail?: string }> };
    assert.equal(resolved.phase, "planning");
    assert.equal(resolved.history.at(-1)?.detail, "planning: plan has no registered specs");
    await run(project, "add-spec", "stuck", "core", "Core");
    assert.equal(await readFile(join(dir, "specs", "core.md"), "utf8"), "# planner wrote this\n");
    await run(project, "submit-plan", "stuck");
    await run(project, "approve", "stuck");
    assert.equal((parse(await readFile(statePath, "utf8")) as { phase: string }).phase, "executing");
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("a human sends a submitted plan back to planning instead of approving it", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-test-"));
  try {
    await run(process.cwd(), "init", project);
    await run(project, "new", "rework");
    await run(project, "add-spec", "rework", "core", "Core");
    await run(project, "submit-plan", "rework");
    await run(project, "resolve", "rework", "planning", "--reason", "split core further");
    await run(project, "add-spec", "rework", "extra", "Extra", "--depends-on", "core");
    await run(project, "submit-plan", "rework");
    const state = parse(await readFile(join(project, ".specflow", "changes", "rework", "state.yaml"), "utf8")) as { phase: string; specs: Array<{ id: string; state: string }> };
    assert.deepEqual([state.phase, state.specs.map((spec) => [spec.id, spec.state])], ["awaiting_plan_approval", [["core", "todo"], ["extra", "todo"]]]);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

async function vendor(project: string, ...flags: string[]): Promise<string> {
  const { stdout } = await execFile(process.execPath, [join(process.cwd(), "scripts", "vendor.mjs"), project, "--allow-dirty", ...flags], { cwd: process.cwd() });
  return stdout;
}

test("vendors a self-contained runtime that initializes a project and refuses to overwrite local edits", async () => {
  const project = await mkdtemp(join(tmpdir(), "specflow-vendor-"));
  try {
    const installed = await vendor(project);
    assert.match(installed, /Installed .*\.spec-workflow/);
    assert.match(installed, /Installed \.claude\/commands\/sf-start\.md[\s\S]*Installed \.claude\/commands\/sf-resume\.md[\s\S]*\/sf-start <prd-path>/);
    assert.match(await readFile(join(project, ".claude", "commands", "sf-start.md"), "utf8"), /@\.spec-workflow\/docs\/03-guides\/bootstrap\.md/);
    await writeFile(join(project, ".claude", "commands", "sf-resume.md"), "project edit\n");
    const sf = join(project, ".spec-workflow", "bin", "specflow");
    const sfRun = async (...args: string[]) => (await execFile(sf, args, { cwd: project })).stdout;
    assert.match(await sfRun("version"), /^kit: specflow-protocol-kit\ncommit: \w+/);
    await sfRun("init");
    assert.match(await readFile(join(project, ".specflow", "ORCHESTRATOR.md"), "utf8"), /\.spec-workflow\/docs\/03-guides\/orchestrator\.md/);
    await sfRun("new", "vendored");
    await sfRun("add-spec", "vendored", "core", "Core");
    await sfRun("submit-plan", "vendored");
    await sfRun("approve", "vendored");
    assert.match(await sfRun("next", "vendored"), /specflow dispatch vendored implementer --spec core/);
    assert.ok((await readdir(join(project, ".spec-workflow", "docs", "03-guides"))).includes("orchestrator.md"));
    assert.ok(!(await readdir(join(project, ".spec-workflow"))).includes("node_modules"));

    const tampered = join(project, ".spec-workflow", "02-project-template", "qa-report.template.md");
    await writeFile(tampered, "local edit\n");
    await assert.rejects(() => vendor(project), /modified: 02-project-template\/qa-report\.template\.md/);
    assert.equal(await readFile(tampered, "utf8"), "local edit\n");
    assert.match(await vendor(project, "--force"), /Upgraded/);
    assert.notEqual(await readFile(tampered, "utf8"), "local edit\n");
    const upgraded = await vendor(project);
    assert.match(upgraded, /Upgraded/);
    assert.match(upgraded, /Kept \.claude\/commands\/sf-resume\.md/);
    assert.doesNotMatch(upgraded, /sf-start\.md|\/sf-start/);
    assert.equal(await readFile(join(project, ".claude", "commands", "sf-resume.md"), "utf8"), "project edit\n");
    assert.deepEqual((await readdir(project)).filter((name) => name.startsWith(".spec-workflow")), [".spec-workflow"]);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});
