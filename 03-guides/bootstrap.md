# Bootstrap：从 PRD 启动一个项目的 SpecFlow

> 给主控 Agent 的一次性启动流程。Claude Code 中用 `/sf-start <prd 路径...>` 进入；其他工具让 Agent 读本文件并按步骤执行，同时给出 PRD 路径。
> 完成后主控按 [Orchestrator 通用手册](orchestrator.md) 工作；之后换会话用 `/sf-resume`，不要再走本流程。

本流程中只有两类动作：**你从仓库事实推断并起草**，以及**人确认后才生效**。不确定的值留空并列为待确认项，不要编造（例如尚不存在的测试命令）。

```bash
SF=.spec-workflow/bin/specflow
```

## 0. 前提检查（任一不满足就停下，告诉人怎么做）

| 检查 | 不满足时 |
| --- | --- |
| 当前目录是项目根，且是 git 仓库（`git rev-parse --show-toplevel` 等于当前目录） | 请人确认后执行 `git init`；不需要已有提交。没有 git 时 runtime 无法核对写入范围 |
| `$SF version` 能运行 | runtime 尚未安装：请人在 kit 仓库运行 `npm run vendor -- <项目路径>`（Agent 在项目内无法完成） |
| 给出的 PRD 都存在且在项目内 | 请人提供路径，或把外部文档放进项目（例如 `docs/prd.md`） |
| `.specflow/changes/` 下没有 change | 项目已启动：改走 `/sf-resume`（手册 §8），不要重复启动 |

`.specflow/` 不存在时运行 `$SF init`；已存在但没有 change（例如人已手动 init）则跳过。

## 1. 读输入

1. 读 PRD。对照 `.spec-workflow/02-project-template/prd.template.md` 的五项最低信息（目标、范围与非目标、需求与验收、约束、未决问题）列出缺项。**不要修改 PRD**；缺项交给人，在第 4 步一起确认。
2. 读仓库：语言与构建工具、目录结构、已有测试与 lint 命令、生成文件（lockfile、codegen 产物）、已有的 `CLAUDE.md` / `AGENTS.md`。全新空仓库时如实记录"尚无"。

## 2. 起草项目配置

只写从第 1 步得到的事实；推断的值在第 4 步逐条标明依据。

| 文件 | 填什么 |
| --- | --- |
| `.specflow/config.yaml` | `quality.test_commands`（真实可运行的命令；空仓库留空，并在第一个 change 中建立）、`execution.implementer_paths`（源码与测试目录）、`execution.derived_paths`（如 `{ path: Cargo.lock, when_changed: ["**/Cargo.toml"] }`）、`execution.scope_exempt`、`agents` 与 `hc`（按人使用的工具，见 [配置参考](configuration.md)）。流程策略（审批点、auto_repair）保持默认，除非人要求 |
| `.specflow/ORCHESTRATOR.md` | 工作目录、主控终端、额外禁止事项、收尾检查命令、Git 提交策略。不确定的节留注释 |
| `CLAUDE.md` / `AGENTS.md` | 把 `.spec-workflow/02-project-template/AGENT.md` 的工作流规则合并进去（已有文件就追加一节，不覆盖原内容），并填写其中的项目特定规则 |
| `docs/design/design-charter.md` 等 | 仅当 PRD 涉及界面：按 PRD 起草设计宪章的 Design Read 与原则；tokens 可留到第一个视觉 change。不涉及界面时保持模板，不必填写 |

## 3. 拆分 change

一个 change 应能在一次计划审批中被认真审阅。PRD 覆盖整个产品时不要整份对应一个 change：

- 按里程碑拆：第一个 change 只做骨架或 MVP（工程结构、构建与测试命令、最核心的一条用户路径），后续每个 change 覆盖一组相关需求；
- 每个 change 列出覆盖的需求编号（R1、R2…；PRD 没有编号时引用章节）和依赖顺序；
- 所有 change 都用 `--prd` 指向同一份 PRD，由 proposal 写明本次覆盖范围。

`max_active_changes` 默认为 1：先只创建第一个 change，后续 change 在前一个归档后再创建（要在执行期间提前规划下一个，见配置参考“提前规划下一个 change”）。

## 4. 请人确认（必须等待答复）

一次性汇报，然后结束本轮等待人的答复：

1. 第 2 步改动的文件，以及每个推断值的依据（例如"`cargo test --workspace`：来自 CI 配置 `.github/workflows/ci.yml`"）；
2. 待人决定的配置（worker 使用的工具与模型、是否用 hc、提交策略等）；
3. PRD 缺项；
4. change 拆分方案：每个 change 的 id（小写 kebab-case）、覆盖需求、顺序。

人修改后按其决定更新。确认之前不运行 `new`、不派发任何任务。人要求提交时，把 `.spec-workflow/`、`.specflow/`、`.claude/commands/` 和第 2 步的文件一起提交。

## 5. 创建第一个 change 并进入主循环

```bash
$SF new <first-change-id> --prd <prd 路径> [--prd ...]
$SF validate
```

然后读 [Orchestrator 通用手册](orchestrator.md) 与 `.specflow/ORCHESTRATOR.md`，从手册 §3 主循环开始（第一步是派发 planner）。告诉人：之后换主控会话时在同一终端 `/clear` 再 `/sf-resume`。
