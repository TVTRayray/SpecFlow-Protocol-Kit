# 配置参考

`.specflow/config.yaml` 用于调整流程，而不是绕过审计与安全边界。以 [`config.template.yaml`](../02-project-template/config.template.yaml) 为起点。

## 可配置项

| 区域 | 用途 | 默认建议 |
| --- | --- | --- |
| `workflow` | 变更模型与人工批准状态 | 使用 `delta_spec`，批准计划和归档 |
| `artifacts` | 各阶段必须存在的工件 | 实施前要求 proposal、Delta Spec、tasks |
| `execution` | 串/并行、活跃 change、lease 时长、runtime 模式与 implementer 默认可写路径 | 一个活跃 change、spec 串行；其余 worker 仅可为只读辅助任务 |
| `quality.test_commands` | 写入 Implementer 任务包的项目测试命令 | 填入项目实际可运行的命令；命令多或有环境细节（PATH、环境变量、按改动选择）时，封装成项目里的一个门禁脚本，这里只写它 |
| `quality.auto_repair` | 哪些 QA 结论可自动修复、最大次数 | 只处理普通缺陷，最多 2 次 |
| `agents` / `routing` | 角色到 adapter（`manual` 或 `hc`）的映射 | Planner、Implementer、Reviewer 分离 |
| `hc` | herdr-core（`hc`）worker 的启动命令、模型参数、标签与汇报地址 | 唯一的自动 adapter |
| `recovery` | 休眠、断网、重启后 `specflow reconcile` 可自动做的事 | 默认关闭 |
| `subagents` | 可派发者、角色、嵌套、并发、时长 | 默认禁止，深度最多 1 |

## 一个混合 Agent 配置

adapter 只有 `manual` 与 `hc` 两种；`agents.<name>.adapter` 写其他值、或 route 既不是 agents 条目也不是 adapter 名时，配置校验直接报错。要用不同工具，通过 `hc.command` 按 role 指定启动命令：

```yaml
execution:
  sequential_specs: true
  max_parallel_workers: 2

agents:
  auto: { adapter: hc }
  human: { adapter: manual }
routing:
  planner: human            # 规划由人在自己的会话里完成，粘贴 specflow prompt 的输出
  implementer: auto
  reviewer: auto
  overrides:
    - { role: reviewer, label: security, route: human }   # 安全相关 change 的 QA 由人工交接

hc:
  command: { implementer: [codex], reviewer: [claude] }
  args: { reviewer: [--model, claude-sonnet-5-5] }

quality:
  auto_repair:
    enabled: true
    max_attempts: 2
    only_for: [implementation_defect, missing_test, regression]
    escalate_for: [ambiguous_requirement, architecture_decision, security_risk]
```

创建 change 时可附加 `--label security`；覆盖规则按文件顺序取第一条匹配项，命中的 route 写入 history。

## 不可降级的不变量

runtime 必须拒绝以下配置或执行行为：

- 两个 writer 同时持有同一 spec 的有效 lease；
- Implementer 自行声明 QA 通过或归档；
- 没有 QA 证据就满足要求 QA 的归档条件；
- 子代理超过允许深度，或子代理再次派生任务；
- 超出任务允许路径的写入（`import-result` 校验，见下文“写入范围”）；
- QA 报告的 Verdict 与 result 的 `verdict` 不一致；
- 在 `decision_required` 状态绕过人工批准继续执行。

这些规则保护的是协议可信度，不属于用户偏好。

## 写入范围

`execution.implementer_paths` 是 implementer 任务包的默认 `allowed_paths`（未配置时为 `src/**`、`tests/**`）；`add-spec --path <glob>` 可为单个 spec 指定范围并覆盖默认值。runtime 总会追加当前 change 目录；reviewer 与 planner 只能写 change 目录。

`dispatch` 记录 git 基线（HEAD，以及当时已有改动文件的内容哈希）；`import-result` 找出任务自派发以来**内容发生变化**的文件，逐个判定：

