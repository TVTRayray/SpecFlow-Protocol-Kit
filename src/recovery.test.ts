import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stringify } from "yaml";
import { bootId, monoMs, stamp } from "./clock.js";
import { type Fixture, cli, execFile, runs, scenario } from "./fixture.js";
import { leaseOverdue } from "./leases.js";
import { lockHolder, lockOwner } from "./store.js";

test("a lease does not run out while the machine sleeps or is off", { skip: !bootId() }, () => {
  const lease = { id: "l", task_id: "t", role: "implementer" as const };
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const granted = { at: ago(600), boot: bootId(), mono_ms: monoMs() - 10 * 60_000 };
  assert.equal(leaseOverdue({ ...lease, expires_at: ago(555), granted }), false, "590 of 600 minutes were asleep");
  assert.equal(leaseOverdue({ ...lease, expires_at: ago(595), granted }), true, "a 5 minute budget ran out awake");
  assert.equal(leaseOverdue({ ...lease, expires_at: ago(1), granted: stamp() }), true, "no sleep: plain wall time");
  assert.equal(leaseOverdue({ ...lease, expires_at: ago(1) }), true, "leases of older runtimes");
});

scenario("reconcile waits for a stable wake", async (f) => {
  await f.plan("c", { a: "src/a/**" });
  const task = await f.dispatch("a");
  await f.hc((hc) => { hc.terminals.t1!.status = "done"; });
  await f.result(task);
  assert.match(await f.run("reconcile"), /Waiting for a stable wake/);
  assert.match(await f.run("reconcile"), /Waiting for a stable wake/);
  assert.equal((await f.state()).specs[0].state, "implementing");
}, { stable_seconds: 600 });

scenario("reconcile imports a delivered result whose message was lost, and tells the orchestrator once", async (f) => {
  await f.plan("c", { a: "src/a/**" });
  const task = await f.dispatch("a");
  await f.result(task);
  await f.hc((hc) => { hc.terminals.orchestrator = { status: "idle" }; });
  await f.run("reconcile");
  assert.equal((await f.state()).specs[0].state, "implementing", "the worker still runs and may still be writing");
  await f.hc((hc) => { hc.terminals.t1!.gone = true; });
  assert.match(await f.run("reconcile"), /result imported/);
  assert.equal((await f.state()).specs[0].state, "reviewing");
  const sent = async () => (await f.hc()).calls.filter((call) => call[0] === "send" && call[1] === "orchestrator").length;
  assert.equal(await sent(), 1);
  await f.run("reconcile");
  const again = await sent();
  await f.run("reconcile");
  assert.equal(await sent(), again, "an unchanged situation is not reported again");
  assert.equal(runs(await f.hc()), 1);
});

scenario("a worker that runs past its lease is reported as possibly stalled, once", async (f) => {
  await f.plan("c", { a: "src/a/**" });
  await f.dispatch("a");
  await f.hc((hc) => { hc.terminals.orchestrator = { status: "idle" }; });
  assert.doesNotMatch(await f.run("reconcile"), /past its lease/);
  await f.edit("c", (state) => { state.leases[0].expires_at = new Date(0).toISOString(); });
  assert.match(await f.run("reconcile"), /worker t1 has run past its lease .*hc read t1 --lines 60/);
  const sent = async () => (await f.hc()).calls.filter((call) => call[0] === "send" && call[1] === "orchestrator").length;
  const once = await sent();
  assert.ok(once >= 1);
  await f.run("reconcile");
  assert.equal(await sent(), once, "reported once while nothing changes");
  assert.equal((await f.state()).leases.length, 1, "the lease is kept and nothing is replaced");
  assert.equal(runs(await f.hc()), 1);
});

scenario("roles outside auto_import are only reported", async (f) => {
  await f.plan("c", { a: "src/a/**" });
  await f.result(await f.dispatch("a"));
  await f.hc((hc) => { hc.terminals.t1!.status = "done"; });
  assert.match(await f.run("reconcile"), /result ready; check and import it/);
  assert.equal((await f.state()).specs[0].state, "implementing");
}, { auto_import: ["reviewer"] });

