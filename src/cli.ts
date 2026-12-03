#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type Role, type SubagentRole } from "./state.js";
import { commandArchive, commandRebaseSpecs } from "./commands/archive.js";
import { commandApproveAgent, commandCommit, commandContinue, commandDispatch, commandDispatchSubagent, commandImportResult, commandMonitor, commandPrompt, commandReopenQa } from "./commands/execute.js";
import { commandAddPath, commandAddSpec, commandApprove, commandInit, commandNew, commandResolve, commandSetDomain, commandSubmitPlan } from "./commands/plan.js";
import { commandReconcile } from "./commands/reconcile.js";
import { commandBrief, commandNext, commandStatus, commandValidate } from "./commands/report.js";
import { withChangeLock, withProjectLock } from "./store.js";
import { exists, fail, runtimeRoot } from "./util.js";

function usage(): string {
  return `SpecFlow v0.1

Usage:
  specflow version
  specflow init [path]
  specflow new <change-id> [--prd <path> ...] [--label <label> ...]
  specflow add-spec <change-id> <spec-id> <title> [--depends-on <spec-id> ...] [--path <glob> ...] [--domain <system-spec-domain>] [--release <qa_passed|implemented>]
  specflow rebase-specs <change-id> --reason <text> --confirm
  specflow set-domain <change-id> <spec-id> <system-spec-domain>
  specflow add-path <change-id> <spec-id> --path <glob> [--path <glob> ...] --reason <text> --confirm
  specflow submit-plan <change-id>
  specflow status [change-id]
  specflow brief [change-id] [--events <n>]
  specflow next [change-id] [--json]
  specflow validate [change-id]
  specflow approve <change-id>
  specflow resolve <change-id> [--spec <spec-id>] <previous|planning|ready|repairing|reviewing|cancelled> [--reason <text>]
  specflow reopen-qa <change-id> --spec <spec-id> --reason <text> --confirm
  specflow dispatch <change-id> <planner|implementer|reviewer> [--spec <spec-id>] [--allow-fallback]
  specflow dispatch-subagent <change-id> <codebase_researcher|test_auditor|independent_reviewer> [--spec <spec-id>] [--task <text>]
  specflow monitor <change-id> <task-id> [--wait] [--timeout <ms>]
  specflow approve-agent <change-id> <task-id> [--key <key>] --confirm
  specflow prompt <change-id> <task-id>
  specflow import-result <change-id> <task-id> <result.yaml>
  specflow commit <change-id> [--task <task-id>] -m <message>
  specflow continue <change-id> <task-id>
  specflow reconcile [change-id]
  specflow archive <change-id>`;
}

// Commands that read-modify-write a change hold its lock; read-only commands (status, brief, next, prompt) do not.
const MUTATING = new Set(["add-spec", "set-domain", "rebase-specs", "add-path", "submit-plan", "approve", "resolve", "reopen-qa", "dispatch", "dispatch-subagent", "approve-agent", "import-result", "commit", "continue", "archive"]);

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command && MUTATING.has(command) && args[0] && !args[0].startsWith("--")) return withChangeLock(args[0], () => route(command, args));
  return route(command, args);
}