| 判定 | 条件 |
|---|---|
| 允许 | 匹配任务 `allowed_paths`、change 目录、`.specflow/state.yaml` |
| 派生 | 匹配 `execution.derived_paths[].path`，且同一任务也改了匹配 `when_changed`、并在范围内的源文件 |
| 豁免 | 匹配 `execution.scope_exempt`（工具本地文件，如 `.claude/settings.local.json`） |
| 他人 | 匹配同一 change 另一个有效任务的 `allowed_paths`（共用工作区的并行 worker），在那个任务导入时检查 |
| 越界 | 其余全部：拒绝导入并列出文件 |

```yaml
execution:
  derived_paths:
    - { path: Cargo.lock, when_changed: ["**/Cargo.toml"] }
  scope_exempt: [.claude/settings.local.json]
```

派发前已存在的改动、编排者在任务运行期间的提交（内容未变）都不计入。任务运行期间升级 vendored runtime（`.spec-workflow/`）也不计入，前提是它与自带的 `MANIFEST.sha256` 完全一致；不一致（例如被 worker 改过）则按越界处理。越界时：恢复这些文件，或由人批准 `specflow add-path <change> <spec> --path '<glob>' --reason "..." --confirm`（spec 有运行中的任务时，该任务的 `allowed_paths` 一并扩大），然后重新导入。派生文件的**内容**是否合理（例如是否引入新包）仍由编排者检查。非 git 工作区无法校验，history 记录 `scope_unchecked`，导入时输出警告。

glob 规则：`**` 跨目录，`*` 与 `?` 不跨 `/`；不含通配符的路径同时覆盖其子树。

## 其他执行项

若 change 的 `design.md` / `ux-design.md` 与创建时的模板不同（即已填写），implementer 与 reviewer 任务包会自动将其列入输入。

`execution.max_parallel_workers` 限制同一 change 的有效 lease 数量；`auto_start_next_ready_spec: true` 时，QA 通过后 runtime 会自动派发下一个已 ready 的 implementer（这次派发失败不影响导入，命令输出警告与要手动运行的 dispatch 命令）。

`execution.lease_minutes` 对 hc worker 是**无人观察时的期限**：lease 到期时若 hc 报告 worker 仍在运行，runtime 在下一次写操作中续期（history 记录 `lease_renewed`，lease 记下续期次数），`brief` 显示 `worker alive`。超过期限仍在运行的 worker 可能已卡住（做完却没写结果、停在交互提示上），所以从到期起 `next` 给出 `operator` 动作、`brief` 标注 `past its lease N×: may be stalled`、启用 recovery 时 `reconcile` 通知人，直到它交付或被结束；hc 明确答复 worker 已退出或终端不存在后才按时间回收；hc 无法询问（超时、core 未运行）时状态为 `unknown`，lease 保持不变。manual 交接没有可观察的 worker，到期即回收。期限只计机器醒着的时间（Linux），休眠与关机不消耗。

当前 runtime 将 subagent 改为 `orchestrator_only`：仅编排器可派发配置允许的只读辅助任务。仍必须保持零 writable paths、深度不超过 1、有限时长，并禁止递归创建。使用 `specflow dispatch-subagent` 派发，结果只写入 handoff，不改变主 change 状态。

同一 change 的写命令（dispatch、import-result、monitor、add-path 等）通过 `.specflow/changes/.<change-id>.lock` 串行执行（`monitor` 等待期间不持锁），跨 change 的共享资源由项目锁保护（见协议“锁与租约”），状态文件以先写临时文件再重命名的方式原子更新；编排者并行调用多条命令不会丢失彼此的写入。

## 写审流水线（`execution.pipeline`）

一个 spec 在主工作区实现的同时，另一个 spec 在独立 worktree 里被审查。只有一个 writer，因此不需要合并。

```yaml
execution:
  sequential_specs: true       # 必须
  pipeline: true
  max_parallel_workers: 2      # 至少 2：一写一审
  # worktree_dir: ../wt        # 可选；默认 ~/.cache/specflow（$XDG_CACHE_HOME）
```

