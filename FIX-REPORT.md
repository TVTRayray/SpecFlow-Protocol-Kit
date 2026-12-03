# FIX-REPORT：planner proposed_specs 未登记 / add-spec 覆盖 spec 文件 / 无 spec 审批态无法恢复

背景：devlink change `m3-attribution-mcp` 的 planner 在 result.yaml 写了 `proposed_specs`，import-result 后 change 进入 `awaiting_plan_approval`，但 `specs: []`。approve、add-spec、resolve 都无法让它继续执行。另外 add-spec 会用模板覆盖已存在的 `specs/<id>.md`。

## 行为变化

### 1. planner 结果导入（`import-result`，planner `completed`）

- runtime 读取 `proposed_specs`（每项 `id`、`title`、`depends_on`，可选 `paths`、`domain`），按列出的顺序登记为 `todo` spec，然后才提交计划（`plan_submitted`，detail 带 planner task id）。
- 写入前先校验整批，任一项不合法就拒绝导入，并报告 `Planner proposed_specs rejected: <原因>`。被拒时 state.yaml 不变，lease 保留，worker 修正后可以重新导入。校验项：
  - 必须是列表；
  - id 为 kebab-case，title 非空，domain 为 kebab-case；
  - 同一批里 id 不重复；
  - `depends_on` 引用已登记或同批的 spec，不能依赖自身，依赖之间不能成环（报出环路，例如 `a -> b -> c -> a`）。
- 已登记的 spec：与列表项完全相同（依赖、paths、domain 一致）时不做改动，所以重新规划时可以列出完整计划；不一致时拒绝，由人修改。
- spec 文件已存在就保留，不存在才写模板。history 的 `spec_added` 会标注 `kept_existing_file`。
- 导入后 change 仍没有 spec（缺少 `proposed_specs` 或列表为空，且没有用 add-spec 登记）时拒绝导入，报 `Planner result registers no specs: ...`。change 保持在 `planning`，**不再进入没有 spec 的审批态**。
- planner 的任务提示词（`specflow prompt`）现在要求填写 `proposed_specs`，并说明各字段。

### 2. `add-spec`

- spec 文件已存在时保留原内容，输出 `Added spec <id> to <change>; kept the existing specs/<id>.md.`。
- 不存在时照常写模板。
- add-spec 和 planner 导入共用同一个 `registerSpecs` 函数，校验规则一致。add-spec 的依赖必须已登记，否则报 `depends on unknown spec`。

### 3. 恢复路径：`resolve <change> planning`

- 状态机新增 `awaiting_plan_approval → planning`，用来表示人退回计划。
- phase 为 `awaiting_plan_approval` 时，即使没有 hold 或等待决策的 spec，也可以用 `resolve <change> planning`。在这个 phase 下用其他 target，仍然报 `Nothing to resolve`，并提示可以退回到 planning。
- `awaiting_plan_approval → cancelled` 仍然非法，行为不变。
- `approve` 遇到没有 spec 的计划时，报错信息直接给出恢复步骤。
- `next` / `brief` 遇到"awaiting_plan_approval 且 specs 为空"时，给出 human 动作 `specflow resolve <c> planning --reason "<plan has no registered specs>"`，不再提示 approve。

## 改动文件

| 文件 | 改动 |
|---|---|
| `src/commands/plan.ts` | 新增 `registerSpecs` / `SpecProposal`，做整批校验、环检测，并保留已存在的 spec 文件；`commandAddSpec` 改为调用它；`commandApprove` 的报错信息；`commandResolve` 允许在 awaiting_plan_approval 时退回 planning |
| `src/commands/execute.ts` | planner 导入时登记 `proposed_specs`；没有 spec 时拒绝导入 |
| `src/task.ts` | `Result.proposed_specs` 类型；planner 提示词加入 proposed_specs 要求 |
| `src/state.ts` | `PHASE_TRANSITIONS.awaiting_plan_approval` 增加 `planning` |
| `src/next.ts` | 遇到没有 spec 的审批态时给出 resolve planning 动作 |
| `src/cli.test.ts`, `src/state.test.ts` | 新增测试，见下节 |
| `01-methodology/state-machine.md` | 转换表与图示（有测试保证与代码一致）、resolve planning 的含义，新增"计划提交与 spec 登记"一节，含现存卡住状态的恢复命令 |
| `01-methodology/agent_prompts.md` | Planner 提示词要求写 proposed_specs |
| `03-guides/quickstart.md` | §2 改为 planner 通过 proposed_specs 登记，手动规划用 add-spec（保留已有文件），以及用 resolve planning 退回计划 |
| `03-guides/orchestrator.md` | §5 导入检查增加 planner 的 proposed_specs 核对，以及导入被拒后的处理 |
| `02-project-template/handoff-result.template.yaml` | 增加 planner 专用的 `proposed_specs` 注释示例 |

