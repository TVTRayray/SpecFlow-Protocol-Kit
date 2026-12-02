# SpecFlow Protocol v0.1

## 边界

协议定义工件、状态、权限与交接格式；它不定义某个工具如何启动会话。Claude Code、Codex 等工具作为 worker 使用同一协议：可自动启动的经 `hc` adapter（`hc.command` 决定启动哪个工具），其余经 `manual` adapter 的可复制交接包。没有 adapter 时也必须能生成可复制的人工交接包。

## 事实源

| 工件 | 责任 | 可写角色 |
| --- | --- | --- |
| PRD（`new --prd` 登记，项目内路径） | 需求来源；推荐按 `prd.template.md` 写最低信息，runtime 只校验文件存在 | 人 |
| `.specflow/system-specs/` | 当前已实现行为 | archive runtime |
| `changes/<id>/proposal.md` | 为什么做、范围与非目标 | planner |
| `changes/<id>/specs/` | 本次变更的 Delta Spec，每个 spec 一份；归档时合并进该 spec 的 System Spec domain（默认等于 spec id，可声明为共享 domain） | planner；经控制的 implementer 更新 |
| `changes/<id>/tasks.md` | 可执行任务与完成状态 | planner、implementer |
| `changes/<id>/reviews/` | QA 证据与结论 | reviewer |
| `changes/<id>/state.yaml` | change 阶段、spec 状态、租约、尝试次数（见 [状态机](state-machine.md)） | runtime |

项目级 `.specflow/state.yaml` 只是 active changes、运行模式和最近事件的**派生索引**；单个 change 的 `state.yaml` 才是该 change 的权威状态。发生不一致时，以 change state 为准并重建项目索引。

Agent 不得仅凭聊天结论改变状态；必须提交协议工件，runtime 验证后才能转换状态。

归档批准前的 QA 重开仅由 operator/runtime 执行 `specflow reopen-qa <change-id> --spec <spec-id> --reason <text> --confirm`：change 必须处于 `awaiting_archive_approval` 阶段、目标 spec 必须为 `qa_passed`、且不得存在任何 lease。目标 spec 转为 `repairing`，change 回到 `executing` 阶段；保留 `qa_attempts`、其他 spec、原 QA 文件和 history。原 `qa_report` 路径记录在 `qa_reopened` 事件中，当前指针清空，直到新的 Reviewer QA 结果导入；随后按普通实现/复审流程推进。拒绝不写状态或索引，重开不代表人工归档批准。

## Change 工件依赖

```text
proposal → delta specs → design / tasks → implementation → QA → archive
                  ↑                 │          │           │
                  └─────────────────┴──────────┴───────────┘
                             实施发现可回写并重新验证
```

`proposal` 解释 why/what；Delta Spec 表达行为变化与场景；`design` 解释技术取舍；`tasks` 是实施清单。并非每个小变更都必须有独立 design，但配置必须明确允许省略它。

## 设计维度

产品设计（视觉/体验）与架构设计同权，遵循以下规则：

1. **Design Impact 申报**：每个 change 的 `proposal.md` 必须声明 Design Impact：
   `none`（无视觉影响，声明即可）、`visual`（界面调整）、`design_system`（修改宪章/tokens）。
2. **证据前置**：Design Impact ≠ `none` 时，实施前必须存在 `ux-design.md`（或 design.md 的 UX 节）
   与视觉证据（参考 mockup/截图路径）；缺失时不得派发实现任务。证据路径必须指向已存在的文件（项目根相对路径）或 http(s) 链接，
   多个用逗号或顿号分隔。PRD 附带的界面草图只是输入意图，可选；证据是 planner 产出、QA 据以验收的设计。
3. **宪章即需求**：`docs/design/design-charter.md` 是项目的设计 PRD。
   `design_system` 档的变更必须附带宪章变更说明，升级给人审批。
4. **设计需求进 Delta Spec**：视觉/体验约束写成 MUST 需求（如"按钮对比度 ≥ 4.5:1"），
   归档时合并进 `system-specs/design-system.md` 域，与行为需求同生命周期。
5. **QA 视觉验收**：Design Impact ≠ `none` 的 change，QA 必须执行 `docs/design/visual-qa-checklist.md`
   并写入 QA Report 的 Design Conformance 节；finding 分类含
   `visual_defect` / `design_conformance` / `accessibility` / `visual_regression`。

## 任务包与交接

每次角色执行由 `handoffs/<task-id>.yaml` 描述，至少含：角色、目标 spec、输入文件、允许路径、预期产物、测试命令、租约 ID、下一步。`context` 列出 change 之外的只读参考（项目根相对路径）：implementer、reviewer 与针对 spec 的 subagent 获得该 spec 所属 domain 的现有 System Spec（存在时），planner（以及不针对 spec 的 subagent）获得 `new --prd` 登记的 PRD 与整个 `system-specs/` 目录，用于核对需求来源和 MODIFIED / REMOVED 指向的现有 requirement。adapter 只转换任务包，不改变其语义。

