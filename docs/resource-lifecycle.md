# 资源生命周期

本文约定 ompDesktop 对会话、工具与后台服务的所有权和释放口径。目标是避免前端视图切换、工具卡片完成或应用退出被误当成“进程已退出”，也避免把用户主动保留的后台任务一并终止。

适用范围包括本机 omp RPC 会话、会话终端、omp daemon 托管的 MCP/LSP/Chromium，以及 bash 工具留下的进程。行为以 ompDesktop 实现和内嵌 omp 版本的实际能力为准；本文不承诺跨版本完全一致。

## 1. 所有权层级

资源按“所有者生命周期”归并，而不是按界面上的工具卡片归并。

| 层级 | 拥有的资源 | 生命周期边界 |
| --- | --- | --- |
| 调用（tool call） | 单次 RPC 等待、前端计时器、图片/浏览器临时预览、文件监听器 | 调用返回、取消、失败或所属视图卸载 |
| 回合（turn / agent run） | 当前流式消息、子智能体轮询、临时 UI 记账 | 回合结束或中断；后台工作可继续存在 |
| 会话（session / task） | omp RPC 根进程及其 Job 内子树、绑定 PTY、会话草稿/队列/临时提示词/MCP 覆盖、浏览器 tab owner | 用户停止、关闭、空闲回收、存活上限回收或应用退出 |
| 项目（workspace） | 工作区文件锁、项目级 LSP 与 Chromium 共享单元、worktree/remote lease | 最后使用者释放租约；共享单元按各自 idle 策略停止 |
| 持久服务（persistent service） | 每用户 omp daemon、用户注册的命名服务、明确保留的 async/nohup 任务 | 不随单次工具调用或普通会话关闭立即结束；由 daemon/服务所有者或用户管理 |

`taskId` 是桌面端任务身份；会话进程可能因 resume 使用新的 omp sessionId。`tabId` 是当前视图与运行时的绑定身份。关闭和重启会话时必须按旧 `tabId` 回收 UI 与监听，再按任务身份清理进程和会话级覆盖；不能只删注册表绑定。

## 2. 正常完成与关闭顺序

### 2.1 工具调用与回合完成

- 工具卡片完成只表示该调用已有结果或失败。前端应停止该调用的计时器、轮询与监听，释放临时对象 URL；不得据此终止真实工具进程。
- 回合结束只结束当前流式交互。MCP 连接、语言服务、共享浏览器和 async/nohup 工作可能继续存在，等待后续调用或按 idle 策略回收。
- 隐藏或卸载消息行只释放 DOM、订阅和图片预览；不得中断会话、后台子智能体或浏览器任务。
- 工作台隐藏时停止远端图片加载、自动压缩轮询及其他纯 UI 轮询；重新显示后按需恢复。停止轮询不等于停止会话或工具执行。

### 2.2 停止或关闭单个会话

统一顺序：

1. 停止该会话的前端轮询、计时器和订阅，禁止关闭后的迟到回调继续写入新会话。
2. 回收旧 `tabId` 名下的 composer 草稿、session UI、临时提示词、待发送队列、完成/失败通知记账。
3. 终止该会话拥有的 PTY，并等待其退出；终端后代由 Windows Job 一并回收。
4. 清理会话级 MCP 覆盖和待应用开关，恢复全局启用名单，避免临时解禁泄漏给 CLI 或其他客户端。
5. 用户主动停止本机 omp 会话时，先关闭 stdin，给 omp 正常 dispose 和释放 daemon 租约的机会；超过有界等待时间后，才用 `TerminateJobObject` 强制终止会话 Job。
6. 删除审批 overlay、临时系统提示词注入文件、会话绑定和运行记录；历史转录与可恢复会话记录保留。
7. 远程会话额外释放远端工作区租约和临时注入文件；本机 SSH 终止后，远端托管 shell 的退出兜底仍负责释放，不能仅凭本机命令返回认定远端已清理。