scenario("an unreachable hc proves nothing: overdue leases are kept and nothing is replaced", async (f) => {
  await f.plan("c", { a: "src/a/**" });
  await f.dispatch("a");
  await f.edit("c", (state) => { state.leases[0].expires_at = new Date(0).toISOString(); });
  await f.hc((hc) => { hc.down = true; });
  assert.match(await f.run("next", "c"), /hc cannot be asked/);
  assert.match(await f.run("reconcile"), /lease kept, nothing replaced/);
  await assert.rejects(() => f.run("dispatch", "c", "implementer", "--spec", "a"), /not ready for implementation|Active lease/);
  assert.equal((await f.state()).leases.length, 1);
});

scenario("a worker lost in a reboot is continued by a new one, at most max_redispatch times, under the original baseline", async (f) => {
  await writeFile(join(f.project, "outside.txt"), "1\n");
  await execFile("git", ["add", "-A"], { cwd: f.project });
  await execFile("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "base"], { cwd: f.project });
  await f.plan("c", { a: "src/a/**" });
  const first = await f.dispatch("a");
  await writeFile(join(f.project, "outside.txt"), "written by the lost worker\n");
  await f.hc((hc) => { hc.terminals.t1!.gone = true; });
  assert.match(await f.run("reconcile"), /continued by a new worker \(attempt 1 of 1\)/);
  const lease = (await f.state()).leases[0];
  const second = await f.task(lease.task_id);
  assert.deepEqual([second.continues, second.attempt, second.scope_baseline.dirty], [first.task_id, 1, first.scope_baseline.dirty]);
  assert.match((await f.hc()).terminals.t2!.prompt!, new RegExp(`续作单：前一任务 ${first.task_id}`));
  await assert.rejects(async () => f.run("import-result", "c", first.task_id, await f.result(first)), /Lease is no longer active/);
  await assert.rejects(async () => f.run("import-result", "c", second.task_id, await f.result(second)), /outside its allowed_paths:\n- outside\.txt/);
  await rm(f.path("changes", "c", "handoffs", `${second.task_id}.result.yaml`));
  await f.hc((hc) => { hc.terminals.t2!.gone = true; });
  assert.match(await f.run("reconcile"), /max_redispatch 1\); a human must decide/);
  assert.equal(runs(await f.hc()), 2);
}, { max_redispatch: 1 }, true);

scenario("a failing worker is reminded once, then replaced; a stopped one goes to a human; a blocked one is never answered", async (f) => {
  await f.plan("c", { a: "src/a/**", b: "src/b/**", d: "src/d/**" });
  for (const spec of ["a", "b", "d"]) await f.dispatch(spec);
  await f.hc((hc) => { hc.terminals.t1!.status = "error"; hc.terminals.t2!.status = "done"; hc.terminals.t3!.status = "blocked"; });
  assert.match(await f.run("reconcile"), /d .*worker t3 is blocked/s);
  await f.run("reconcile");
  const calls = (await f.hc()).calls;
  assert.deepEqual(["t1", "t2", "t3"].map((address) => calls.filter((call) => ["send", "keys", "kill"].includes(call[0]!) && call[1] === address).length), [1, 1, 0]);
  await f.edit("c", (state) => { for (const lease of state.leases) if (lease.nudge) { lease.nudge.mono_ms -= 6 * 60_000; lease.nudge.at = new Date(Date.now() - 6 * 60_000).toISOString(); } });
  const output = await f.run("reconcile");
  assert.match(output, /implementer:a .*continued by a new worker/);
  assert.match(output, /implementer:b .*stopped without a result after a reminder/);
  const hc = await f.hc();
  assert.deepEqual([hc.terminals.t1!.gone, hc.terminals.t2!.gone, runs(hc)], [true, undefined, 4]);
});

scenario("offline, nothing is dispatched, reminded or replaced", async (f) => {
  await f.plan("c", { a: "src/a/**", b: "src/b/**" });
  await f.dispatch("a");
  await f.dispatch("b");
  await f.hc((hc) => { hc.terminals.t1!.gone = true; hc.terminals.t2!.status = "error"; });
  assert.match(await f.run("reconcile"), /offline/);
  const hc = await f.hc();
  assert.deepEqual([runs(hc), hc.calls.filter((call) => call[0] === "send").length], [2, 0]);
}, { online_command: ["false"] });