devlink 下的文件没有改动。没有运行 `npm run vendor`，也没有 commit 或 push。

## 新测试

- `src/cli.test.ts`
  - `a completed planner registers its proposed specs, keeping the spec files it wrote`：登记 depends_on、paths、domain，保留 planner 写好的 core.md，ui.md 写模板，提示词含 proposed_specs，approve 后按依赖放行。
  - `planner import refuses invalid proposed_specs and a plan without specs, changing nothing`：覆盖缺少或为空的 proposed_specs、非列表、未知依赖、三节点环、自依赖、重复 id、非法 id、缺 title、非法 domain，每种情况都断言 state.yaml 逐字节不变。还覆盖 add-spec 先登记再导入的情况：相同项不改动，不同项拒绝。
  - `add-spec keeps a spec file that already exists and writes the template only for a missing one`
  - `a plan stuck awaiting approval without specs is sent back to planning by resolve and recovers`：构造旧 runtime 留下的卡住状态，验证 approve、add-spec、`resolve previous` 被拒，`next` 给出 resolve planning；然后 resolve planning、add-spec（保留文件）、submit-plan、approve，最终进入 executing。
  - `a human sends a submitted plan back to planning instead of approving it`
- `src/state.test.ts`
  - `a plan awaiting approval can return to planning but not be cancelled`
  - 已有的 `the documented transition tables match the runtime` 继续通过（文档表已同步）。

## 测试结果（`npm run build && npm test` 真实输出末尾）

```
✔ a plan awaiting approval can return to planning but not be cancelled (0.31841ms)
✔ holds belong to their spec and record where to resume (0.809502ms)
✔ sequential promotion waits while any spec is in flight, including a held one (0.351758ms)
✔ legacy change states migrate to a phase, and legacy decisions to a change-level hold (0.420697ms)
ℹ tests 44
ℹ suites 0
ℹ pass 44
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 28004.646859
```

## 现存卡住状态的恢复（devlink `m3-attribution-mcp`）

前提：devlink 的 `.spec-workflow/` 是 vendored runtime，需要先由人重新 vendor 本 kit。本次没有运行 vendor。旧 runtime 的 add-spec 仍会覆盖 spec 文件。

在 devlink 根目录执行。命令按 planner `handoffs/planner-mwnckq3n-ekn4y.result.yaml` 中的 proposed_specs 生成：

```bash
SF=.spec-workflow/bin/specflow; C=m3-attribution-mcp
$SF resolve $C planning --reason "plan has no registered specs (planner proposed_specs not imported by old runtime)"
$SF add-spec $C protocol "M3 协议类型、attribution 事件与方法表"
$SF add-spec $C storage "第 3 版迁移与 M3 仓储接口" --depends-on protocol
$SF add-spec $C attribution "归因器、追溯归因与 agent 处理函数" --depends-on storage
$SF add-spec $C watcher "flush 接入归因器与 M1-W3 修复" --depends-on attribution
$SF add-spec $C materials "素材列表" --depends-on storage
$SF add-spec $C ipc "M3 方法分发与客户端方法" --depends-on watcher --depends-on materials
$SF add-spec $C daemon-lifecycle "挂载归因器与 DL-7 启动失败冲刷" --depends-on ipc
$SF add-spec $C cli "devlink hook 与 events 归因显示" --depends-on daemon-lifecycle
$SF add-spec $C mcp "devlink-mcp（rmcp stdio server，7 个工具）" --depends-on daemon-lifecycle
$SF submit-plan $C
$SF approve $C   # 人审阅 OQ-1～OQ-13 后
```

已验证：把 devlink 的 `.specflow/` 和 `docs/` 复制到 scratchpad 后，用本 kit 的 `dist/cli.js` 执行了上面从 resolve 到 submit-plan 的命令，全部成功。结果为 `awaiting_plan_approval  protocol:todo, storage:todo, …, mcp:todo`，9 个 `specs/*.md` 的 md5 与执行前一致。

`resolve` 和 `approve` 属于人授权的命令。

## 未改动 / 已知边界

- planner 导入仍然不运行 submit-plan 的工件检查（`assertDesignReady`、`required_before_implementation`），与修复前一致，不在本次范围内。
- 已登记 spec 的 title 在重新规划时不参与相同性比较，只比较依赖、paths 和 domain；改名仍需人手动修改。