应用退出与单会话主动停止不同：应用退出仍直接强制清理所有本机会话 Job 和 PTY，不等待正常 dispose；随后进程退出。`TerminateJobObject` 与有界 `wait` 失败或超时必须留诊断记录，不能把“已从注册表移除”写成“进程已退出”。

### 2.3 重启会话

重启换新 `tabId` 与 runtime，但复用同一任务身份。必须先完成旧运行时的停止与 UI 清理，再创建新会话并重新应用 MCP 允许集；旧草稿、临时提示词、队列和通知记账不能迁移成新会话的隐式输入。

## 2.4 回合无进展的自动恢复

自动恢复只处理本机 omp 主回合，不作用于镜像会话、远端会话或 Hermes。判据必须区分正常长任务与悬挂：

- `prompt` 或 `agent_start` 后 180 秒没有任何有效回应，判为首回应悬挂；已有回应后 15 分钟没有消息、工具、压缩或重试进展，判为中途悬挂。
- 待应答 UI、退避重试、压缩、执行中的工具、运行中的子智能体和显式后台等待均豁免，不按卡住恢复。
- 只把消息、工具和生命周期帧视为进展；无关状态帧不能无限刷新计时。
- 先发 `abort_and_restore_queue` 与 `abort_bash`，有界等待旧回合退出。退出后保留队列并续跑；未退出则复用 `--resume` 重建同一会话。
- 未产生回应的回合用 `/retry` 续跑；已有产出的回合发送“继续”，不伪造或重复用户消息。恢复命令被接受不等于回合已启动，必须等待实际回合帧。
- 每个会话最多自动恢复 2 次，成功后由实际进展清零；失败后停止自动尝试并在消息流中说明，避免无限重启。
- 诊断命令 `read_omp_session_timeline` 只扫描 `~/.omp/logs/omp.*.log` 中指定 UUID 的有限生命周期事件，返回最新 200 条，不接受路径参数。

## 3. Windows Job 边界

