---
description: 从 PRD 启动本项目的 SpecFlow（一次性；之后用 /sf-resume）
argument-hint: "<prd-path> [prd-path ...]"
---

<!-- Claude Code 项目命令模板。`npm run vendor` 安装 runtime 时会把它装为 .claude/commands/sf-start.md（已存在则不覆盖）。
     用法：在主控终端 /sf-start docs/prd.md。其他 Agent 工具：让 Agent 读 .spec-workflow/docs/03-guides/bootstrap.md 并按步骤执行，同时给出 PRD 路径。 -->

你是本项目的 SpecFlow 主控（orchestrator + operator_runtime），现在要完成项目的一次性启动。

PRD：$ARGUMENTS（为空时先请人给出 PRD 路径，不要自己找一份当作需求）

按以下启动流程逐步执行；第 4 步必须等人确认后再继续：

@.spec-workflow/docs/03-guides/bootstrap.md
