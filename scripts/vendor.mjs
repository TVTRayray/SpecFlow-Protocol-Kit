#!/usr/bin/env node
// Installs or upgrades this kit inside a project as .spec-workflow/: a bundled, dependency-free
// runtime plus templates and docs. The copy is read-only by contract: MANIFEST.sha256 detects
// local edits, and an upgrade refuses to overwrite them without --force.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmod, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const kit = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = ".spec-workflow";
const MANIFEST = "MANIFEST.sha256";

function fail(message) {
  console.error(`vendor: ${message}`);
  process.exit(1);
}

async function exists(path) {
  try { await stat(path); return true; } catch { return false; }
}

async function files(root, dir = root) {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(entries.map((entry) => entry.isDirectory() ? files(root, join(dir, entry.name)) : [relative(root, join(dir, entry.name))]));
  return nested.flat().sort();
}

async function sha256(path) {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function manifestProblems(installed) {
  const path = join(installed, MANIFEST);
  if (!(await exists(path))) return ["MANIFEST.sha256 is missing"];
  const expected = new Map((await readFile(path, "utf8")).split("\n").filter(Boolean).map((line) => {
    const [hash, ...name] = line.split("  ");
    return [name.join("  "), hash];
  }));
  const actual = (await files(installed)).filter((file) => file !== MANIFEST);
  const problems = [];
  for (const file of actual) {
    if (!expected.has(file)) problems.push(`added: ${file}`);
    else if (expected.get(file) !== await sha256(join(installed, file))) problems.push(`modified: ${file}`);
  }
  for (const file of expected.keys()) if (!actual.includes(file)) problems.push(`removed: ${file}`);
  return problems;
}

function git(...args) {
  return execFileSync("git", args, { cwd: kit, encoding: "utf8" }).trim();
}

const args = process.argv.slice(2);
const force = args.includes("--force");
const allowDirty = args.includes("--allow-dirty");
const unknown = args.filter((arg) => arg.startsWith("--") && !["--force", "--allow-dirty"].includes(arg));
const positional = args.filter((arg) => !arg.startsWith("--"));
if (unknown.length || positional.length !== 1) fail("usage: npm run vendor -- <project-path> [--force] [--allow-dirty]");

// npm run executes in the kit directory; INIT_CWD keeps relative paths relative to where the user ran it.
const project = resolve(process.env.INIT_CWD ?? process.cwd(), positional[0]);
if (!(await exists(project)) || !(await stat(project)).isDirectory()) fail(`${project} is not a directory.`);
if (project === kit) fail("refusing to vendor the kit into itself.");

let commit = "unknown";
let dirty = false;
try {
  commit = git("rev-parse", "--short", "HEAD");
  dirty = git("status", "--porcelain").length > 0;
} catch {
  if (!allowDirty) fail("the kit is not a git checkout; pass --allow-dirty to vendor an untracked build.");
}
if (dirty && !allowDirty) fail("the kit has uncommitted changes, so VERSION could not name what is installed. Commit first, or pass --allow-dirty.");

const target = join(project, DIR);
const installedBefore = await exists(target);
if (installedBefore) {
  const problems = await manifestProblems(target);
  if (problems.length && !force) {
    fail(`${target} differs from its manifest; project changes belong in .specflow/config.yaml or upstream in the kit.\n  ${problems.slice(0, 20).join("\n  ")}\nRe-run with --force to discard them.`);
  }
}

const staging = join(project, `${DIR}.staging-${process.pid}`);
await rm(staging, { recursive: true, force: true });
try {
  await build({
    entryPoints: [join(kit, "src", "cli.ts")],
    outfile: join(staging, "dist", "specflow.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    legalComments: "none",
    // yaml's node build is CommonJS; give its require() calls a real require inside the ESM bundle.
    banner: { js: 'import { createRequire as __specflowCreateRequire } from "node:module"; const require = __specflowCreateRequire(import.meta.url);' },
    logLevel: "error",
  });
  await cp(join(kit, "02-project-template"), join(staging, "02-project-template"), { recursive: true });
  for (const section of ["01-methodology", "03-guides"]) await cp(join(kit, section), join(staging, "docs", section), { recursive: true });
  await mkdir(join(staging, "bin"), { recursive: true });
  await writeFile(join(staging, "bin", "specflow"), '#!/bin/sh\nexec node "$(dirname "$0")/../dist/specflow.mjs" "$@"\n');
  await chmod(join(staging, "bin", "specflow"), 0o755);
  const version = { kit: "specflow-protocol-kit", commit, dirty, installed_at: new Date().toISOString() };
  await writeFile(join(staging, "VERSION"), `${Object.entries(version).map(([key, value]) => `${key}: ${value}`).join("\n")}\n`);
  await writeFile(join(staging, "README.md"), [
    "# .spec-workflow",
    "",
    "Vendored SpecFlow runtime. **Do not edit files here**: `MANIFEST.sha256` records every file, and an upgrade refuses to overwrite local edits.",
    "",
    "- Run: `.spec-workflow/bin/specflow <command>` from the project root (`help` lists commands, `version` shows what is installed).",
    "- Project data and settings live in `.specflow/` (config, changes, system specs, `ORCHESTRATOR.md`).",
    "- Project-specific behaviour goes into `.specflow/config.yaml` (for example `hc.prompt_append`, `hc.spec_args`, `execution.implementer_paths`).",
    "- To change the runtime itself, change the kit, then reinstall from the kit: `npm run vendor -- <project-path>`.",
    "- Docs: `docs/01-methodology/` (protocol, state machine, role prompts) and `docs/03-guides/` (orchestrator runbook, configuration).",
    "",
  ].join("\n"));
  const manifest = await Promise.all((await files(staging)).map(async (file) => `${await sha256(join(staging, file))}  ${file}`));
  await writeFile(join(staging, MANIFEST), `${manifest.join("\n")}\n`);

  const retired = join(project, `${DIR}.old-${process.pid}`);
  if (installedBefore) await rename(target, retired);
  try { await rename(staging, target); }
  catch (error) { if (installedBefore) await rename(retired, target); throw error; }
  await rm(retired, { recursive: true, force: true });
} finally {
  await rm(staging, { recursive: true, force: true });
}

console.log(`${installedBefore ? "Upgraded" : "Installed"} ${target} (kit ${commit}${dirty ? ", dirty" : ""}).`);

// Claude Code entry points for the orchestrator. They live in the project's own .claude/commands/, outside the
// vendored copy, so a project may edit them: install missing ones, and only report ones that differ.
const COMMANDS = { "sf-start.md": "orchestrator-start.command.md", "sf-resume.md": "orchestrator-resume.command.md" };
const commandsDir = join(project, ".claude", "commands");
for (const [name, source] of Object.entries(COMMANDS)) {
  const template = await readFile(join(target, "02-project-template", source), "utf8");
  const installed = join(commandsDir, name);
  if (!(await exists(installed))) {
    await mkdir(commandsDir, { recursive: true });
    await writeFile(installed, template);
    console.log(`Installed .claude/commands/${name}`);
  } else if ((await readFile(installed, "utf8")) !== template) {
    console.log(`Kept .claude/commands/${name} (differs from .spec-workflow/02-project-template/${source}; merge by hand if needed)`);
  }
}

if (!(await exists(join(project, ".specflow")))) {
  console.log("Next: in the orchestrator agent, run /sf-start <prd-path> (Claude Code), or have it follow .spec-workflow/docs/03-guides/bootstrap.md.");
}
console.log("Commit .spec-workflow/ and .claude/commands/ with the project so every checkout and worktree runs the same runtime.");