async function route(command: string | undefined, args: string[]): Promise<void> {
  if (!command || ["help", "--help", "-h"].includes(command)) return console.log(usage());
  if (["version", "--version", "-V"].includes(command)) {
    // A vendored runtime (.spec-workflow/) carries VERSION; a kit checkout does not.
    const versionFile = join(runtimeRoot, "VERSION");
    return console.log(await exists(versionFile) ? (await readFile(versionFile, "utf8")).trimEnd() : `kit checkout: ${runtimeRoot}`);
  }
  if (command === "init") return commandInit(args[0]);
  if (command === "new") {
    const [changeId, ...rest] = args;
    if (!changeId) fail("new requires <change-id>.");
    const prds = rest.flatMap((value, index) => value === "--prd" ? [rest[index + 1]] : []).filter(Boolean);
    const labels = rest.flatMap((value, index) => value === "--label" ? [rest[index + 1]] : []).filter((value): value is string => Boolean(value));
    return withProjectLock(() => commandNew(changeId, prds, labels));
  }
  if (command === "add-spec") {
    const [changeId, specId, title, ...rest] = args;
    const dependencies = rest.flatMap((value, index) => value === "--depends-on" ? [rest[index + 1]] : []).filter((value): value is string => Boolean(value));
    const paths = rest.flatMap((value, index) => value === "--path" ? [rest[index + 1]] : []).filter((value): value is string => Boolean(value));
    const domainAt = rest.indexOf("--domain");
    const releaseAt = rest.indexOf("--release");
    return commandAddSpec(changeId ?? fail("add-spec requires <change-id>."), specId ?? fail("add-spec requires <spec-id>."), title ?? fail("add-spec requires <title>."), dependencies, paths, domainAt >= 0 ? rest[domainAt + 1] ?? "" : undefined, releaseAt >= 0 ? rest[releaseAt + 1] ?? "" : undefined);
  }
  if (command === "set-domain") {
    const [changeId, specId, domain] = args;
    return commandSetDomain(changeId ?? fail("set-domain requires <change-id>."), specId ?? fail("set-domain requires <spec-id>."), domain ?? fail("set-domain requires <domain>."));
  }
  if (command === "add-path") {
    const [changeId, specId, ...rest] = args;
    const paths = rest.flatMap((value, index) => value === "--path" ? [rest[index + 1]] : []).filter((value): value is string => Boolean(value));
    const reasonAt = rest.indexOf("--reason");
    return commandAddPath(changeId ?? fail("add-path requires <change-id>."), specId ?? fail("add-path requires <spec-id>."), paths, reasonAt >= 0 ? rest[reasonAt + 1] ?? "" : "", rest.includes("--confirm"));
  }
  if (command === "submit-plan") return commandSubmitPlan(args[0] ?? fail("submit-plan requires <change-id>."));
  if (command === "status") return commandStatus(args[0]);
  if (command === "next") {
    const changeId = args.find((value) => !value.startsWith("--"));
    return commandNext(changeId, args.includes("--json"));
  }
  if (command === "brief") {
    const eventsAt = args.indexOf("--events");
    const count = eventsAt >= 0 ? Number(args[eventsAt + 1]) : 10;
    if (!Number.isInteger(count) || count < 0) fail("--events must be a non-negative integer.");
    const changeId = args.find((value, index) => !value.startsWith("--") && (eventsAt < 0 || index !== eventsAt + 1));
    return commandBrief(changeId, count);
  }
  if (command === "rebase-specs") {
    const reasonAt = args.indexOf("--reason");
    return commandRebaseSpecs(args[0] ?? fail("rebase-specs requires <change-id>."), reasonAt >= 0 ? args[reasonAt + 1] ?? "" : "", args.includes("--confirm"));
  }
  if (command === "validate") return commandValidate(args[0]);
  if (command === "approve") return withProjectLock(() => commandApprove(args[0] ?? fail("approve requires <change-id>.")));
  if (command === "resolve") {
    const [changeId, target, ...rest] = args;
    const words = [target, ...rest];
    const valueOf = (flag: string) => { const at = words.indexOf(flag); return at >= 0 ? words[at + 1] ?? "" : undefined; };
    const flagValues = new Set(["--reason", "--spec"].map((flag) => words.indexOf(flag) + 1).filter((index) => index > 0));
    const positional = words.find((word, index) => word !== undefined && !word.startsWith("--") && !flagValues.has(index));
    return commandResolve(changeId ?? fail("resolve requires <change-id>."), positional ?? fail("resolve requires <target>."), valueOf("--reason") ?? "", valueOf("--spec"));
  }
  if (command === "dispatch") {
    const [changeId, role, ...rest] = args;
    const specAt = rest.indexOf("--spec");
    return commandDispatch(changeId ?? fail("dispatch requires <change-id>."), role as Role, specAt >= 0 ? rest[specAt + 1] : undefined, rest.includes("--allow-fallback"));
  }
  if (command === "dispatch-subagent") {
    const [changeId, subagentRole, ...rest] = args;
    const specAt = rest.indexOf("--spec");
    const taskAt = rest.indexOf("--task");
    return commandDispatchSubagent(changeId ?? fail("dispatch-subagent requires <change-id>."), subagentRole as SubagentRole, specAt >= 0 ? rest[specAt + 1] : undefined, taskAt >= 0 ? rest[taskAt + 1] ?? "" : "");
  }
  if (command === "monitor") {
    const [changeId, taskId, ...rest] = args;
    const timeoutAt = rest.indexOf("--timeout");
    return commandMonitor(changeId ?? fail("monitor requires <change-id>."), taskId ?? fail("monitor requires <task-id>."), rest.includes("--wait"), timeoutAt >= 0 ? rest[timeoutAt + 1] ?? "30000" : "30000");
  }
  if (command === "approve-agent") {
    const [changeId, taskId, ...rest] = args;
    const keyAt = rest.indexOf("--key");
    return commandApproveAgent(changeId ?? fail("approve-agent requires <change-id>."), taskId ?? fail("approve-agent requires <task-id>."), keyAt >= 0 ? rest[keyAt + 1] ?? "enter" : "enter", rest.includes("--confirm"));
  }
  if (command === "prompt") return commandPrompt(args[0] ?? fail("prompt requires <change-id>."), args[1] ?? fail("prompt requires <task-id>."));
  if (command === "reopen-qa") {
    const [changeId, ...rest] = args;
    const specAt = rest.indexOf("--spec");
    const reasonAt = rest.indexOf("--reason");
    const spec = specAt >= 0 ? rest[specAt + 1] : undefined;
    const reason = reasonAt >= 0 ? rest[reasonAt + 1] : undefined;
    return commandReopenQa(changeId ?? fail("reopen-qa requires <change-id>."), spec?.startsWith("--") ? "" : spec ?? "", reason?.startsWith("--") ? "" : reason ?? "", rest.includes("--confirm"));
  }
  if (command === "import-result") return commandImportResult(args[0] ?? fail("import-result requires <change-id>."), args[1] ?? fail("import-result requires <task-id>."), args[2] ?? fail("import-result requires <result.yaml>."));
  if (command === "continue") return commandContinue(args[0] ?? fail("continue requires <change-id>."), args[1] ?? fail("continue requires <task-id>."));
  if (command === "commit") {
    const valueOf = (flag: string) => { const at = args.indexOf(flag); return at >= 0 ? args[at + 1] : undefined; };
    return commandCommit(args[0] ?? fail("commit requires <change-id>."), valueOf("-m") ?? "", valueOf("--task"));
  }
  if (command === "reconcile") return commandReconcile(args[0]);
  if (command === "archive") return commandArchive(args[0] ?? fail("archive requires <change-id>."));
  fail(`Unknown command: ${command}\n\n${usage()}`);
}

main().catch((error: unknown) => {
  console.error(`specflow: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