执行者完成后写 `handoffs/<task-id>.result.yaml`：

- `outcome`: `completed`、`blocked` 或 `needs_decision`
- 修改摘要与证据路径；Implementer 的 `completed` 必须提供 `changed_files`
- 测试命令与结果；Implementer 的 `completed` 必须提供 `test_results`
- 未解决问题

## 权限与租约

- 每个可写 spec 必须有未过期的 task lease；同一目标同时最多一名 writer。
- Reviewer 默认只写 review；Researcher 始终只读。
- runtime 是唯一能创建/释放 lease、推进状态和归档的主体。
- 发生中断时，lease 到期后才可重新派发，并保留旧交接记录；runtime 必须恢复 lease 创建前的 spec/change 状态，拒绝过期 lease 的迟到结果。可观察的 worker（hc）仍存活时 lease 续期，不按时间回收。
- **写入范围由 runtime 校验**：派发时记录 git 基线（HEAD 与当时已有改动的内容哈希）；导入结果时，任务自派发以来改动的每个文件都必须落在其 `allowed_paths`、change 目录、`execution.derived_paths`（与范围内源文件同时变化的派生文件）或 `execution.scope_exempt` 中，或属于同一工作区里另一个有效任务的范围，否则拒绝导入。派发前已存在的改动不计入。人批准的 `add-path` 同时扩大正在运行的任务。非 git 工作区记录 `scope_unchecked`。

- **派发两段式**：lease 先落盘（`launching`），再启动 worker，最后确认。任何时刻中断都不会出现没有 lease 的 worker。
- **System Spec 基线**：`new` 把各 requirement 的哈希记入 `spec-base.yaml`。归档时，MODIFIED / REMOVED 指向的 requirement 若已被其他 change 改写则拒绝；由 planner 或人按现有文本对齐 delta 后，运行 `rebase-specs <change> --reason "..." --confirm`（人授权）。没有该文件的旧 change 不检查。
- **归档可续做**：先写 `archive-journal.yaml` 再合并；中断后重新运行 `archive` 完成同一结果，期间 System Spec 被他人修改则停止。

- **固定提交审查**（`execution.pipeline`）：implementer 结果导入后先由 `specflow commit` 只提交该任务被接受的文件，reviewer 在独立 worktree 中审查这个提交；导入 reviewer 结果时该 worktree 不得有未被忽略的改动。

### 锁与租约

三种机制各管一件事，不互相替代：

| 机制 | 保护对象 | 持有时长 | 归属 |
| --- | --- | --- | --- |
| change 锁 | 一个 change 的 `state.yaml` 与任务包 | 一条命令 | 同一台机器的进程 |
| 项目锁 | System Specs、项目索引、活跃 change 上限 | 一条命令中的临界区 | 同一台机器的进程 |
| lease | 一个任务的执行权 | 分钟到小时 | worker（可在任意主机） |

获取顺序固定为 change → 项目，持有项目锁时不得再取 change 锁。锁主记为 `主机名:boot id:pid`：只有本机能判断本机进程是否已消失，其他主机的锁从不自动打破。

跨主机边界：**每个项目只有一台控制主机写 `.specflow/`**，其他端通过它（例如 ssh 运行 `specflow`）操作；远程 worker 只凭任务包工作并交回结果文件，由 lease id 防止迟到结果。这样不需要分布式锁。不支持两台主机直接共同写同一份 `.specflow/`（网络盘或 git 双写）。

### 无自动 runtime 的手动模式

手动模式不是允许任意编辑状态。用户指定一名 `operator_runtime`（通常是人）代行 runtime：它使用检查清单验证前置工件和 result report，记录 history，随后才更新 state/lease。普通 Planner、Implementer、Reviewer 仍不得编辑状态。手动模式的交接包必须保存为 `handoffs/<task-id>.yaml`，结果保存为 `handoffs/<task-id>.result.yaml`；QA 工件保存为 `reviews/<task-id>.md`。

## 跨 Agent 执行模式

1. **手动交接**：`operator_runtime` 写出任务包；用户在目标工具粘贴 adapter 生成的提示词，再导入结果。
2. **半自动交接**：用户选择目标 adapter；runtime 创建上下文与命令。
3. **全自动交接**：adapter 能可靠启动工具、收集结果并回传 runtime。

### hc adapter

当配置将 role 路由到 `hc` 时，runtime 用 herdr-core（`hc run --bg`）在后台终端启动 Agent，任务提示词作为启动参数传入，并把终端地址写入任务包。启动失败时默认**不派发**（不建 lease、不留任务包）并报错；只有 operator 显式选择 `--allow-fallback` 才降级为手动交接，降级记录为 `adapter_fallback`。

hc 能观察 worker 是否存活，因此 lease 到期时若 worker 仍在运行，runtime 续期而不是回收；worker 已退出或终端消失时才按时间回收。`blocked` 状态只表示需要人工检查；权限批准必须经过明确的人类确认后才能注入按键，adapter 不得自动批准未知命令或权限请求。

三种模式的工件、状态机与安全规则完全相同。
