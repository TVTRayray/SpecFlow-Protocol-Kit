import { execFile as execFileCallback } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { parse, stringify } from "yaml";

export const execFile = promisify(execFileCallback);
export const cli = join(process.cwd(), "dist", "cli.js");

// A stateful hc: terminals live in hc.json, so tests can put a worker to sleep, fail it or lose it.
const HC = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const file = path.join(__dirname, "hc.json"), args = process.argv.slice(2);
const hc = JSON.parse(fs.readFileSync(file, "utf8"));
const save = () => fs.writeFileSync(file, JSON.stringify(hc));
const refuse = (code, kind) => { process.stderr.write(JSON.stringify({ error: { kind } })); process.exit(code); };
hc.calls.push(args); save();
if (hc.down) refuse(1, "core_unreachable");
const label = (name) => { const item = args.find((arg) => arg.startsWith(name + "=")); return item && item.slice(name.length + 1); };
if (args[0] === "run") {
  if (hc.refuse) refuse(1, "spawn_failed");
  const address = "t" + (Object.keys(hc.terminals).length + 1);
  hc.terminals[address] = { status: "working", task: label("specflow.task"), prompt: args.at(-1) }; save();
  if (hc.hang) setTimeout(() => {}, 60000);
  else if (hc.garbled) console.log("not json");
  else console.log(JSON.stringify({ address }));
} else if (args[0] === "ls") {
  console.log(JSON.stringify({ terminals: Object.entries(hc.terminals).filter(([, t]) => t.task === label("specflow.task")).map(([address]) => ({ address, name: "w" })) }));
} else {
  const terminal = hc.terminals[args[1]];
  if (!terminal || terminal.gone) refuse(3, "not_found");
  if (args[0] === "kill") { terminal.gone = true; save(); }
  console.log(JSON.stringify({ address: args[1], state: "live", status: { app: "x", state: terminal.status } }));
}
`;

export interface Hc { terminals: Record<string, { status: string; task?: string; prompt?: string; gone?: boolean }>; calls: string[][]; down?: boolean; refuse?: boolean; hang?: boolean; garbled?: boolean }

export class Fixture {
  constructor(readonly project: string, readonly env: NodeJS.ProcessEnv) {}

  static async create(recovery: Record<string, unknown> = {}, git = false): Promise<Fixture> {
    const project = await mkdtemp(join(tmpdir(), "specflow-recovery-"));
    const bin = join(project, ".specflow-bin");
    await mkdir(bin);
    await writeFile(join(bin, "hc"), HC);
    await chmod(join(bin, "hc"), 0o755);
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_RUNTIME_DIR: join(bin, "run") };
    delete env.HC_TERMINAL_ID;
    const self = new Fixture(project, env);
    await self.hc({ terminals: {}, calls: [] });
    if (git) { await execFile("git", ["init", "-q"], { cwd: project }); await writeFile(join(project, ".gitignore"), ".specflow-bin/\n"); }
    await self.run("init", ".");
    const path = join(project, ".specflow", "config.yaml");
    const config = parse(await readFile(path, "utf8"));
    Object.assign(config.execution, { sequential_specs: false, auto_start_next_ready_spec: false, max_active_changes: 5, max_parallel_workers: 9 });
    config.agents = { hc: { adapter: "hc" } };
    config.routing = { planner: "manual", implementer: "hc", reviewer: "hc" };
    config.hc = { report_to: "orchestrator" };
    config.recovery = { enabled: true, auto_import: ["implementer", "reviewer"], stable_seconds: 0, ...recovery };
    await writeFile(path, stringify(config));
    return self;
  }

  async run(...args: string[]): Promise<string> {
    return (await execFile(process.execPath, [cli, ...args], { cwd: this.project, env: this.env })).stdout;
  }

  async plan(id: string, specs: Record<string, string>): Promise<void> {
    await this.run("new", id);
    for (const [spec, path] of Object.entries(specs)) await this.run("add-spec", id, spec, spec, "--path", path);
    await this.run("submit-plan", id);
    await this.run("approve", id);
  }

  path(...parts: string[]): string { return join(this.project, ".specflow", ...parts); }
  async yaml(...parts: string[]): Promise<any> { return parse(await readFile(this.path(...parts), "utf8")); }
  state(id = "c"): Promise<any> { return this.yaml("changes", id, "state.yaml"); }

  async config(change: (config: any) => void): Promise<void> {
    const config = await this.yaml("config.yaml");
    change(config);
    await writeFile(this.path("config.yaml"), stringify(config));
  }

  async hc(value?: Hc | ((hc: Hc) => void)): Promise<Hc> {
    const file = join(this.project, ".specflow-bin", "hc.json");
    if (value && typeof value !== "function") await writeFile(file, JSON.stringify(value));
    const hc = JSON.parse(await readFile(file, "utf8")) as Hc;
    if (typeof value === "function") { value(hc); await writeFile(file, JSON.stringify(hc)); }
    return hc;
  }

  async dispatch(spec: string, role = "implementer"): Promise<any> {
    await this.run("dispatch", "c", role, "--spec", spec);
    return this.task((await this.state()).leases.find((lease: any) => lease.spec_id === spec && lease.role === role).task_id);
  }

  task(id: string): Promise<any> { return this.yaml("changes", "c", "handoffs", `${id}.yaml`); }

  async result(task: any): Promise<string> {
    const path = this.path("changes", "c", "handoffs", `${task.task_id}.result.yaml`);
    await writeFile(path, stringify({ task_id: task.task_id, lease_id: task.lease_id, outcome: "completed", summary: "s", evidence: { changed_files: ["x"], test_results: ["ok"] } }));
    return path;
  }

  async edit(id: string, change: (state: any) => void): Promise<void> {
    const state = await this.state(id);
    change(state);
    await writeFile(this.path("changes", id, "state.yaml"), stringify(state));
  }

  done(): Promise<void> { return rm(this.project, { recursive: true, force: true }); }
}

export function scenario(name: string, body: (fixture: Fixture) => Promise<void>, recovery?: Record<string, unknown>, git = false): void {
  test(name, async () => {
    const fixture = await Fixture.create(recovery, git);
    try { await body(fixture); } finally { await fixture.done(); }
  });
}

export const runs = (hc: Hc) => hc.calls.filter((call) => call[0] === "run").length;
