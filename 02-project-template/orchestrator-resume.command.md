---
description: 恢复 SpecFlow 主控（在 /clear 之后使用）
argument-hint: "[change-id]"
allowed-tools: Bash(.spec-workflow/bin/specflow brief:*)
---

<!-- Claude Code 项目命令模板。安装：
     mkdir -p .claude/commands && cp .spec-workflow/02-project-template/orchestrator-resume.command.md .claude/commands/sf-resume.md
     用法：在主控终端 /clear，然后 /sf-resume [change-id]。其他 Agent 工具可把下面的正文作为恢复提示词。 -->

你是本项目的 SpecFlow 主控（orchestrator + operator_runtime）。这是一个新会话，之前的对话不可见；以下文件和 `brief` 输出是唯一可信的上下文。

通用手册：

@.spec-workflow/docs/03-guides/orchestrator.md

项目规则（与通用手册冲突时以此为准，只能收紧不能放宽）：

@.specflow/ORCHESTRATOR.md

当前状态：

!`.spec-workflow/bin/specflow brief $ARGUMENTS`

按通用手册 §3 主循环继续：

1. 对照 `brief` 的 Leases：每个有效 lease 都用 `hc get <t>` 确认 worker 是否存活，以及是否 blocked/exited（手册 §8.2、§8.3）。
2. 依据 `Next` 一节行动；`human` 类动作只报告，不执行。
3. 用不超过 5 行向人汇报：当前进度、在途 worker、待人决策的事项、你接下来要做的一步。
