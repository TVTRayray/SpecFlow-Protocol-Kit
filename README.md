# SpecFlow Protocol Kit

面向 AI 编程工具的跨 Agent、可配置 Spec 驱动开发协议。它不要求团队只使用 Codex、Claude Code 或 Cursor 中的任一种；这些工具只是同一协议的不同执行端。

## 要解决的问题

传统的「Master → Coder → QA」分会话流程有清楚的职责边界，却把调度工作留给了人：反复创建会话、交接上下文、跟进 QA 打回、维护状态，以及控制不受限的 subagent。

SpecFlow 将这些责任收敛到可审计的变更状态与运行时规则中：

```text
PRD → change 规划 → 人工批准 → 实现 → QA → 自动修复（受限）
    → 下一个可执行 spec → 汇总验证 → 人工归档
```

人负责范围、风险和发布决策；运行时负责「下一步是什么」；Agent 只执行一次权限受限的工作单。

## 核心概念

- **System Spec**：已实现、已确认的系统行为，是长期事实源。
- **Change**：一次独立变更的工作区；保存 proposal、Delta Spec、design、tasks、review 和状态。
- **Delta Spec**：明确表达 `ADDED`、`MODIFIED`、`REMOVED` 的需求变化。归档时合并到 System Spec。
- **Task lease**：同一 spec 同一时刻只有一个可写执行者，避免多个 Agent 覆盖彼此改动。
- **Adapter**：将统一工作单转换为具体工具的命令、规则或可复制交接包。
- **设计维度**：项目初始化生成 `docs/design/`（设计宪章、tokens、视觉验收清单）；
  change 的 proposal 声明 Design Impact（none/visual/design_system），视觉变更证据前置，
  设计需求以 MUST 形式进入 Design System Spec 域，QA 按视觉验收清单机械打勾。

完整定义见 [协议说明](01-methodology/specflow-protocol.md) 与 [状态机](01-methodology/state-machine.md)。

## 推荐目录

在业务项目中初始化后，运行时目录为：

```text
.specflow/
  config.yaml
  state.yaml
  system-specs/
  changes/
    <change-id>/
      proposal.md
      design.md
      tasks.md
      state.yaml
      specs/
      reviews/
      handoffs/
  history/
```

仓库模板在 [`02-project-template/`](02-project-template/)；从 [快速上手](03-guides/quickstart.md) 开始。

## 设计原则

- **协议优先，平台可替换**：核心工件均为 Markdown/YAML；不依赖某一家 Agent 的私有会话状态。
- **变更与事实分离**：进行中的需求不污染已实现的长期系统规范。
- **自动化有边界**：低风险缺陷可以自动修复；需求歧义、架构、安全风险和重复失败必须升级给人。
- **默认禁止 subagent**：只有编排器能按配置派发短生命周期、不可递归、能力受限的辅助任务。
- **降级而不失真**：无法自动唤起某工具时，生成同一份交接包，由用户手动运行；状态与验收规则不变。

## 与 OpenSpec 的关系

本项目借鉴 OpenSpec 的 change folder、Delta Spec、同步与归档模型；在此基础上增加跨 Agent 路由、任务租约、QA 修复循环和 subagent 治理。它不是 OpenSpec 的 fork，也不要求安装 OpenSpec。

## v0.1 CLI

本仓库是 SpecFlow 的**基准**（开发与测试 runtime 的地方）。项目不直接引用基准路径，而是把一份打包好的只读副本安装进项目根目录的 `.spec-workflow/`：

```bash
npm install
npm run vendor -- /path/to/your-project      # 安装或升级 .spec-workflow/
cd /path/to/your-project
.spec-workflow/bin/specflow init             # 首次：创建 .specflow/（数据与项目配置）
```

```text
<project>/
  .spec-workflow/        工具：单文件零依赖 runtime（dist/specflow.mjs）、模板、协议文档、VERSION、MANIFEST.sha256
                         只读、整体替换、随项目提交，worktree 与其他机器自动获得同一版本
  .specflow/             数据：config.yaml、changes/、system-specs/、history/、ORCHESTRATOR.md（项目规则）
```

- 项目特有行为只写进 `.specflow/config.yaml`（如 `hc.prompt_append`、`hc.spec_args`、`execution.implementer_paths`）与 `.specflow/ORCHESTRATOR.md`；不改 `.spec-workflow/`。
- runtime 需要改动时改基准并提交，再重新 `npm run vendor`。升级会校验 `MANIFEST.sha256`，发现项目里的副本被改过就拒绝覆盖（`--force` 才丢弃）；基准有未提交改动时也拒绝安装（`--allow-dirty` 例外），保证 `VERSION` 能对应到具体 commit。
- 主控 Agent 的通用手册是 `.spec-workflow/docs/03-guides/orchestrator.md`，项目规则写在 `.specflow/ORCHESTRATOR.md`。新项目由主控运行 `/sf-start <prd>` 完成一次性启动（流程见 `03-guides/bootstrap.md`）；主控换会话用 `/clear` 加 `/sf-resume`，不换终端，详见手册 §8。两个命令由 `npm run vendor` 装进项目的 `.claude/commands/`（已存在则不覆盖）；其他工具用对应文档的正文作为提示词。

当前命令覆盖 `init`、`new`、`add-spec`、`submit-plan`、`approve`、`resolve`、`status`、`brief`、`next`、`validate`、`dispatch`、`dispatch-subagent`、`monitor`、`approve-agent`、`prompt`、`import-result`、`reopen-qa`、`rebase-specs`、`commit`、`continue`、`reconcile` 与 `archive`。adapter 只有两种：`manual` 生成可交给任意 Agent 的任务包和可复制提示词；`hc` 通过 herdr-core 在后台终端启动 Agent（默认 `claude`，`hc.command` 可换成其他 CLI）并记录其地址。hc 启动失败时 dispatch 报错且不派发，`--allow-fallback` 才降级为手动交接。

`import-result` 会用派发时记录的 git 基线检查任务实际改动的文件：超出 `allowed_paths` 的改动会被拒绝导入（派生文件与工具本地文件可通过 `execution.derived_paths` / `scope_exempt` 声明）。hc worker 仍在运行时 lease 自动续期。具体用法见 [快速上手](03-guides/quickstart.md)。

归档批准前若发现已通过 QA 的 spec 仍需修复，operator 可运行 `specflow reopen-qa <change-id> --spec <spec-id> --reason "原因" --confirm`，保留旧 QA 记录并重新派发实现与复审；不会自动归档或重置修复次数。

`archive` 会把模板支持的 `ADDED / MODIFIED / REMOVED Requirements` 合并进各 spec 的 System Spec domain，生成同步报告并保留审计历史。spec 是实施切片，domain 是长期行为域：domain 默认等于 spec id，可用 `add-spec --domain <domain>` 或 `set-domain` 让多个 spec 合并进同一个 `system-specs/<domain>.md`（按计划顺序应用，后面的 spec 可以修改前面新增的 requirement）。`validate` 会预演这次合并。归档前必须具备每个 spec 的 QA 报告和已填写的 `test_report.md`；视觉变更还必须完成 Design Conformance。重复新增、修改/删除不存在的 requirement，或所改、所删的 requirement 在 change 创建后已被其他 change 改写，都会拒绝归档，避免静默覆盖。归档中断后重新运行即可完成。
