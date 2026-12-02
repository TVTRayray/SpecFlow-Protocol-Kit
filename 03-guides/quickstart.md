# 快速上手：一个变更，无需手动切换角色

本指南描述 SpecFlow v0.1 的实际交互。它提供本地 runtime 与 Manual Adapter；仍可由 `operator_runtime` 代表团队完成跨工具的人工交接。

先在基准仓库把 runtime 安装进业务项目（之后升级也是同一条命令）：

```bash
npm install
npm run vendor -- /path/to/your-project
```

下文的 `node /path/to/specflow-protocol-kit/dist/cli.js` 在业务项目中均可写作 `.spec-workflow/bin/specflow`。

**用主控 Agent 启动（推荐）**：安装后在主控终端运行 `/sf-start docs/prd.md`（`vendor` 已把 `sf-start` / `sf-resume` 装进 `.claude/commands/`）。主控会按 [Bootstrap](bootstrap.md) 完成第 1–2 节的工作：初始化、从仓库起草配置、拆分 change，经你确认后创建第一个 change 并派发 planner。下文是同样流程的手动版本，便于理解每一步。

## 1. 初始化项目

在业务仓库根目录创建 `.specflow/`，复制以下模板：

```bash
.spec-workflow/bin/specflow init
```

```text
.specflow/config.yaml                 ← config.template.yaml
.specflow/state.yaml                  ← 派生项目索引，复制 project-state.template.yaml
.specflow/ORCHESTRATOR.md             ← orchestrator.template.md（主控 Agent 的项目规则）
.specflow/system-specs/
.specflow/changes/
```

将 [`AGENT.md`](../02-project-template/AGENT.md) 的约束合并到你使用的每个工具的项目指令文件中，并填写项目技术规则。

## 2. 创建并规划变更

创建 change：

```bash
node /path/to/specflow-protocol-kit/dist/cli.js new add-team-permissions --prd docs/prd.md --prd docs/admin-prd.md --label security
```

PRD 必须是项目内已存在的文件，runtime 记录其项目根相对路径，并作为只读参考交给 planner。格式不强制，推荐按 [`prd.template.md`](../02-project-template/prd.template.md) 写齐目标、范围与非目标、需求与验收、约束、未决问题五项；涉及界面时可附低保真草图（可选）。

Planner 创建或完善 proposal、Delta Specs、tasks，以及必要时的 design，并在 `result.yaml` 的 `proposed_specs` 中列出拆出的 spec：

```yaml
proposed_specs:
  - { id: roles, title: 角色与权限模型, depends_on: [] }
  - { id: member-ui, title: 成员管理界面, depends_on: [roles], paths: ["web/**", "e2e/**"] }
```

导入 planner 结果（`import-result`）时 runtime 按 `proposed_specs` 登记 spec 并提交计划。整批先校验：id 为 kebab-case 且不重复、`depends_on` 指向已登记或同批的 spec、依赖无环；不合法时拒绝导入并给出原因。导入后仍没有任何 spec 时也拒绝导入，change 留在 `planning`。planner 已写好的 `specs/<id>.md` 不会被覆盖。

不经 planner 结果、手动规划时，由 operator 登记 spec 再提交（`add-spec` 同样保留已存在的 spec 文件，只在缺失时写模板）：

```bash
node /path/to/specflow-protocol-kit/dist/cli.js add-spec add-team-permissions roles "角色与权限模型"
node /path/to/specflow-protocol-kit/dist/cli.js add-spec add-team-permissions member-ui "成员管理界面" --depends-on roles --path "web/**" --path "e2e/**"
node /path/to/specflow-protocol-kit/dist/cli.js submit-plan add-team-permissions
```

状态此时变为 `awaiting_plan_approval`。人不同意计划时用 `resolve add-team-permissions planning --reason "..."` 退回 `planning`，补充或修改后重新提交。

用户只需审阅摘要并批准：

```bash
node /path/to/specflow-protocol-kit/dist/cli.js approve add-team-permissions
```

`operator_runtime` 是命令的操作者，不是普通 Planner/Implementer/Reviewer；它负责检查工件、记录 history、签发 lease 和推进状态。

## 3. 实现、验收与修复

runtime 选择依赖已满足的 spec，签发 implementer lease，并按 `routing` 选择 Agent。Implementer 只提交 result report；随后 Reviewer 验证 Delta Spec、diff 和测试证据。

派发后可生成适用于任意 Agent 工具的提示词：

```bash
node /path/to/specflow-protocol-kit/dist/cli.js dispatch add-team-permissions implementer --spec roles
node /path/to/specflow-protocol-kit/dist/cli.js prompt add-team-permissions <task-id>
```

