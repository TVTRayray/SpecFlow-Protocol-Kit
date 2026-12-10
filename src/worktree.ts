import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { type Config } from "./config.js";
import { git } from "./scope.js";
import { changeDir } from "./store.js";
import { exists, fail } from "./util.js";

// The project's single review worktree: a detached checkout of the reviewed commit, reused so build caches survive.
// It belongs to the runtime; preparing it discards whatever the previous reviewer left there.
export function reviewWorktreePath(config: Config, project: string): string {
  const root = config.execution?.worktree_dir ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "specflow");
  return join(resolve(project, root), `${basename(project)}-${createHash("sha256").update(project).digest("hex").slice(0, 8)}`, "review");
}

async function commonDir(cwd: string): Promise<string> {
  return resolve(cwd, (await git(["rev-parse", "--git-common-dir"], cwd)).trim());
}

// Returns the project directory inside the worktree (the project may be below the git top level).
export async function prepareReviewWorktree(config: Config, project: string, commit: string): Promise<string> {
  const path = reviewWorktreePath(config, project);
  const top = (await git(["rev-parse", "--show-toplevel"], project)).trim();
  if (await exists(path)) {
    const [own, inside] = [await commonDir(project), (await git(["rev-parse", "--show-toplevel"], path).catch(() => "")).trim()];
    if (inside !== path || await commonDir(path) !== own) fail(`${path} is not this project's review worktree; move it away.`);
    await git(["checkout", "--quiet", "--force", "--detach", commit], path);
    await git(["clean", "-fdq"], path);
  } else {
    await mkdir(dirname(path), { recursive: true });
    await git(["worktree", "add", "--quiet", "--force", "--detach", path, commit], project);
  }
  return join(path, relative(top, project));
}

export async function headCommit(project: string): Promise<string> {
  return (await git(["rev-parse", "--verify", "HEAD"], project).catch(() => fail("execution.pipeline needs a git repository with at least one commit."))).trim();
}

// The last commit that recorded the change's state: `specflow commit` saves the state first and commits it with the
// accepted files, so this commit contains every implementation committed so far. Reviews are pinned to it.
export async function changeCommit(project: string, changeId: string): Promise<string> {
  const state = join(changeDir(changeId, project), "state.yaml");
  return (await git(["log", "-1", "--format=%H", "--", state], project)).trim() || headCommit(project);
}
