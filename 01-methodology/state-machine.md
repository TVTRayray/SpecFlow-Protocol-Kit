# State Machine

一个 change 只保存**阶段**（phase）；实施进度保存在各个 spec 上。需要人决定的暂停属于具体对象：属于某个 spec 时是该 spec 的 `decision_required` / `blocked` 状态，只有不针对任何 spec 的暂停（例如 planner 需要决策）才是 change 级的 `hold`。

这样并行执行时，状态不会互相覆盖：spec A 等待决策期间导入 spec B 的结果，A 的决策仍然保留；与 A 无关的 spec 可以继续。

runtime 的转换表在 `src/state.ts`，每次状态变化都经它校验；下面两张表与代码由测试保持一致。

## Change phase

```text
planning → awaiting_plan_approval → executing ⇄ awaiting_archive_approval → archived
    ↑               │                   │
    └──────── resolve planning ─────────┘        planning / executing ↘ cancelled
```

| 当前 phase | 允许转换到 | 触发 |
| --- | --- | --- |
| `planning` | `awaiting_plan_approval`, `cancelled` | `submit-plan` 或导入 planner 的 `completed` 结果（两者都要求已登记至少一个 spec）；人工取消（`resolve cancelled`） |
| `awaiting_plan_approval` | `executing`, `planning` | 人工 `approve`；人工退回计划（`resolve planning`） |
| `executing` | `awaiting_archive_approval`, `planning`, `cancelled` | 全部 spec `qa_passed`；人工决定重新规划或取消 |
| `awaiting_archive_approval` | `executing`, `archived` | 人工 `reopen-qa`；人工 `archive` |
| `archived` | — | 终态 |
| `cancelled` | — | 终态 |

change 级 `hold`（`decision_required` / `blocked`）不改变 phase，只阻止该 change 的派发与提交计划，直到 `resolve`。

## Spec 状态

```text
todo → ready → implementing → reviewing → qa_passed
                   ↑              │  ↑         │
                   └── repairing ←┘  │         │ reopen-qa
                          ↑          │         ↓
                          └──────────┴──── repairing
implementing / reviewing ↘ decision_required | blocked → (resolve) ready | repairing | reviewing
```

| 当前状态 | 允许转换到 | 触发 |
| --- | --- | --- |
| `todo` | `ready` | 依赖全部 `qa_passed`；`sequential_specs` 时一次只放行一个；`pipeline` 见下 |
| `ready` | `implementing`, `todo` | 派发 implementer；重新规划；`pipeline` 下依赖被退回（`spec_withdrawn`） |
| `implementing` | `reviewing`, `ready`, `repairing`, `decision_required`, `blocked`, `todo` | implementer 完成；lease 过期或无 lease 被释放（回到派发前状态）；implementer 请求决策或受阻；重新规划 |
| `reviewing` | `qa_passed`, `repairing`, `decision_required`, `blocked`, `todo` | QA `pass`；QA `repair` 且符合自动修复策略；QA `escalation`、超出修复次数或 reviewer 受阻；重新规划 |
| `repairing` | `implementing`, `todo` | 派发修复轮；重新规划 |
| `qa_passed` | `repairing` | 归档批准前 `reopen-qa` |
| `decision_required` | `ready`, `repairing`, `reviewing`, `todo` | 人工 `resolve`（`previous` 回到 `resume_state`）；重新规划 |
| `blocked` | `ready`, `repairing`, `reviewing`, `todo` | 同上 |

reviewer 的 lease 不改变 spec 状态（spec 在审查期间保持 `reviewing`）。

`execution.pipeline` 的放行规则：