将 `prompt` 的输出粘贴到 Codex、Claude Code、Cursor 或其他工具中。若将对应 role 的 adapter 配置为 `hc`，dispatch 会用 herdr-core 在后台终端直接启动 Agent（任务提示词作为启动参数），见 [配置参考](configuration.md) 的 hc adapter 一节；hc 启动失败时 dispatch 报错且不派发，加 `--allow-fallback` 才改为上述手动流程。

hc worker 的状态可主动探查并记录：

```bash
node /path/to/specflow-protocol-kit/dist/cli.js monitor add-team-permissions <task-id>
```

若返回 `blocked`，先查看 worker 屏幕上的权限请求：

```bash
hc read <address> --lines 0
```

确认权限后再显式批准（默认发送 Enter）：

```bash
node /path/to/specflow-protocol-kit/dist/cli.js approve-agent add-team-permissions <task-id> --confirm
```

执行者完成后，operator_runtime 导入其 result：

```bash
node /path/to/specflow-protocol-kit/dist/cli.js import-result add-team-permissions <task-id> /path/to/result.yaml
```

导入前 runtime 会核对：result 的 `task_id`/`lease_id`、任务自派发以来改动的文件都在 `allowed_paths` 内（项目须为 git 工作区），以及 reviewer 的 QA 报告 Verdict 与 result 一致。任一不满足即拒绝导入，状态不变。

- QA `pass`：该 spec 成为 `qa_passed`，runtime 自动开始下一个可执行 spec。
- QA `repair`：若原因符合 `auto_repair` 且未超过次数，runtime 只把 QA 缺陷回交给 Implementer。
- QA `escalation`：该 spec 变为 `decision_required`，用户决定后才继续；其他不依赖它的 spec 不受影响。

用户随时查看：

```bash
node /path/to/specflow-protocol-kit/dist/cli.js status
```

主控会话（或重启后的新会话）恢复上下文时，不需要读完整个 `state.yaml`：

```bash
node /path/to/specflow-protocol-kit/dist/cli.js brief [change-id] [--events 10]   # 规格进度、lease、最近事件和下一步
node /path/to/specflow-protocol-kit/dist/cli.js next [change-id] [--json]         # 只输出下一步动作及对应命令
```

两者都是只读命令：按与下一次 `dispatch` 相同的规则判断 lease 是否过期，但不会写入任何状态。`next` 的动作类型为 `dispatch`（编排器可直接执行）、`wait`（等待 worker 结果）、`operator`（编排器检查后执行）、`human`（需要人工批准或决策）和 `anomaly`（状态异常，先检查 history）。

某个 spec（或规划阶段的 change）进入 `blocked` 或 `decision_required` 时，人类给出决定后由 operator_runtime 显式恢复；多个 spec 同时等待时用 `--spec` 指明（目标含义见 [状态机](../01-methodology/state-machine.md)）：

```bash
node /path/to/specflow-protocol-kit/dist/cli.js resolve add-team-permissions --spec roles ready --reason "采用兼容旧 token 的方案"
```

## 4. 汇总验证与归档

所有 spec 通过后：

```bash
node /path/to/specflow-protocol-kit/dist/cli.js validate add-team-permissions
node /path/to/specflow-protocol-kit/dist/cli.js archive add-team-permissions
```

归档前必须先填写 change 下的 `test_report.md`，并保留人工批准点。若需要只读调查，可由 orchestrator 派发：

```bash
node /path/to/specflow-protocol-kit/dist/cli.js dispatch-subagent add-team-permissions codebase_researcher --task "分析权限模块调用关系"
node /path/to/specflow-protocol-kit/dist/cli.js prompt add-team-permissions <subagent-task-id>
```

Subagent 只能读取输入工件并返回分析结果，不改变主 change 状态。每个 spec 的 Delta Spec（`specs/<spec-id>.md`）中模板支持的 `ADDED / MODIFIED / REMOVED Requirements` 会合并到该 spec 的 domain，即 `.specflow/system-specs/<domain>.md`；domain 默认等于 spec id，规划时用 `add-spec ... --domain <domain>`（或之后 `set-domain <change> <spec> <domain>`）把同一行为域的多个切片合并到一处。同一 domain 的 spec 按计划顺序应用。归档生成 `sync_report`（每条变化注明来源 spec），再把完整 change 移到 `.specflow/history/`。若新增重复 requirement，或修改/删除不存在的 requirement，归档会失败且不移动 change；`validate` 在任何阶段都会预演这次合并，提前报告这些冲突。`sync_report` 是归档产物，不是归档前置条件。

## 用户真正需要处理的事

1. 提供/澄清需求；
2. 批准变更拆分与范围；
3. 处理 `decision_required` 中的高风险决策；
4. 批准最终归档。

不需要手动创建 Master、Coder、QA，也不需要在普通 QA 打回时搬运上下文。