scenario("dispatch killed while hc starts the worker leaves a lease that reconcile settles without a second worker", async (f) => {
  await f.plan("c", { a: "src/a/**" });
  await f.hc((hc) => { hc.hang = true; });
  const child = spawn(process.execPath, [cli, "dispatch", "c", "implementer", "--spec", "a"], { cwd: f.project, env: f.env, stdio: "ignore" });
  while (!(await f.hc()).terminals.t1) await new Promise((next) => setTimeout(next, 50));
  child.kill("SIGKILL");
  await new Promise((next) => child.once("exit", next));
  await f.hc((hc) => { delete hc.hang; });
  assert.equal((await f.state()).leases[0].launching, true);
  assert.match(await f.run("next", "c"), /never confirmed/);
  await assert.rejects(() => f.run("dispatch", "c", "implementer", "--spec", "a"));
  assert.match(await f.run("reconcile"), /adopted running worker t1/);
  const lease = (await f.state()).leases[0];
  assert.deepEqual([lease.launching, (await f.task(lease.task_id)).runtime.address, runs(await f.hc())], [undefined, "t1", 1]);
});

scenario("a launch that never reached hc is undone, also when recovery is disabled", async (f) => {
  await f.plan("c", { a: "src/a/**" });
  const task = await f.dispatch("a");
  await f.hc((hc) => { hc.terminals = {}; });
  await f.edit("c", (state) => { state.leases[0].launching = true; });
  await f.run("reconcile");
  assert.equal((await f.state()).leases.length, 1, "hc may still be starting it");
  await f.edit("c", (state) => { state.leases[0].granted.mono_ms -= 120_000; state.leases[0].granted.at = new Date(Date.now() - 120_000).toISOString(); });
  assert.match(await f.run("reconcile"), /dispatch undone/);
  const state = await f.state();
  assert.deepEqual([state.leases.length, state.specs[0].state, (await readdir(f.path("changes", "c", "handoffs"))).includes(`${task.task_id}.yaml`)], [0, "ready", false]);
}, { enabled: false });

scenario("an unreadable launch answer adopts the worker that did start", async (f) => {
  await f.plan("c", { a: "src/a/**" });
  await f.hc((hc) => { hc.garbled = true; });
  const task = await f.dispatch("a");
  assert.deepEqual([task.runtime.address, runs(await f.hc())], ["t1", 1]);
});

scenario("a continuation hc refuses to start keeps the interrupted task", async (f) => {
  await f.plan("c", { a: "src/a/**" });
  const task = await f.dispatch("a");
  await f.hc((hc) => { hc.terminals.t1!.gone = true; hc.refuse = true; });
  assert.match(await f.run("reconcile"), /Nothing was dispatched/);
  assert.equal((await f.state()).leases[0].task_id, task.task_id);
  await f.hc((hc) => { delete hc.refuse; });
  assert.match(await f.run("reconcile"), /continued by a new worker/);
});

scenario("import killed at any moment leaves the result importable or imported", async (f) => {
  await f.plan("c", { a: "src/a/**" });
  const task = await f.dispatch("a");
  const path = await f.result(task);
  for (let delay = 40; delay <= 280; delay += 40) {
    const child = spawn(process.execPath, [cli, "import-result", "c", task.task_id, path], { cwd: f.project, env: f.env, stdio: "ignore" });
    const timer = setTimeout(() => child.kill("SIGKILL"), delay);
    await new Promise((next) => child.once("exit", next));
    clearTimeout(timer);
    await f.hc((hc) => { hc.terminals.t1!.gone = true; });
    if ((await f.state()).leases.length === 0) break;
  }
  await f.run("reconcile");
  const state = await f.state();
  assert.deepEqual([state.leases.length, state.specs[0].state, state.history.filter((event: any) => event.event === "implementation_completed").length], [0, "reviewing", 1]);
});