- 同时最多一个 spec 占用写位（`ready` / `implementing` / `repairing`，或暂停在实现途中），在途 spec 最多两个；
- 依赖须 `qa_passed`；依赖声明了 `release: implemented`、正处于 `reviewing` 且它自己的依赖全部 `qa_passed` 时，也可放行（未审查的实现最多叠一层）；
- 审查总是按依赖顺序：依赖未 `qa_passed` 的 spec 不能派发 reviewer；
- 依赖返修时，尚未开始的下游退回 `todo`；已开始的下游照常完成，并记录 `rechecks`，由其 reviewer 确认对返修后依赖的使用仍成立。

## 暂停与恢复

spec 进入 `decision_required` / `blocked` 时记录 `resume_state`：

| 来源 | `resume_state` |
| --- | --- |
| implementer 返回 `needs_decision` / `blocked` | 派发前状态（`ready` 或 `repairing`） |
| reviewer 返回 `escalation`、`needs_decision` / `blocked` | `reviewing` |
| QA `repair` 但类别需要升级或超过修复次数 | `repairing` |

`specflow resolve <change> [--spec <id>] <target> --reason "..."`：

| target | 作用 |
| --- | --- |
| `previous` | spec 回到 `resume_state`；change 级 hold 直接解除 |
| `ready` / `repairing` / `reviewing` | spec 按人的决定重新实现 / 带着 QA 发现修复 / 重新审查 |
| `planning` | 所有未通过 QA 的 spec 回到 `todo`，change 回到 `planning`；需无运行中的任务。在 `awaiting_plan_approval` 时即使没有等待决策的对象也可用，表示人退回计划 |
| `cancelled` | change 取消；需无运行中的任务 |

只有一个对象在等待决策时可省略 `--spec`；多个 spec 同时等待时必须指明。

## 计划提交与 spec 登记

spec 只能在 `planning` 阶段登记，两条路径都不会覆盖 planner 已写好的 `specs/<id>.md`（文件不存在时才写模板）：

- `add-spec <change> <spec-id> <title> [--depends-on ...] [--path ...] [--domain ...]`：依赖必须已登记。
- 导入 planner 的 `completed` 结果：runtime 按 `result.yaml` 的 `proposed_specs`（每项 `id`、`title`、`depends_on`，可选 `paths`、`domain`）按顺序登记。整批先校验——id/domain 为 kebab-case、id 不重复、`depends_on` 指向已登记或同批的 spec、依赖无环——任一项不合法则拒绝导入并说明原因，状态不变（lease 保留，worker 修正后重新导入）。与已登记 spec 完全相同的项视为不变（重新规划时可列出完整计划），依赖/范围/domain 不同则拒绝，由人修改。

导入后 change 仍没有任何 spec 时拒绝导入，不会进入 `awaiting_plan_approval`。旧版 runtime 可能留下"`awaiting_plan_approval` 但 specs 为空"的 change，恢复方式：

```bash
specflow resolve <change> planning --reason "plan has no registered specs"
specflow add-spec <change> <spec-id> "<title>" [--depends-on <id>]   # 按 planner 的拆分逐个登记，已有 spec 文件保留
specflow submit-plan <change>
```

## 默认升级策略

普通实现缺陷、缺失测试或回归允许自动修复两次。`qa_attempts` 按**单个 spec**记录已经派发的修复次数：收到 QA `repair` 时，若 `qa_attempts < max_attempts`，runtime 将计数加一并转为 `repairing`；否则该 spec 以 `repeated_failure` 进入 `decision_required`。因此 `max_attempts: 2` 恰好允许两次完整的修复→复审循环。以下情况立即升级：`requirements_conflict`、`ambiguous_requirement`、`architecture_decision`、`security_risk`、`data_migration`、`permission_insufficient`。具体值由 `config.yaml` 覆盖。

## 旧格式

runtime 读取旧版 `state.yaml`（含 change 级 `state`、`resume_state`、lease 的 `previous_change_state`）时自动迁移：`ready`/`implementing`/`reviewing`/`repairing` 归入 `executing`；旧的 `decision_required` / `blocked` 变为 change 级 hold，用 `resolve` 解除。下一次写入时保存为新格式。
