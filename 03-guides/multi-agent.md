# 混合多个 Agent 工具

## 基本规则

可以让不同工具分别承担 Planner、Implementer 和 Reviewer。工具选择不会改变工件格式、状态机或权限；唯一状态源永远在 `.specflow/`。

adapter 只有两种：`hc`（runtime 在 herdr-core 后台终端中启动工具）与 `manual`（生成提示词，由人粘贴到任意工具，例如 Cursor）。工具本身由 `hc.command` 按 role 决定：

```yaml
agents:
  auto: { adapter: hc }
  human: { adapter: manual }
routing:
  planner: human
  implementer: auto
  reviewer: auto
hc:
  command: { implementer: [codex], reviewer: [claude] }
```

也可按标签覆盖路由，例如 UI 变更的 implementer 改为人工交接到 Cursor。规则按书写顺序匹配，首条命中的 `overrides` 生效，最终 route 写进 change 的 history：

```yaml
routing:
  implementer: auto
  overrides:
    - { role: implementer, label: ui, route: human }
```

## 三种交接模式

| 模式 | 行为 | 适合场景 |
| --- | --- | --- |
| 手动 | `operator_runtime` 生成 `handoffs/<task-id>.yaml` 和平台提示词；用户在目标工具执行后导入 `<task-id>.result.yaml` | 首个版本、任意工具 |
| 自动（`hc`） | runtime 在后台终端启动工具并传入任务提示词；worker 写 result 后 `hc send` 通知编排者 | 有 CLI 的 Agent 工具 |

hc 启动失败时 dispatch 报错、不派发；只有显式 `--allow-fallback` 才改为手动交接。

## 防止跨工具冲突

- 同一 spec 同时只有一个可写 lease；换工具前必须交还或等待 lease 过期（hc worker 仍存活时 lease 会续期）。
- 并行 worker 共用工作区时，`import-result` 把落在另一个有效任务范围内的改动记为“他人”，在那个任务导入时再检查；已导入任务留下的文件内容未再变化时不计入其他任务；两个并行 spec 的 `allowed_paths` 不应重叠。`execution.pipeline` 下 reviewer 不共用工作区（见配置参考“写审流水线”）。
- Reviewer 不能修改业务代码；其结论以 `reviews/` 中的结构化报告提交。
- Agent 完成工作不等于状态推进；runtime 验证 result 和前置工件后才推进。
- 并行 change 若修改同一 System Spec domain，归档时必须串行并检查冲突。

## Subagent 规则

所有 adapter 必须把 `subagents` 配置传达给目标工具。当前策略为 `orchestrator_only`：只有编排器可派发配置允许的只读、有限时、不可递归的研究或独立审查任务；普通 Planner、Implementer、Reviewer 仍为 `subagents: forbidden`。使用 `specflow dispatch-subagent` 派发，并由 runtime 施加 role 白名单、并发上限、租约时长和空 writable paths。`writable_paths: []` 指子代理不能写项目文件；其返回值由 runtime/adapter 写入交接工件。工具无法限制递归或写权限时，不得将该调用升级为可写 subagent。
