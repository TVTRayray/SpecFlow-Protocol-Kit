import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stringify } from "yaml";
import { type Fixture, execFile, runs, scenario } from "./fixture.js";

async function git(f: Fixture, ...args: string[]): Promise<string> {
  return (await execFile("git", args, { cwd: f.project })).stdout.trim();
}

async function setup(f: Fixture, specs: Array<{ id: string; after?: string; release?: string }>, execution: Record<string, unknown> = {}): Promise<void> {
  await git(f, "config", "user.name", "t");
  await git(f, "config", "user.email", "t@example.com");
  await f.config((config) => {
    Object.assign(config.execution, { sequential_specs: true, pipeline: true, max_parallel_workers: 2, worktree_dir: ".specflow-bin/wt", ...execution });
    config.recovery.enabled = false;
    config.quality.auto_repair = { enabled: true, max_attempts: 3, only_for: ["implementation_defect"], escalate_for: [] };
  });
  await git(f, "add", "-A");
  await git(f, "commit", "-qm", "base");
  await f.run("new", "c");
  for (const { id, after, release } of specs) await f.run("add-spec", "c", id, id, "--path", `src/${id}/**`, ...(after ? ["--depends-on", after] : []), ...(release ? ["--release", release] : []));
  await f.run("submit-plan", "c");
  await f.run("approve", "c");
}

async function write(f: Fixture, path: string, text: string): Promise<void> {
  await mkdir(join(f.project, path, ".."), { recursive: true });
  await writeFile(join(f.project, path), text);
}

// The implementer of `spec` leaves `text` and is imported and committed.
async function implement(f: Fixture, spec: string, text = "1\n"): Promise<any> {
  const task = await f.dispatch(spec);
  await write(f, `src/${spec}/x`, text);
  await f.run("import-result", "c", task.task_id, await f.result(task));
  await f.run("commit", "c", "--task", task.task_id, "-m", `feat: ${spec}`);
  return task;
}

async function verdict(f: Fixture, task: any, value: string): Promise<void> {
  const report = f.path("changes", "c", "reviews", `${task.task_id}.md`);
  await writeFile(report, (await readFile(report, "utf8")).replace("`pass` | `repair` | `escalation`", `\`${value}\``));
  const path = f.path("changes", "c", "handoffs", `${task.task_id}.result.yaml`);
  await writeFile(path, stringify({ task_id: task.task_id, lease_id: task.lease_id, outcome: "completed", summary: "s", verdict: value, ...(value === "repair" ? { category: "implementation_defect" } : {}), evidence: { reviewed: ["x"], test_results: ["ok"] } }));
  await f.run("import-result", "c", task.task_id, path);
}

const states = async (f: Fixture) => Object.fromEntries((await f.state()).specs.map((spec: any) => [spec.id, spec.state]));

scenario("pipeline: a spec is written while the previous one is reviewed at its commit in another worktree", async (f) => {
  await setup(f, [{ id: "a", release: "implemented" }, { id: "b", after: "a" }, { id: "d" }]);
  const first = await f.dispatch("a");
  await assert.rejects(() => f.run("dispatch", "c", "implementer", "--spec", "d"), /not ready/);
  await write(f, "src/a/x", "1\n");
  await write(f, "src/a/[id].ts", "1\n");
  await f.run("import-result", "c", first.task_id, await f.result(first));
  assert.deepEqual(await states(f), { a: "reviewing", b: "ready", d: "todo" });
  await assert.rejects(() => f.run("dispatch", "c", "reviewer", "--spec", "a"), /specflow commit c --task/);
  assert.match(await f.run("next", "c"), /specflow commit c --task/);
  await write(f, "src/a/x", "formatted\n");
  await assert.rejects(() => f.run("commit", "c", "--task", first.task_id, "-m", "m"), /Files changed after .* was accepted:\n- src\/a\/x/);
  await write(f, "src/a/x", "1\n");
  await write(f, "src/z", "someone else's\n");
  await f.run("commit", "c", "--task", first.task_id, "-m", "feat: a");
  assert.equal(await git(f, "status", "--porcelain", ".specflow"), "", "the state is committed with the files it records");
  assert.equal((await f.state()).specs[0].uncommitted, undefined);
  assert.match(await f.run("commit", "c", "-m", "chore: nothing"), /Nothing new to commit/);
  assert.match(await git(f, "show", "--name-only", "--format=", "HEAD"), /src\/a\/\[id\]\.ts/);
  assert.match(await git(f, "status", "--porcelain", "src/z"), /\?\?/, "only the accepted files are committed");
  await rm(join(f.project, "src/z"));

  const review = await f.dispatch("a", "reviewer");
  assert.equal(review.commit, await git(f, "rev-parse", "HEAD"), "the review is pinned to the commit that recorded a");
  const writer = await f.dispatch("b");
  assert.match(review.workspace, /specflow-bin\/wt\/.*\/review$/);
  const call = (await f.hc()).calls.find((item) => item[0] === "run" && item.includes(`specflow.task=${review.task_id}`))!;
  assert.equal(call[call.indexOf("--cwd") + 1], review.workspace);
  assert.match(call.at(-1)!, new RegExp(`${f.project}/\\.specflow/changes/c/handoffs/${review.task_id}`));
  await write(f, "src/b/x", "unfinished\n");
  await assert.rejects(() => readFile(join(review.workspace, "src/b/x")), /ENOENT/);
  assert.equal(await readFile(join(review.workspace, "src/a/x"), "utf8"), "1\n");
  await assert.rejects(() => f.run("dispatch", "c", "implementer", "--spec", "d"), /max_parallel_workers|one writer|not ready/);

  await writeFile(join(review.workspace, "probe.txt"), "x");
  await assert.rejects(() => verdict(f, review, "pass"), /changed files in its review worktree .*\n- probe\.txt/);
  await rm(join(review.workspace, "probe.txt"));
  await verdict(f, review, "pass");
  assert.deepEqual(await states(f), { a: "qa_passed", b: "implementing", d: "todo" });
  await f.run("import-result", "c", writer.task_id, await f.result(writer));
  await f.run("commit", "c", "--task", writer.task_id, "-m", "feat: b");
  const second = await f.dispatch("b", "reviewer");
  assert.equal(second.workspace, review.workspace, "the worktree and its build cache are reused");
  assert.equal(await readFile(join(second.workspace, "src/b/x"), "utf8"), "unfinished\n");
  assert.deepEqual(await states(f), { a: "qa_passed", b: "reviewing", d: "ready" });
}, {}, true);

