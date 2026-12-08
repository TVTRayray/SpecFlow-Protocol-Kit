import { type Role, type SubagentRole } from "./state.js";
import { type HcRuntime } from "./hc.js";
import { type ScopeBaseline } from "./scope.js";
import { fail } from "./util.js";

export type Verdict = "pass" | "repair" | "escalation";

export interface Task {
  task_id: string;
  change_id: string;
  role: Role | "subagent";
  target_spec?: string;
  adapter: string;
  lease_id: string;
  // Change artifacts to work from, relative to the change folder.
  inputs: string[];
  // Read-only references outside the change, relative to the project root (e.g. the current System Spec).
  context?: string[];
  allowed_paths: string[];
  expected_outputs: string[];
  test_commands: string[];
  next_on_success: string;
  subagents: "forbidden" | "orchestrator_only";
  subagent_role?: SubagentRole;
  runtime?: HcRuntime;
  scope_baseline?: ScopeBaseline;
  dispatched_at?: string;
  // The in-scope files an accepted result left behind, so tasks that ran alongside are not blamed for them.
  imported?: { at: string; files: Record<string, string | null> };
  // Pipeline reviewer: works in a detached worktree of `commit`; every artifact stays in the project at control_root.
  workspace?: string;
  control_root?: string;
  commit?: string;
  rechecks?: string[];
  // The interrupted task this one continues in the same working copy, and how often that has happened.
  continues?: string;
  attempt?: number;
}

export interface Result {
  task_id: string;
  lease_id: string;
  outcome: "completed" | "blocked" | "needs_decision";
  summary?: string;
  evidence?: { changed_files?: string[]; test_results?: string[] };
  unresolved_issues?: string[];
  requested_transition?: string;
  verdict?: Verdict;
  category?: string;
  // Planner only: the specs to register when the plan is submitted.
  proposed_specs?: Array<{ id: string; title: string; depends_on?: string[]; paths?: string[]; domain?: string; release?: string }>;
}

export function taskPrompt(task: Task): string {
  // A task in its own worktree reaches the project's artifacts by absolute path.
  const root = task.workspace ? `${task.control_root}/` : "";
  const inputs = task.inputs.map((input) => `${root}.specflow/changes/${task.change_id}/${input}`).join("、");
  const readOnly = task.role === "subagent" ? "这是只读辅助任务，不得修改任何项目文件、创建 subagent 或推进状态。" : "";
  // Workers run near their context limit mostly from what they read, not from what they write: say how to read.
  const reading = `阅读要节省上下文：${task.target_spec ? `proposal、tasks、design 等是整个 change 的文档，先 grep -n 定位与 ${task.target_spec} 相关的章节，只读这些行；` : ""}源码先用 grep -n、wc -l 定位，再按行号读需要的片段，不要整份输出长文件；同一文件或图片不要重复读；已自动加载的项目指令文件（如 CLAUDE.md）不要再读。`;
  return `你正在执行 SpecFlow 工作单。角色：${task.role}${task.subagent_role ? `（${task.subagent_role}）` : ""}。任务包：${root}.specflow/changes/${task.change_id}/handoffs/${task.task_id}.yaml。输入：${inputs}。${task.context?.length ? `参考（只读，项目根相对路径）：${task.context.map((path) => `${root}${path}`).join("、")}。` : ""}允许修改：${task.allowed_paths.map((path) => `${root}${path}`).join("、") || "无"}。${task.workspace ? `工作目录 ${task.workspace} 是被审提交 ${task.commit} 的独立 worktree：在其中阅读、构建和跑测试，不得改动或新增未被忽略的文件（探针放系统临时目录），也不要使用其中的 .specflow；任务包、报告与结果只用上面的绝对路径。` : ""}${task.rechecks?.length ? `上游 ${task.rechecks.join("、")} 在本 spec 实现之后又做过返修：逐项确认本 spec 对它们的使用仍然成立。` : ""}${readOnly}${reading}${task.continues ? `这是续作单：前一任务 ${task.continues} 因中断未交付。先用 git status / git diff 盘点工作区中已有的改动，确认无误后在其基础上继续，不要从头重做；不要使用前一任务的 task_id 或 lease_id。` : ""}禁止创建 subagent。完成后创建 ${root}.specflow/changes/${task.change_id}/handoffs/${task.task_id}.result.yaml，字段：task_id: ${task.task_id}、lease_id: ${task.lease_id}、outcome（completed | blocked | needs_decision）、summary、evidence.changed_files、evidence.test_results（implementer completed 时两者必填）、unresolved_issues${task.role === "planner" ? "、proposed_specs（completed 时必填：拆出的每个 spec 一项，字段 id（kebab-case，对应 specs/<id>.md）、title、depends_on（spec id 列表，不得成环），可选 paths（该 spec 的 implementer 写入范围 glob）、domain（归档合并的 System Spec domain，默认等于 id）、release（qa_passed 默认；仅当返修不太可能影响下游时写 implemented，表示依赖它的 spec 可在它 QA 通过前开始实现；安全、审批、数据迁移与数据删除类必须保持 qa_passed））" : ""}${task.role === "reviewer" ? "、verdict（pass | repair | escalation）、category（repair/escalation 时必填，取 QA 报告模板中的分类）" : ""}；reviewer 还必须填写 ${root}.specflow/changes/${task.change_id}/reviews/${task.task_id}.md。遇到需求歧义、架构/安全风险或权限外工作时写 needs_decision 并停止。`;
}

export function validateResult(task: Task, result: Result): void {
  if (!(["completed", "blocked", "needs_decision"] as const).includes(result.outcome)) fail("Result outcome must be completed, blocked, or needs_decision.");
  if (task.role === "implementer" && result.outcome === "completed") {
    if (!(result.evidence?.changed_files ?? []).length) fail("Implementer result must include evidence.changed_files.");
    if (!(result.evidence?.test_results ?? []).length) fail("Implementer result must include evidence.test_results.");
  }
  if (task.role === "reviewer" && result.outcome === "completed" && !(["pass", "repair", "escalation"] as const).includes(result.verdict as Verdict)) fail("Reviewer result must include verdict: pass, repair, or escalation.");
}