scenario("approve-agent and monitor read the status object hc reports", async (f) => {
  await f.plan("c", { a: "src/a/**" });
  const task = await f.dispatch("a");
  await f.hc((hc) => { hc.terminals.t1!.status = "blocked"; });
  assert.match(await f.run("monitor", "c", task.task_id), /\(t1\): blocked/);
  await f.run("approve-agent", "c", task.task_id, "--confirm");
  assert.deepEqual((await f.hc()).calls.at(-1), ["keys", "t1", "enter", "--json"]);
});

test("a lock of another machine is never broken; one of this machine is, once its process or boot is gone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "specflow-lock-"));
  const lock = join(dir, "lock");
  const stale = async (content: string) => { await writeFile(lock, content); return (await lockHolder(lock)).stale; };
  try {
    assert.equal(await stale(lockOwner()), false);
    assert.equal(await stale(`other-${hostname()}:some-boot:999999999`), false);
    assert.equal(await stale(`${hostname()}:${bootId()}:999999999`), true);
    assert.equal(await stale(`${hostname()}:earlier-boot:${process.pid}`), true);
    assert.equal(await stale("999999999"), true, "format of older runtimes");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

scenario("concurrent new respects max_active_changes, and monitor --wait does not hold the change lock", async (f) => {
  const path = f.path("config.yaml");
  const config = await f.yaml("config.yaml");
  config.execution.max_active_changes = 1;
  await writeFile(path, stringify(config));
  const results = await Promise.allSettled(["w", "x", "y", "z"].map((id) => f.run("new", id)));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const id = (await readdir(f.path("changes"), { withFileTypes: true })).find((entry) => entry.isDirectory())!.name;
  await mkdir(f.path("changes", id, "handoffs"), { recursive: true });
  await writeFile(f.path("changes", id, "handoffs", "t.yaml"), stringify({ task_id: "t", role: "implementer", runtime: { provider: "hc", address: "t1", name: "n", state: "working", command: ["x"] } }));
  await writeFile(join(f.project, ".specflow-bin", "hc"), "#!/bin/sh\nsleep 3\necho '{\"status\":\"working\"}'\n");
  let waiting = true;
  const monitor = f.run("monitor", id, "t", "--wait").finally(() => { waiting = false; });
  await new Promise((next) => setTimeout(next, 500));
  await f.run("add-spec", id, "a", "A");
  assert.ok(waiting, "add-spec finished while monitor was still waiting");
  await monitor;
});

scenario("in a shared worktree a task is not blamed for files another task delivered, but is for files it changed afterwards", async (f) => {
  for (const dir of ["a", "b"]) { await mkdir(join(f.project, "src", dir), { recursive: true }); await writeFile(join(f.project, "src", dir, "x"), "1\n"); }
  const commit = async () => { await execFile("git", ["add", "-A"], { cwd: f.project }); await execFile("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "c"], { cwd: f.project }); };
  await commit();
  await f.plan("c", { a: "src/a/**", b: "src/b/**" });
  const [a, b] = [await f.dispatch("a"), await f.dispatch("b")];
  for (const dir of ["a", "b"]) await writeFile(join(f.project, "src", dir, "x"), "2\n");
  await f.run("import-result", "c", a.task_id, await f.result(a));
  await commit();
  const path = await f.result(b);
  await writeFile(join(f.project, "src", "a", "x"), "3\n");
  await assert.rejects(() => f.run("import-result", "c", b.task_id, path), /outside its allowed_paths:\n- src\/a\/x/);
  await writeFile(join(f.project, "src", "a", "x"), "2\n");
  await f.run("import-result", "c", b.task_id, path);
}, {}, true);

const REQUIREMENT = (body: string, section = "MODIFIED") => `## ${section} Requirements\n\n### Requirement: R\n\n${body}\n`;

async function archivable(f: Fixture, id: string, deltas: Record<string, string>): Promise<void> {
  await f.run("new", id);
  for (const [domain, delta] of Object.entries(deltas)) {
    await f.run("add-spec", id, domain, domain, "--domain", domain);
    await writeFile(f.path("changes", id, "specs", `${domain}.md`), delta);
  }
  await writeFile(f.path("changes", id, "test_report.md"), "ran\n");
  await writeFile(f.path("changes", id, "reviews", "q.md"), "ok\n");
  await f.edit(id, (state) => { state.phase = "awaiting_archive_approval"; for (const spec of state.specs) Object.assign(spec, { state: "qa_passed", qa_report: "reviews/q.md" }); });
}

scenario("archive refuses to overwrite a requirement another change rewrote, until the delta is realigned", async (f) => {
  await writeFile(f.path("system-specs", "dom.md"), "# System Spec: dom\n\n## Requirements\n\n### Requirement: R\n\nbase\n");
  await archivable(f, "x1", { dom: REQUIREMENT("base plus x1") });
  await archivable(f, "x2", { dom: REQUIREMENT("base plus x2") });
  await f.run("archive", "x1");
  await assert.rejects(() => f.run("validate", "x2"), /changed in the System Spec since this change was created: R/);
  await assert.rejects(() => f.run("archive", "x2"), /changed in the System Spec since this change was created: R/);
  assert.match(await readFile(f.path("system-specs", "dom.md"), "utf8"), /base plus x1/);
  await writeFile(f.path("changes", "x2", "specs", "dom.md"), REQUIREMENT("base plus x1 plus x2"));
  await assert.rejects(() => f.run("rebase-specs", "x2", "--reason", "realigned"), /--confirm/);
  await f.run("rebase-specs", "x2", "--reason", "realigned", "--confirm");
  await f.run("archive", "x2");
  assert.match(await readFile(f.path("system-specs", "dom.md"), "utf8"), /base plus x1 plus x2/);
});

scenario("an interrupted archive finishes the decided outcome when run again, and stops if a spec moved meanwhile", async (f) => {
  await archivable(f, "x1", { one: REQUIREMENT("1", "ADDED"), two: REQUIREMENT("2", "ADDED") });
  // Interrupt between the first merged domain and the second: the second one's path cannot be replaced.
  await mkdir(f.path("system-specs", "two.md", "block"), { recursive: true });
  await assert.rejects(() => f.run("archive", "x1"));
  await rm(f.path("system-specs", "two.md"), { recursive: true });
  await assert.rejects(() => readFile(f.path("changes", "x1", "archive-journal.yaml")), /ENOENT/, "planning failed before anything was decided");

  await f.run("archive", "x1");
  const dir = (await readdir(f.path("history")))[0]!;
  assert.deepEqual((await readdir(f.path("history", dir))).filter((name) => name.includes("journal")), []);

  // Rebuild the state right after the first of two merges, as a crash would leave it.
  await archivable(f, "x2", { three: REQUIREMENT("3", "ADDED"), four: REQUIREMENT("4", "ADDED") });
  await f.run("archive", "x2");
  const { rename } = await import("node:fs/promises");
  const archived = (await readdir(f.path("history"))).find((name) => name.endsWith("x2"))!;
  await rename(f.path("history", archived), f.path("changes", "x2"));
  const output = await readFile(f.path("system-specs", "four.md"), "utf8");
  const { contentHash } = await import("./artifacts.js");
  const three = await readFile(f.path("system-specs", "three.md"), "utf8");
  await writeFile(f.path("changes", "x2", "archive-journal.yaml"), stringify({ target: archived, plans: [
    { domain: "three", output: three, actions: [], before: null, after: contentHash(three) },
    { domain: "four", output, actions: [], before: null, after: contentHash(output) },
  ] }));
  await writeFile(f.path("system-specs", "four.md"), "someone else\n");
  assert.match(await f.run("next", "x2"), /Archive was interrupted/);
  await assert.rejects(() => f.run("archive", "x2"), /system-specs\/four\.md changed since it began/);
  await rm(f.path("system-specs", "four.md"));
  await f.run("archive", "x2");
  assert.equal(await readFile(f.path("system-specs", "four.md"), "utf8"), output);
  assert.ok((await readdir(f.path("history"))).includes(archived));
});