scenario("pipeline: a spec is not built on one that waits for QA unless the plan releases it, and never two layers deep", async (f) => {
  await setup(f, [{ id: "a" }, { id: "b", after: "a" }]);
  await implement(f, "a");
  assert.deepEqual(await states(f), { a: "reviewing", b: "todo" });
  await verdict(f, await f.dispatch("a", "reviewer"), "pass");
  assert.equal((await states(f)).b, "ready");
}, {}, true);

scenario("pipeline: a repaired dependency withdraws specs not started, goes first, and is named to the reviewers of those that were", async (f) => {
  await setup(f, [{ id: "a", release: "implemented" }, { id: "b", after: "a", release: "implemented" }, { id: "d", after: "b" }]);
  await implement(f, "a");
  let review = await f.dispatch("a", "reviewer");
  await verdict(f, review, "repair");
  assert.deepEqual(await states(f), { a: "repairing", b: "todo", d: "todo" });
  await implement(f, "a", "2\n");
  await implement(f, "b");
  assert.deepEqual(await states(f), { a: "reviewing", b: "reviewing", d: "todo" }, "d would rest on two unreviewed layers");
  await assert.rejects(() => f.run("dispatch", "c", "reviewer", "--spec", "b"), /before its dependencies passed QA/);
  assert.match(await f.run("next", "c"), /Review of b waits for QA of a/);
  review = await f.dispatch("a", "reviewer");
  await verdict(f, review, "repair");
  await implement(f, "a", "3\n");
  await verdict(f, await f.dispatch("a", "reviewer"), "pass");
  const recheck = await f.dispatch("b", "reviewer");
  assert.deepEqual(recheck.rechecks, ["a"]);
  assert.match((await f.hc()).calls.filter((call) => call[0] === "run").at(-1)!.at(-1)!, /上游 a 在本 spec 实现之后又做过返修/);
  await verdict(f, recheck, "pass");
  assert.deepEqual([(await states(f)).d, (await f.state()).specs[1].rechecks], ["ready", undefined]);
}, {}, true);

scenario("continue replaces a lost worker at once and refuses one that runs, cannot be asked or delivered", async (f) => {
  await setup(f, [{ id: "a" }]);
  const task = await f.dispatch("a");
  await assert.rejects(() => f.run("continue", "c", task.task_id), /its worker is working, not gone/);
  await f.hc((hc) => { hc.down = true; });
  await assert.rejects(() => f.run("continue", "c", task.task_id), /its worker is unknown, not gone/);
  await f.hc((hc) => { delete hc.down; hc.terminals.t1!.gone = true; });
  const path = await f.result(task);
  await assert.rejects(() => f.run("continue", "c", task.task_id), /wrote a result/);
  await rm(path);
  assert.match(await f.run("next", "c"), new RegExp(`specflow continue c ${task.task_id}`));
  await f.run("continue", "c", task.task_id);
  const lease = (await f.state()).leases[0];
  assert.deepEqual([(await f.task(lease.task_id)).continues, runs(await f.hc())], [task.task_id, 2]);
}, {}, true);

