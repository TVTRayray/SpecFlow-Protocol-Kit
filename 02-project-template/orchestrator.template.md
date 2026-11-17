# Orchestrator：项目规则

> 先读通用手册 `.spec-workflow/docs/03-guides/orchestrator.md`，再读本文件。
> 本文件只写本项目特有的内容；通用流程不要复制到这里（它随 `.spec-workflow/` 升级）。
> 本文件只能收紧通用手册的禁止事项，不能放宽。

## 项目

- 工作目录：<!-- 例：/path/to/repo（若为 worktree，注明分支，以及不要在主仓库操作） -->
- 当前 change：<!-- 可留空，以 `SF brief` 为准 -->
- 主控终端：<!-- 例：hc run --name orchestrator -- claude（与 config 中 hc.report_to 一致） -->

## 额外禁止事项

<!-- 例：业务代码目录、禁止在真实桌面会话中注入按键/写剪贴板、禁止直接运行的命令 -->

## Worker 约定

<!-- 模型与参数写在 .specflow/config.yaml 的 hc.args / hc.spec_args；
     每次都要告诉 worker 的约束写在 hc.prompt_append。这里只记录为什么这样配置，以及升级模型的条件。 -->

## 导入前检查补充

<!-- runtime 已校验写入范围；这里只写它判断不了的内容。例：派生文件（derived_paths）内容的放行条件、必须忽略的产物目录 -->

## 收尾检查命令

<!-- 例：cargo test --workspace、隔离环境验收脚本；只写真实可运行的命令 -->

## Git 提交策略

<!-- 例：每个 spec QA 通过后提交一次；分支名；不 push；提交范围与信息格式 -->

## 长期授权

<!-- 人给出的长期授权，每条注明日期与范围。例：
- 2026-11-12：Cargo.lock 已配置为 derived_paths；导入后检查 git diff Cargo.lock 只有依赖引用增减（无新包、无版本变化），否则先问人。 -->