- 导入 implementer 结果后必须运行 `specflow commit <change> --task <T> -m "..."` 才能继续派发。它只提交该任务被接受的文件和 change 目录；文件在接受后又被改动则拒绝。状态文件在提交前写好并进入同一提交，提交后工作区是干净的；reviewer 固定在最近一次记录该 change 状态的提交上（从 git 读取，不再存入 `state.yaml`）。流水线中不要用 `git add -A`：它会把另一个 worker 未完成的改动一起提交。
- 审查 worktree 每个项目一个，复用以保留构建缓存；每次派发 reviewer 时强制切到被审提交并清除未被忽略的文件，不要在里面放东西。被 git 忽略的内容（`target/`、`node_modules/`、`.env` 等）首次需要重新生成，测试命令必须能在干净检出中运行。
- 放行与返修规则见 `docs/01-methodology/state-machine.md`。planner 用 `release: implemented`（或 `add-spec --release implemented`）声明哪些 spec 可以提前放行下游，由人在计划审批时确认。
- 启用或关闭都要在没有任务运行时进行。

## 提前规划下一个 change

`max_active_changes: 2` 加 `max_executing_changes: 1`：一个 change 执行期间可以创建并规划下一个，但在前一个归档之前不能 `approve`。

- planner 的输入包含正在执行的 change 的 Delta Spec；写入范围检查不把两个 change 的文件算到对方头上。
- 有其他 change 的任务在运行时不能归档，先导入它们的结果。
- `approve` 时若 delta 所改的 requirement 已被归档的 change 改写，则拒绝：对齐 delta 后由人运行 `rebase-specs`。
- 计划针对的是当时的代码：前一个 change 归档后，审批前应对照实际结果复核一遍。

## 中断恢复（`specflow reconcile`）

机器可能休眠、断网或重启，worker 的消息也可能丢失。`reconcile` 每次都从 `state.yaml`、结果文件与 hc 实况推导下一步，可随时重复运行：

| 观察到 | 动作 |
|---|---|
| worker 已停下或已消失，且结果文件合法 | `auto_import` 列出的角色自动导入（范围等检查不变）；其余只提示 |
| worker 运行中 | 不动；已超过 lease 期限（续期过）时通知人检查它是否卡住，相同情况只通知一次 |
| worker `error`，在线 | 提醒一次；醒着 5 分钟后仍 `error` → 结束它并续作 |
| worker 停下但没有结果 | 提醒一次；仍无结果 → 交给人 |
| worker 确定消失且没有结果 | 续作：新 task、新 lease、沿用原 git 基线，同一任务最多 `max_redispatch` 次 |
| worker `blocked`、等待决策 | 只提示人，从不代答 |
| hc 无法询问 | 不续租、不回收、不重派 |
| 派发中断（lease `launching`） | 按 `specflow.task` 标签接管已启动的 worker；确认没有则撤销派发（未启用 recovery 时也执行） |
| 离线（`online_command` 非 0） | 不派发、不提醒、不重派 |

`reconcile` 从不执行 `approve`、`resolve`、`archive`、`reopen-qa`、`add-path`、`approve-agent`，也不提交 git。新情况发给 `hc.report_to`（或派发者终端），收不到时用 `notify_command`；相同情况只通知一次。

机器连续醒着 `stable_seconds` 后才动作，避免短暂唤醒造成误操作。定时运行用 `02-project-template/specflow-reconcile.{service,timer}`（systemd 用户单元，需人安装）。service 是 oneshot，不常驻；它的 `ExecCondition` 只在有活跃 lease 时才启动 reconcile，项目空闲或删除后定时器只剩一次 grep 的开销。项目不再使用时 `systemctl --user disable --now specflow-reconcile-<project>.timer` 并删除两个单元文件。定时器的环境没有主控终端的变量，`hc.inherit_env` 需要的变量要写进 service。

注意：worker 挂起但 hc 仍报 `working` 时，runtime 无法区分“慢”与“卡住”，只能在超过 lease 期限后提示人查看（`hc read <address> --lines 60`）；`lease_minutes` 应设为正常任务耗时的上限附近，太大则提示来得晚。若项目要求导入 implementer 结果前先跑门禁或提交，不要把 `implementer` 放进 `auto_import`。

## hc adapter（herdr-core）

将 role 的 adapter 设为 `hc` 后，`dispatch` 用 `hc run --bg` 在后台终端中直接启动交互式 Agent，任务提示词作为启动参数传入（不存在"会话未就绪导致首条消息丢失"的问题）：