scenario("pipeline: a lost reviewer is continued at the commit it reviewed", async (f) => {
  await setup(f, [{ id: "a" }, { id: "b" }]);
  await implement(f, "a");
  const review = await f.dispatch("a", "reviewer");
  await implement(f, "b");
  await f.hc((hc) => { hc.terminals.t2!.gone = true; });
  await f.run("continue", "c", review.task_id);
  const next = await f.task((await f.state()).leases[0].task_id);
  assert.deepEqual([next.commit, next.workspace], [review.commit, review.workspace]);
  assert.notEqual(next.commit, await git(f, "rev-parse", "HEAD"));
  await verdict(f, next, "pass");
}, {}, true);

scenario("pipeline: replanning forgets an uncommitted implementation, and unsuitable settings are refused", async (f) => {
  await setup(f, [{ id: "a" }]);
  const task = await f.dispatch("a");
  await write(f, "src/a/x", "1\n");
  await f.run("import-result", "c", task.task_id, await f.result(task));
  assert.equal((await f.state()).specs[0].uncommitted, task.task_id);
  await f.edit("c", (state) => { Object.assign(state.specs[0], { state: "decision_required", resume_state: "reviewing" }); });
  await f.run("resolve", "c", "planning", "--spec", "a", "--reason", "r");
  assert.equal((await f.state()).specs[0].uncommitted, undefined);
  await f.config((config) => { config.execution.max_parallel_workers = 1; });
  await assert.rejects(() => f.run("status"), /at least 2/);
  await f.config((config) => { config.execution.max_parallel_workers = 2; config.execution.sequential_specs = false; });
  await assert.rejects(() => f.run("status"), /requires sequential_specs/);
}, {}, true);

scenario("the next change is planned while one executes, but approved only after it and only with current deltas", async (f) => {
  await writeFile(f.path("system-specs", "dom.md"), "# System Spec: dom\n\n## Requirements\n\n### Requirement: R\n\nbase\n");
  await setup(f, [{ id: "a" }], { max_executing_changes: 1 });
  await f.config((config) => { config.routing.planner = "hc"; });
  const writer = await f.dispatch("a");
  await f.run("new", "m");
  await f.run("dispatch", "m", "planner");
  const plannerId = (await f.state("m")).leases[0].task_id;
  const planner = await f.yaml("changes", "m", "handoffs", `${plannerId}.yaml`);
  assert.ok(planner.context.includes(".specflow/changes/c/specs/"), "the planner sees what the executing change will add");

  await write(f, "src/a/x", "1\n");
  await writeFile(f.path("changes", "m", "specs", "dom.md"), "## MODIFIED Requirements\n\n### Requirement: R\n\nm\n");
  await f.run("import-result", "c", writer.task_id, await f.result(writer));
  await f.run("commit", "c", "--task", writer.task_id, "-m", "feat: a");
  assert.equal(await git(f, "log", "-1", "--name-only", "--format=", "--", ".specflow/changes/m"), "", "the other change's draft stays uncommitted");
  await verdict(f, await f.dispatch("a", "reviewer"), "pass");
  await writeFile(f.path("changes", "c", "test_report.md"), "ran\n");
  await writeFile(f.path("changes", "c", "specs", "a.md"), "## ADDED Requirements\n\n### Requirement: A\n\nbody\n");
  await assert.rejects(() => f.run("archive", "c"), /while tasks of m are running/);

  const result = f.path("changes", "m", "handoffs", `${plannerId}.result.yaml`);
  await writeFile(result, stringify({ task_id: plannerId, lease_id: planner.lease_id, outcome: "completed", summary: "s", proposed_specs: [{ id: "dom", title: "dom", release: "implemented" }] }));
  await f.run("import-result", "m", plannerId, result);
  assert.equal((await f.state("m")).specs[0].release, "implemented");
  await assert.rejects(() => f.run("approve", "m"), /c is awaiting_archive_approval \(max_executing_changes: 1\)/);
  await f.run("archive", "c");
  await writeFile(f.path("system-specs", "dom.md"), "# System Spec: dom\n\n## Requirements\n\n### Requirement: R\n\nmoved\n");
  await assert.rejects(() => f.run("approve", "m"), /System Specs that have changed since/);
  await f.run("rebase-specs", "m", "--reason", "realigned", "--confirm");
  await f.run("approve", "m");
  assert.equal((await f.state("m")).phase, "executing");
  assert.deepEqual((await readdir(f.path("changes"))).filter((name) => !name.startsWith(".")), ["m"]);
}, {}, true);