- 每个本机 omp RPC 会话与每个 PTY 使用专属 Windows Job Object，并设置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`。Job 只覆盖对应会话根进程及其后代。
- Job 不包含 ompDesktop 自身、更新器、外部应用或 omp daemon。最后一个 Job 句柄关闭时，Windows 对 Job 内进程执行终止，提供宿主异常退出兜底。
- Windows 上普通 detached 子进程仍可能继承宿主 Job；omp daemon 启动时使用 breakaway 脱离宿主 Job，因此桌面端 `TerminateJobObject` 杀不到 daemon 及其共享单元。
- Job 创建或挂入失败时必须记录降级。PTY 可退回只终止 shell；会话启动不得在未记录风险的情况下静默宣称有整树保护。
- PTY 关闭和 Job 终止后必须有界等待。只调用 `kill()`、只关闭窗口或只删除前端状态，都不是退出证明。

## 4. omp daemon 的租约与 idle 策略

omp daemon 是每用户共享进程，可服务多个项目和 omp 实例。连接持有 unit lease；连接断开或客户端释放后，daemon 按 unit policy 决定立即停止或保温复用。桌面端只释放自己的租约，不提供“一键杀掉全部共享单元”。

以下为本机核对的内嵌 omp 19.4.0 默认值；用户配置可覆盖 idle 时长。

| 资源 | 共享键与边界 | 最后租约释放后的默认行为 |
| --- | --- | --- |
| MCP | 默认 `mcp.shared=true`。modern server 按 server identity 全局共享；legacy 按 identity + MCP manager instance 隔离 | modern 默认闲置 5 分钟停止；legacy 立即停止。stdio 关闭顺序为关闭 stdin，1 秒后 TERM，再 2 秒后 KILL，并等待子进程回收 |
| LSP | 默认 `lsp.shared=true`、`lsp.lazy=true`。daemon 按 canonical 项目目录与 server identity 分配 instance；同一 instance 可跨连接复用 | 普通 `shutdown`/`exit` 只 detach；最后 detach 后保温 5 分钟。真正停止时等待 shutdown 最多 2 秒，发送 exit，再最多 2 秒后 KILL |
| 共享 Chromium | 每个 canonical 项目一个 headless/headed unit；附着进程各持租约 | 最后租约释放后 3 秒停止；`survive=detached`，daemon 崩溃或升级后可重新接管。Chrome 停止有界等待 |
| 浏览器 tab | owner 为打开它的 omp 会话/内核身份，不是单次 toolCallId | headless tab 默认回合结束后空闲关闭时间为 1800 秒；会话 dispose 按 owner 关闭其 tab。relay/CDP/外部浏览器不属于该清理范围 |

MCP 与 LSP 的 daemon 单元在最后一次使用后可能继续存活数分钟，这是复用策略，不表示释放遗漏。daemon 共享单元不保证出现在 ompDesktop 的进程树统计中。

## 5. 后台 bash、async、nohup 与命名服务

- bash 前台命令默认超时为 300 秒；超时或取消除非另有说明，应终止对应前台命令树。
- async job、`cmd &`、`nohup` 和命名服务设计为跨 tool call 存在。工具返回、卡片完成或回合结束不等于它们应被杀死。
- omp RPC/ACP 等非交互运行默认关闭 `bash.reapBackground`；因此不能把交互式 CLI 的会话结束回收规则套到桌面 RPC 会话。
- 在启用后台回收的运行模式下，会话结束可清理 `&` 留下的进程，但 async 运行任务与注册服务会被排除；`nohup` 进程按设计保留。
- 用户明确关闭会话时，桌面端仍可终止该会话 Job 内进程；脱离 Job 的 daemon 单元、命名服务和 nohup 任务不由这一动作自动全杀。
- 不得为了“释放内存”按进程名批量结束 `node.exe`、`bun.exe`、`chrome.exe` 或 `tsserver`；这些进程可能属于其他会话、项目、用户或外部应用。

## 6. 诊断口径

排查“结束后为什么还占内存”时，先区分正常保温、跨会话共享和真正残留，再决定是否干预。

- 只读查看 omp 单元：`omp ps --all --json`。它用于确认 daemon 中的 MCP/LSP/浏览器 unit 与租约状态；不要把它当作桌面会话注册表。
- 只读查看桌面进程树：`scripts/perf-tree.ps1`。其工作集与提交量按父进程链聚合，和桌面资源占用页同一口径。
- 工作集（Working Set）是可对照任务管理器的物理驻留量；提交量（commit charge / PagefileUsage）是已承诺内存，更能反映压力。压低工作集不等于释放提交量。
- 桌面 `perf.rs` 与脚本按 PPID 展开，不查询 Job 成员，也不覆盖已 breakaway 的 daemon 共享单元。因此“桌面树变小”不能证明 daemon 单元已停止，“树内仍大”也不能直接判定泄漏。
- 判断某个残留时，至少记录任务/会话身份、PID、创建时间、命令行、Job 或 daemon unit 归属、最后活动时间和 idle 截止时间。命令与日志不得输出凭据。
- 关闭后的复查应区分：UI 状态已清理、stdin 已关闭、根进程已退出、Job 活动进程为零、daemon 租约已释放、共享 unit 已停止。这些是不同事实。

## 7. 禁止事项

- 禁止把工具卡完成、回合结束、视图隐藏或 transcript 裁剪当作终止真实进程的依据。
- 禁止只终止会话根进程就宣称整棵进程树已回收；Windows 受管路径必须使用 Job，并确认有界等待结果。
- 禁止用桌面 Job 清理范围推断 daemon 共享单元也已退出；共享 MCP/LSP/Chromium 必须按租约和 idle 策略核对。
- 禁止关闭会话时遗漏 PTY、旧 `tabId` 草稿/UI/临时提示词/队列/通知记账或 MCP 覆盖。
- 禁止无差别全杀共享 daemon、命名服务、async/nohup 任务或其他会话的进程。
- 禁止承诺关闭后立即释放数 GB。共享单元保温、其他活跃会话、daemon 缓存与系统回收都需要时间；应以实测快照和 unit 状态说明。
- 禁止在没有 PID、unit、owner 与租约证据时，把正常常驻资源标记为泄漏并执行破坏性清理。