```yaml
agents:
  implementer: { adapter: hc }
  reviewer: { adapter: hc }
hc:
  command: { implementer: [claude], reviewer: [claude] }   # 默认 [claude]；任务提示词追加为最后一个参数
  args:                                                   # Claude Code worker 建议都带后两个参数，见下文“Worker 上下文”
    implementer: [--model, claude-sonnet-5-5, --disable-slash-commands, --strict-mcp-config]
    reviewer: [--model, claude-sonnet-5-5, --disable-slash-commands, --strict-mcp-config]
  spec_args:                                              # 按 spec 覆盖 args（整组替换，不与 args 合并）
    wayland-platform: { implementer: [--model, claude-opus-5-5, --disable-slash-commands, --strict-mcp-config] }
  inherit_env: [HTTPS_PROXY, https_proxy]                 # hc 终端从 core 环境启动，不继承调用方；经 env(1) 显式转发
  labels: { space: searchis }                             # 附加标签；specflow.* 为 runtime 保留
  prompt_append:                                          # 项目特定的追加指令
    all: 先读对应 contract。
    reviewer: 只读审查，除 reviews/ 与 handoffs/ 结果外不改文件。
  report_to: orchestrator                                 # 可选；默认是派发者的 $HC_TERMINAL_ID
  outlive_parent: true                                    # 默认 true：主控会话重启时 worker 继续运行
```

- Worker 名为 `impl|rev|plan-<spec>-<task 后缀>`，并带 `specflow.change/task/role/spec` 标签，可用 `hc ls` 按任务找到它。
- 提示词末尾要求 worker 完成或卡住时 `hc send <report_to>`；hc 也会在 worker blocked/error/exited 时通知其父终端。
- 实际地址、名称与命令写入任务包 `runtime`（`provider: hc`）和 history（`hc_worker_started`），`specflow brief` 会显示。
- `specflow monitor <change> <task> [--wait]` 读取 hc 的 Agent 状态；`approve-agent --confirm` 仅在 worker 确为 `blocked` 时用 `hc keys` 发送按键，仍是人工审批门。检查对话框用 `hc read <address> --lines 0`。
- `hc` 不可用或启动失败时，`dispatch` 报错退出，不建 lease、不留任务包；确认要人工交接时加 `--allow-fallback`，此时记录 `adapter_fallback` 并输出 Manual handoff 提示。
- `herdr` adapter 已移除：配置中残留 `herdr:` 段或 `adapter: herdr` 会在校验时报错，并提示改用 `hc`。
- `report_to` 写固定名称时，需要主控终端以该名称运行（例如 `hc run --name orchestrator -- claude`），这样重启主控后无需逐个通知 worker 新地址。

### Worker 上下文

一张工作单的上下文由三部分组成（2026-12 在一个 Rust + Web 项目上实测，implementer 单峰值约 28 万 token）：

| 部分 | 占比 | 怎么减 |
|---|---|---|
| 启动固定开销（系统提示、工具、skills 列表、项目指令文件） | 约 4.5 万 | worker 加 `--disable-slash-commands`（去掉 skills 与命令列表，实测少约 7.5k）；`--strict-mcp-config` 在 MCP 已延迟加载时几乎不省，但能防止以后新装的 MCP 进入 worker |
| 读入的文档与源码 | 约一半增长 | runtime 已在提示词中要求按需定位后再读；项目侧不要让 worker 整份读台账等大文件，按 spec 分节并写明只读本 spec 的一节 |
| 模型自身输出（思考、写入的代码） | 约一半增长 | 由任务大小决定；单个 spec 过大时让 planner 再拆 |

- `prompt_append` 不要再要求读已自动加载的指令文件：Claude Code 启动时已加载 `CLAUDE.md`（`AGENTS.md` 若是指向它的链接，内容相同），再读一次是纯重复。只有不自动加载该文件的工具，才在对应角色的 `prompt_append` 中要求读取。
- worker 不需要 skills、斜杠命令和 MCP 工具；需要某个 MCP（例如浏览器验收）的角色，用 `--mcp-config <file>` 只给它这一个。
