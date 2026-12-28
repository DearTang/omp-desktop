# 真机测试清单

> 本文件由 `pnpm test:manual:sync` 从 `docs/manual-qa.json` 生成，请勿手改。
> 项目版本：2.19.0。正式版只测登记版本严格小于运行版本的项；X.Y.Z-test 包还可测登记版本为 X.Y.Z 的项，更高版本仍不可测。

## 使用方式

- 在提示词管理点击「真机测试」发起；agent 先读取本文件，再运行 `pnpm test:manual -- --json`。
- 通过项移入已归档；失败或阻塞项保留并追加历史。
- 核心回归项在后续版本需要复测；重复功能与测试点归并，不重复提问。
- 原始证据默认保存在 ~/.omp/agent/manual-qa/ompdesktop/<编号>/<测试版本>/，仓库只记录结果说明或路径，不记录凭据。
- 运行版本文件由 ompDesktop 启动时写入应用数据目录的 runtimes/，会话通过 OMP_DESKTOP_RUNTIME_FILE 拿到路径。
- 文件不存在或进程已退出时停止测试；不得用源码版本冒充实际运行版本。
- 测试包（如 2.9.0-test）以 Cargo 版本 2.9.0 核对源码，以展示版本 2.9.0-test 筛选与记录，两者不能混用；记录必须保留完整 -test 后缀，登记版本本身带 -test 时不享受同版本放行。

<!-- MANUAL_QA:PENDING:START -->
## 待测试清单（18）

### QA-061 · 任务面板随当前问题清空

- 待测试点：真实 omp 会话多轮对话、用户中断、模型异常失败后，任务面板不再残留上一轮/多轮以前的进程、终端、智能体信息；本轮未分配新 todo 时不显示旧 todo。
- 记录时间：2026-12-17T07:07:12.000Z
- 版本号：2.14.0
- 状态：blocked
- 核心回归：否
- 来源：未记录

**前置条件**
- 真实桌面端连接本机 omp 进程，复用一个已有历史轮次的项目会话
- 准备一个会调用 todo/bash/task 工具的提示词；一个会长时间运行可点击停止的提示词；一个会触发模型报错的配置

**操作步骤**
1. 发送会调用 todo、bash、task 的提示词，运行中确认任务面板显示进程/终端/智能体
2. 等待回答完成，确认任务面板三块清空（仅用户自己开了终端时保留「我的终端」入口）
3. 发起长任务后点击停止（用户中断），确认面板同样清空
4. 用会报错的模型/配置触发失败，确认面板同样清空
5. 在已有历史 todo 的会话中发送纯问答，确认运行期间不展示上一轮的旧 todo

**预期结果**：回答完成、中断、模型异常退出（idle）后任务面板的进程/终端/智能体三块清空；本轮未调用 todo 工具时不展示历史 todoPhases；「我的终端」入口保留。

**验证历史**
- 2026-12-19T04:30:33.341Z / 2.15.3 / blocked：未执行：主窗口被用户/并发会话频繁切换；未受控发送 todo/bash/task 提示词、用户中断与模型异常失败场景，未验证任务面板三块清空与旧 todoPhases 不展示。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-061/2.15.3/notes.md（omp 19.8.2）（Windows 11 10.0.26300 x64；OMP Desktop 2.15.3（build 2.15.3-1797572204，PID 16844））
- 2026-12-20T03:45:25.467Z / 2.15.3-test / blocked：未受控发送会调用 todo/bash/task 的提示词、用户中断与可控模型异常场景。当前主窗口的会话由其他并发任务切换，未验证任务面板三块清空与旧 todoPhases 不展示。 证据：QA-061/2.15.3-test/notes.md（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T04:55:52.473Z / 2.15.3-test / blocked：部分实测：真实发送后出现待提交、自动重试、待办与执行器任务面板；回答完成后的空闲态任务面板清空、用户中断、可控模型异常与旧 todo 不展示未完成完整闭环。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T06:36:22.687Z / 2.15.3-test / blocked：真实工具回合完成 todo/bash/task(scout)，输出 QA061-TOOL-OK、QA061-AGENT-OK、QA061-DONE，任务面板 Remaining items none、Overall 2/2 done；纯问答回复 QA061-PLAIN-OK 且未调用新 todo，面板未展示旧待办。长任务中断与可控模型异常未形成完整闭环，保留阻塞。证据：docs/screenshots/manual-qa-2.15.3-test/qa061-tools-complete.png、qa061-plain-complete.png。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test build 2.15.3-test-1797732656 PID 14392）

### QA-066 · 长会话滚动与历史问题跳转

- 待测试点：真实桌面端打开 1100+ 条长会话，上下滚动不跳段、中间内容可见；历史问题面板当前路径提问均能落到真实位置且不被悬浮状态条遮挡，加载失败或超预算有明确提示。
- 记录时间：2026-12-17T11:51:08.000Z
- 版本号：2.14.0
- 状态：failed
- 核心回归：否
- 来源：01a28201-f46a-74b5-844d-ba293b6961df｜会话滚动离奇跳段与历史问题不能跳转｜2026-12-17T11:51:08.000Z

**前置条件**
- 真实 Tauri 桌面端打开消息数超过虚拟滚动阈值（120）的长会话（如 01a28201-f46a-74b5-844d-ba293b6961df）
- 会话处于流式输出或已有历史消息折叠/长回答与图片消息

**操作步骤**
1. 在长会话底部向上滚轮经过中间多轮问答，确认内容线性移动、不整段跳过，图片与长回答可见
2. 流式输出时向上滚动，确认视口不被贴底跟随拽回
3. 打开历史问题面板，分别点击近期提问与更早未载入的提问，确认目标行停在悬浮状态条下方且测高后不漂移
4. 在会话忙碌或超内存预算时点击加载并跳转，确认出现明确提示而非静默无反应

**预期结果**：上下滚动逐轮连续可见；历史问题点击准确落到目标提问，早期提问可加载并跳转，失败/超预算有可见提示。

**验证历史**
- 2026-12-19T04:30:34.428Z / 2.15.3 / blocked：未执行：未打开 1100+ 条长会话 01a28201 进行滚动与历史问题跳转实测；主窗口被用户频繁切换会话。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-066/2.15.3/notes.md（omp 19.8.2）（Windows 11 10.0.26300 x64；OMP Desktop 2.15.3（build 2.15.3-1797572204，PID 16844））
- 2026-12-20T03:45:26.238Z / 2.15.3-test / blocked：未打开 1100+ 条长会话 01a28201-f46a-74b5-844d-ba293b6961df；主窗口被并发会话切换，未执行连续滚动、流式不贴底、早期历史问题加载跳转与失败提示。 证据：QA-066/2.15.3-test/notes.md（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T04:55:52.758Z / 2.15.3-test / blocked：部分实测：打开 1100+ 条长会话，连续向上滚动，历史问题面板列出跨天问题与早期未载入问题；关闭右侧详情面板后的准确跳转、悬浮条遮挡、失败/超预算提示未形成闭环。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T06:36:22.481Z / 2.15.3-test / failed：1100+ 条长会话连续滚动与历史列表可见；点击早期继续误触分支入口，随后点击加载完整会话并跳转出现「无法定位到该条提问：完整历史已被裁剪或与当前发言不一致」，准确跳转验收失败。证据：docs/screenshots/manual-qa-2.15.3-test/qa066-jump-failure.png。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test build 2.15.3-test-1797732656 PID 14392）

### QA-072 · Git 工作树创建中断恢复

- 待测试点：真实桌面端在空目录与悬空分支残留时重试创建 worktree，成功后列表可见，非空目录与已有分支不被覆盖。
- 记录时间：2026-12-19T08:33:41.360Z
- 版本号：2.15.3
- 状态：blocked
- 核心回归：是
- 来源：worktree 创建中断恢复修复｜2026-12-19；隔离调试实例实测 2.15.3（build 2.15.3-1797670163）：IPC 创建与 git worktree list 验证空目录和同 HEAD 悬空分支恢复成功；同构建干净隔离实例的项目右键 Worktree 列表显示 qa072/recover，截图 docs/screenshots/qa072-worktree-list.png。正式版同版本不执行 record，保留待下一版本复测。

**前置条件**
- 启动包含本次修复的 OMP Desktop 测试包，版本与源码 Cargo.toml 一致
- 使用隔离的临时 Git 仓库，并在 ~/.omp/wt 下制造未登记的空目录与同 HEAD 悬空分支

**操作步骤**
1. 在临时仓库选择同名新分支创建会话级 worktree，观察不再报路径已存在
2. 用 git worktree list --porcelain 核对新工作树与分支已登记
3. 打开项目右键 Worktree 列表并刷新，核对新工作树出现
4. 制造非空残留目录与有新提交的同名分支，分别重试并核对内容、分支 HEAD 均未被改动

**预期结果**：空目录与同基准提交的悬空分支可恢复且列表可见；非空目录、已登记工作树、被占用分支和不同 HEAD 分支均明确拒绝并保留原状

**验证历史**
- 2026-12-20T03:45:26.910Z / 2.15.3-test / blocked：未通过真实桌面 IPC 完成空目录/悬空分支恢复及非空目录/不同 HEAD 分支拒绝对照；主窗口并发切换导致项目与 worktree 列表入口无法保持受控。未把历史隔离调试结果作为本轮证据。 证据：QA-072/2.15.3-test/notes.md（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T04:55:52.926Z / 2.15.3-test / blocked：未通过本轮受控桌面流程完成空目录/悬空分支恢复、非空目录与不同 HEAD 拒绝对照及列表刷新。测试实例仍有其他会话活动，且稳定版占用共享状态写锁；未把他人 worktree 结果计为本轮证据。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T06:36:23.328Z / 2.15.3-test / blocked：未通过本轮受控桌面流程完成空目录/悬空分支恢复、非空目录与不同 HEAD 拒绝对照及列表刷新；测试实例仍有其他会话活动，稳定版占用共享状态写锁，未把他人 worktree 结果计为本轮证据。证据：docs/screenshots/manual-qa-2.15.3-test/notes.md。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test build 2.15.3-test-1797732656 PID 14392）

### QA-074 · Git 工作树安全生命周期

- 待测试点：真实桌面端验证源项目配置继承、创建失败中止、列表状态与进入会话、脏树删除确认、运行中会话保护、目录缺失残留清理。
- 记录时间：2026-12-19T12:10:00.000Z
- 版本号：2.15.3
- 状态：blocked
- 核心回归：是
- 来源：worktree 实现与可用性评估及安全改进｜2026-12-19

**前置条件**
- 启动包含本次 worktree 安全改进的 OMP Desktop 测试包，版本与源码 Cargo.toml 一致
- 使用隔离临时 Git 仓库，包含一个有未提交改动的 worktree 与一个有运行中会话的 worktree
- 源项目配置附加目录、专家团、项目 MCP、记忆与护栏

**操作步骤**
1. 开启 worktree 新建会话，确认实际 cwd 在 ~/.omp/wt，源项目附加目录、专家团、MCP、记忆与护栏生效
2. 让 worktree 创建失败，确认提示会话未启动且没有在主目录创建会话
3. 打开项目右键 Worktree 列表，核对主树、脏/未跟踪标记、运行中会话数与进入/新建会话按钮
4. 进入已有会话并新建会话，确认路由 cwd 指向所选工作树
5. 删除脏工作树，确认二次文案说明内容丢失且只有确认后才强制删除
6. 删除有运行中会话的工作树，确认被拒绝；手工删除另一个工作树目录后从列表清理残留元数据

**预期结果**：配置继承不改变真实 cwd；创建失败不回落主目录；列表状态与会话入口正确；脏树需明确确认；运行中会话不可删除；缺失目录残留可清理且不会删除普通目录。

**验证历史**
- 2026-12-20T03:45:27.170Z / 2.15.3-test / blocked：未通过真实桌面完成源项目配置继承、创建失败中止、脏树删除确认、运行中会话保护与缺失目录残留清理；主窗口并发切换，worktree 列表和会话入口无法保持受控。 证据：QA-074/2.15.3-test/notes.md（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T04:55:53.104Z / 2.15.3-test / blocked：未完成源项目配置继承、创建失败不回落、脏树删除确认、运行中会话保护与缺失目录清理的完整闭环。测试实例仍有其他会话活动，稳定版占用共享状态写锁；未修改真实用户配置，未把他人 worktree 结果计为本轮证据。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T06:36:23.540Z / 2.15.3-test / blocked：未完成源项目配置继承、创建失败不回落、脏树删除确认、运行中会话保护与缺失目录清理；测试实例仍有其他会话活动，稳定版占用共享状态写锁，未修改真实用户工作树。证据：docs/screenshots/manual-qa-2.15.3-test/notes.md。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test build 2.15.3-test-1797732656 PID 14392）

### QA-002 · 侧栏历史会话

- 待测试点：在真实桌面端从侧栏打开历史会话，验证历史加载、运行状态、继续收发与重启后的记录完整性。
- 记录时间：2026-12-14T08:30:20.640Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a26ac0-7465-756b-ada2-e959b9f5cf23｜检查下最近2天的应用异常日志，看看有没有

**前置条件**
- 存在含多轮工具调用的历史会话
- omp 与模型配置可用

**操作步骤**
1. 从侧栏打开历史会话
2. 核对历史消息、工具结果与状态
3. 发送新消息并确认写入同一会话
4. 关闭应用后重新打开该会话

**预期结果**：历史会话可打开并继续对话，消息归属同一会话，重启后记录完整，不回到欢迎页或报占位 ID 恢复失败。

**验证历史**
- 2026-12-14T14:59:01.108Z / 2.9.0-test / blocked：需在侧栏打开历史会话、发送消息并重启应用核对记录；测试期间用户正在操作主窗口，未执行点击与重启。只读观测：侧栏列出历史会话，并带「运行失败：上次未正常结束」「会话进程已退出（code 1）」标记。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-002/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:32.087Z / 2.10.0-test / blocked：未执行：按约定不重启/不关闭当前进程（PID 33760），步骤4「关闭应用后重新打开」无法在本会话内完成；步骤1-3 需切换侧栏会话并写入同一会话，会打断当前真机测试会话。只读观测：侧栏正常列出 11 个项目分组与历史会话（含工具调用），侧栏 2 个会话显示「运行失败：上次未正常结束（应用被关闭或异常退出）」；crash-marker-33760.txt 随启动创建；启动日志 2 条「文件兜底识别到上次未跑完的回合」（01a27880、01a2789e，均在 F:\tmp）。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-002/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:48.620Z / 2.11.1-test / blocked：未执行侧栏打开历史会话、发送消息与重启核对（重启会终止当前测试进程，且主窗口有其他会话交互）。只读观测：侧栏列出 13 个项目分组与历史会话（含运行中/失败标记），本次运行启动日志「文件兜底识别到上次未跑完的回合」1 条（task 01a27c16-0147-768c-904d-913c9093a493，11:06:59），侧栏 5 个会话带「运行失败：上次未正常结束（应用被关闭或异常退出）」。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-002/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T06:37:24.312Z / 2.11.1-test / passed：通过（新测试包 2.11.1-test，build 2.11.1-1797398668，真实桌面端）：① 在搜索面板（Ctrl+K）搜索「QA-037 跨项目协作」命中历史任务，点击后路由进入 task=01a27ce4-cce1-778d-82f9-901e8df2317c&cwd=F:%5Ctmp；历史先显示「加载历史 0/0」约 4 秒后完整渲染（消息「这是 QA-037 跨项目协作复测…」「FILE: AB」），无报错；② 在该历史会话继续发送「QA-002-PING 请只回复 QA002-OK，不要调用任何工具。」，模型回复「QA002-OK」，UIA 可见；③ 强制结束测试版进程（PID 32852）并重启（新 PID 27736）：重启后侧栏多个会话标记「运行失败：上次未正常结束（应用被关闭或异常退出）」，搜索重新打开同一历史会话，历史消息「FILE: AB」「QA-002-PING…」「QA002-OK」全部仍在，记录完整。说明：本轮重启为强杀后重启（验证持久化落盘完整性）；正常退出/托盘退出路径未测。证据：QA-002/2.11.1-test/qa-uia-palette-search.txt、qa-uia-history-loaded.txt、qa-uia-history-continued.txt、qa-uia-after-restart-sidebar.txt、qa-uia-history-after-restart.txt。（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797398668，PID 32852→27736 重启后））
- 2026-12-20T03:45:28.222Z / 2.15.3-test / blocked：核心回归未执行：未从侧栏受控打开历史会话并继续收发；未重启当前 PID 14392，因此关闭后重开与记录完整性未验证。 证据：QA-002/2.15.3-test/notes.md（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T04:55:52.013Z / 2.15.3-test / blocked：未完成重启核对：当前测试实例 PID 14392 正承载本轮执行器，重启会终止执行链路。历史会话打开、消息与工具结果已观察，但未把关闭后重开记录完整性记为通过。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T06:36:22.891Z / 2.15.3-test / blocked：历史会话打开、消息与工具结果已观察；未执行关闭后重开核对，因为重启会终止承载本轮执行器的 PID 14392。证据：docs/screenshots/manual-qa-2.15.3-test/notes.md。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test build 2.15.3-test-1797732656 PID 14392）

### QA-003 · 异常会话右键菜单

- 待测试点：核对异常会话菜单、取消异常标识的即时与持久化行为，以及新失败回合重新标记。
- 记录时间：2026-12-14T08:30:20.640Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a268f7-d114-7726-bf52-952eb353e6fe｜异常会话右键菜单选项调整；01a268f7-d114-7726-bf52-952eb353e6fe｜异常会话右键菜单选项调整｜2026-12-12T06:45:01.125Z

**前置条件**
- 准备一个已判定失败或异常的会话

**操作步骤**
1. 右键异常会话并核对菜单项
2. 点击取消异常标识并核对 toast、内存状态与磁盘标记
3. 重启应用后检查标识
4. 制造一次新的失败回合

**预期结果**：菜单符合调整要求；取消后标识不复活；新的真实失败按新时间戳重新标记。

**验证历史**
- 2026-12-14T14:59:01.137Z / 2.9.0-test / blocked：需右键异常会话菜单、点击取消异常标识并重启应用核对持久化；未执行（用户正在操作主窗口，重启被排除）。只读观测：侧栏有 2 个带「运行失败：上次未正常结束（应用被关闭或异常退出）」标记的会话，可作后续人工测试对象。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-003/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:32.368Z / 2.10.0-test / blocked：未执行右键菜单与重启后持久化核对：重启被排除。只读观测：侧栏存在 2 个带「运行失败：上次未正常结束（应用被关闭或异常退出）」标记的会话，可作后续人工测试对象；侧栏 2 个会话显示「运行失败：上次未正常结束（应用被关闭或异常退出）」；crash-marker-33760.txt 随启动创建；启动日志 2 条「文件兜底识别到上次未跑完的回合」（01a27880、01a2789e，均在 F:\tmp）。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-003/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:48.842Z / 2.11.1-test / blocked：未执行异常会话右键菜单、点击取消异常标识与重启后核对（不重启/不终止 PID 10620，主窗口有其他交互）。只读观测：侧栏 5 个会话带「运行失败：上次未正常结束（应用被关闭或异常退出）」按钮与分组标签（Gitee 更新缺少迁移连接串配置、GitHub Actions 失败修复、查看PR当前状态、技能验证与GitHub提速hosts修改、笔记本卡顿瓶颈定位）；未构造新的失败回合。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-003/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T06:56:14.774Z / 2.11.1-test / passed：通过（新测试包 2.11.1-test，build 2.11.1-1797398668，真实桌面端）：① 右键异常会话「Gitee 更新缺少迁移连接串配置」弹出菜单：置顶、颜色标注、取消异常标识、修改会话名称、复制会话 ID、复制会话文件路径、复制会话、同步这条会话、分隔线、归档会话（符合 sessionMenuItems 定义）；② 点击「取消异常标识」：右下角出现 toast「已取消异常标识」，侧栏该行即时从「运行失败：上次未正常结束（应用被关闭或异常退出） Gitee 更新缺少迁移连接串配置」变为「Gitee 更新缺少迁移连接串配置」；③ 强制结束并重启测试版（PID 27736→36348）：启动「打开哪个会话？」清单中 Gitee 不再以「异常」列出，侧栏该行仍无异常前缀——内存状态与 localStorage 持久化均清除；④ 制造新的真实失败：重新打开该会话发送 QA-003-FAIL-TEST（要求 sleep 30），会话就绪后切到欢迎页使其后台运行，强杀其 omp 子进程（pid=41672，code=-1）：app.log 记录「omp 异常退出 … code=Some(-1)」与「会话运行失败 … taskId=01a279ab-59ea-7035-8445-3e2e67ae6e4d … at=1797404008542」；侧栏该行重新标记为「运行失败 Gitee 更新缺少迁移连接串配置 1 分钟前」。说明：首次在会话前台时强杀 omp，因当前正在查看会话（进入会话即记已查看水位线），侧栏红点不显示；切到后台后再次失败按新时间戳重新标记，符合「看过即撤、新失败重新提示」设计。证据：QA-003/2.11.1-test/qa-uia-context-menu.txt、qa-uia-cleared-immediate.txt、qa-uia-restart-startup-dialog.txt、qa-uia-restart-sidebar.txt、qa-uia-new-failure-remark.txt、qa-uia-toast.txt、qa003-applog.txt。（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797398668，PID 25568））
- 2026-12-20T03:45:28.355Z / 2.15.3-test / blocked：核心回归未执行：未执行取消异常标识、重启后持久化与新失败回合重新标记；重启当前进程会中断本轮测试，未执行。 证据：QA-003/2.15.3-test/notes.md（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T04:55:52.161Z / 2.15.3-test / blocked：未执行异常会话右键取消标识、重启持久化与新失败回合重新标记；重启当前 PID 14392 会中断执行器。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T06:36:23.117Z / 2.15.3-test / blocked：未执行异常会话取消标识、重启持久化与新失败回合重新标记；重启当前 PID 14392 会中断执行链路。证据：docs/screenshots/manual-qa-2.15.3-test/notes.md。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test build 2.15.3-test-1797732656 PID 14392）

### QA-017 · 副窗口图片预览与 Ctrl 点击

- 待测试点：在真实桌面文件树中打开图片并验证预览布局和 Ctrl 点击行为。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a24e30-26bd-725b-9eb4-07d9ff25b8cd｜副窗口图片预览与Ctrl点击行为修复｜2026-12-07T01:48:28.221Z

**前置条件**
- 启动真实 Tauri 桌面端
- 项目包含 PNG、JPG 等可预览图片
- 文件树可读取项目目录

**操作步骤**
1. 双击图片打开预览
2. 检查完整渲染、data URL 内容及分段条隐藏
3. 验证 Ctrl 点击的目标窗口和文件定位
4. 关闭预览并检查窗口状态恢复

**预期结果**：真实图片正常显示且不出现二进制文件文案，Ctrl 点击行为符合修复后的约定。

**验证历史**
- 2026-12-14T14:59:01.468Z / 2.9.0-test / blocked：需在文件树双击图片并 Ctrl 点击；用户正在操作主窗口，未执行点击。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-017/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:35.788Z / 2.10.0-test / blocked：需在文件树双击图片打开副窗口并 Ctrl 点击；未执行该交互（文件树入口为「查看文件: <项目>」，双击行为与 Ctrl 点击目标窗口未实测）。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-017/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:51.345Z / 2.11.1-test / blocked：未在真实文件树双击图片打开副窗口并验证 Ctrl 点击目标窗口（未做界面点击交互）。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-017/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T07:11:09.721Z / 2.11.1-test / passed：通过（新测试包 2.11.1-test，build 2.11.1-1797398668，真实桌面端 PID 43792）：① 在 ompDesktop 项目会话中点击「查看文件: ompDesktop」打开副窗口「项目」文件树，筛选并双击展开 docs→screenshots，双击 workbench.png：文件预览切换为 Window「文件预览：docs/screenshots/workbench.png」，头部显示路径与 220.2 KB，正文渲染 Image「docs/screenshots/workbench.png」830x519（视觉截图确认完整显示为工作台截图，非二进制文件提示、无行号/分段条）；代码路径为 FileViewPane imagePreview 分支通过 readImageFile 读取后拼 data:image/png;base64（image-src.ts）。② Ctrl+点击验证：模型消息输出绝对路径 F:/personalProject/ompDesktop/docs/screenshots/workbench.png，按住 Ctrl 单击链接后，系统默认文件管理器（rustyfiles）打开新窗口「screenshots - rustyfiles」，UIA 文件列表存在 workbench.png 且 SelectionItemPattern.IsSelected=True（文件已定位选中）；窗口位于 docs/screenshots 目录。相对路径 docs/screenshots/workbench.png 单击/Ctrl 单击不触发打开（符合 markdown.ts 仅识别绝对路径锚点的实现）。③ 点击「返回文件列表」恢复文件树面板；点击「关闭详情窗口」后副窗口关闭，布局恢复（主输入框宽度回到 1334）。证据：QA-017/2.11.1-test/qa-uia-file-tree-opened.txt、qa-uia-image-preview.txt、qa017-preview.png、qa-uia-back-to-tree.txt、qa-uia-details-closed.txt、qa-uia-abs-path-message.txt、qa-uia-file-manager-window.txt、qa017-selected.txt。（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797398668，PID 43792））
- 2026-12-20T03:45:28.497Z / 2.15.3-test / blocked：核心回归未执行：未成功打开并保持项目文件树副窗口，未执行图片双击预览、data URL/分段条核对、Ctrl 点击定位与关闭恢复。 证据：QA-017/2.15.3-test/notes.md（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T04:55:52.315Z / 2.15.3-test / blocked：部分实测：真实文件树搜索并打开 docs/screenshots/workbench.png，Image 元素 745x467，目视完整渲染，无二进制文案、行号或分段条；Ctrl 点击目标窗口与文件定位、关闭恢复未完成。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T06:36:22.269Z / 2.15.3-test / blocked：真实文件树打开 docs/screenshots/workbench.png，Image 745x467 完整渲染且无二进制文案/行号/分段条；Ctrl 点击打开 screenshots - rustyfiles，workbench.png SelectionItemPattern.IsSelected=True。本轮未完成关闭预览并检查窗口状态恢复，因此不记为通过。证据：docs/screenshots/manual-qa-2.15.3-test/qa017-image-preview.png、qa017-explorer-selected.png。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test build 2.15.3-test-1797732656 PID 14392）
- 2026-12-20T06:40:12.427Z / 2.15.3-test / blocked：图片预览与 Ctrl 点击定位已实测，但本轮未完成关闭预览并检查窗口状态恢复，不能记为完整通过。证据：docs/screenshots/manual-qa-2.15.3-test/qa017-image-preview.png、qa017-explorer-selected.png。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test build 2.15.3-test-1797732656 PID 14392）

### QA-039 · 项目菜单与今日用量

- 待测试点：真实 WebView2 中项目菜单限高、搜索、移动安全边距及用量比例条悬浮提示。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a2733a-a5aa-729c-bc2d-cf0e3c4c84f2｜1. 新建会话，选择项目存在2个问题 1｜2026-12-14 22:26–23:14

**前置条件**
- 安装包含 ProjectMenu 与 TodayUsageWidget 改动的新版本
- 准备足够多项目以触发滚动及含极小占比分段的今日用量

**操作步骤**
1. 打开项目菜单并检查限高、内部滚动和安全边距
2. 按名称、路径、远程主机搜索并检查空态、Esc 和选择闭环
3. 悬停今日用量比例条并检查模型名、Token 用量和占比
4. 确认比例条无文字且小占比分段无残破标签

**预期结果**：真实 WebView2 中项目菜单不被裁切，搜索和选择正常；用量比例条仅显示分段，悬浮提示完整准确。

**验证历史**
- 2026-12-14T14:59:01.967Z / 2.9.0-test / blocked：只读观测：侧栏底部今日用量比例条为纯分段条（step-5/glm-5.4/deepseek-v4.1-flash/GLM-5.3 四段，条上无文字）。项目菜单限高、搜索闭环与悬浮提示需界面操作，未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-039/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:41.943Z / 2.10.0-test / blocked：已实测今日用量悬浮提示：悬停弹出含模型名、token 量与占比（deepseek-v4.1-flash 582M tokens 83.6%、step-5 53.5M tokens 7.7%、MiniMax-M3.1-Flash 30.7M tokens 4.4%），比例条本身为纯分段无文字。未完成：项目菜单浮层被侧栏遮挡且 UIA 不暴露浮层项，限高/内部滚动/搜索闭环/Esc 未稳定验证（源码 ProjectMenu.vue:179 确认 max-height: min(60vh,480px) + overflow-y:auto）。证据：QA-039/2.10.0-test/03-usage-hover.png、04-projectmenu-open.png、05-menu.png、06-menu-open.png 证据：~/.omp/agent/manual-qa/ompdesktop/QA-039/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:55.612Z / 2.11.1-test / blocked：部分实测：真实 WebView2 侧栏底部今日用量观测到纯分段比例条与图例（deepseek-v4.1-flash 49.4M tokens、glm-5.4 45.3M tokens，总计 94.7M tokens，549 条对话；UIA Image 描述「deepseek-v4.1-flash 48.7M tokens 51.8%，glm-5.4 45.3M tokens 48.2%」，ListItem 列出各模型用量），比例条无文字标签。项目菜单限高、内部滚动/搜索、移动安全边距、Esc 与选择闭环未实测。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-039/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T04:17:56.535Z / 2.11.1-test / blocked：部分实测（浏览器远程端同前端构建，非桌面 WebView2）：项目菜单 .project-menu width=268 height=434，列表 scrollHeight=451 > clientHeight=398（maxHeight 398.4px=60vh，overflowY auto，底部 503 < 视口 664）；搜索框 placeholder「搜索项目名称或路径」；搜 tmp 仅剩「开发tmp」；无匹配显示「没有匹配的项目」；Esc 关闭后 .project-menu 移除；当前项「开发ompDesktop」selected。手机端今日用量 0 tokens/无分段（与桌面数据不一致），无法验证悬停提示；桌面 WebView2 真实悬停与菜单安全边距未复测。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-039/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T06:25:36.781Z / 2.11.1-test / passed：通过（测试包 2.11.1-test，build 2.11.1-1797398668）：项目菜单（同一前端构建的 Chromium 移动视口 DOM 实测）：.project-menu 宽 268 高 434，列表 maxHeight 398.4px（60vh）、clientHeight 398、scrollHeight 483、overflow-y auto（内部滚动）；13 个项目选项含 gc-report-factory；搜索框 placeholder「搜索项目名称或路径」；搜 tmp 仅剩「开发tmp」；搜路径 personalProject 得 6 个项目；无匹配显示「没有匹配的项目」；Esc 关闭后菜单移除。桌面 WebView2 UIA 实测今日用量：比例条 Image aria「deepseek-v4.1-flash 281M tokens 86.1%，glm-5.4 45.3M tokens 13.9%」；下方模型 ListItem「auto/deepseek-v4.1-flash 281M tokens · 86.1%」「glm-5.4 45.3M tokens · 13.9%」；远程 DOM 同构建核对分段：.wb-usage-bar 文本为空（无文字标签），2 个分段 title 属性分别为「deepseek-v4.1-flash 285M tokens · 86.3%」「glm-5.4 45.3M tokens · 13.7%」（原生 title 即悬浮提示内容），宽度 253/40 无残破标签。注：桌面 WebView2 项目菜单浮层 UIA 不暴露，菜单交互以同前端构建浏览器实测为准。证据：QA-039/2.11.1-test/qa039-usage.json、qa039-usage-loaded.png、qa-uia-desktop-usage.txt、qa039-desktop-hover.png。（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797398668，PID 32852））
- 2026-12-20T03:45:27.815Z / 2.15.3-test / blocked：核心回归部分只读观测：今日用量比例条与模型分段可读取；项目视图被并发会话切换，未完成限高、内部滚动、搜索、Esc、选择闭环与悬浮提示的完整实测。 证据：QA-039/2.15.3-test/notes.md（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T04:55:51.799Z / 2.15.3-test / blocked：部分实测：真实 WebView2 项目菜单打开、限高与内部列表可见；名称 tmp 搜索命中开发 tmp，选择项目闭环正常；今日用量比例条纯分段无文字，悬浮提示含模型名、token 与占比。路径搜索、无匹配空态和 Esc 关闭未形成完整闭环。证据见本目录截图与控件文本。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T06:40:12.429Z / 2.15.3-test / blocked：项目菜单限高、名称/路径搜索、空态、Esc 与选择闭环以及用量悬浮提示已实测；未配置远程主机，远程主机搜索验收点未完成，不能记为完整通过。证据：docs/screenshots/manual-qa-2.15.3-test/qa039-path-search.png、qa039-usage-hover.png。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test build 2.15.3-test-1797732656 PID 14392）

### QA-075 · GPUI 与 Tauri 本地共享数据桥

- 待测试点：真实 Tauri 与 GPUI 依次启动时导出/导入人格、提示词、记忆、欢迎草稿与 worktree 归属；只补缺失目标，已有项和未知字段不覆盖，第二实例只读，高版本与损坏文件拒绝写入。
- 记录时间：2026-12-22T21:26:47.475+08:00
- 版本号：2.16.0
- 状态：pending
- 核心回归：是
- 来源：未记录

**前置条件**
- 安装 2.16.0 或更新测试包，并准备独立的 APPDATA 与 USERPROFILE 测试数据目录
- Tauri 中存在人格、提示词、会话记忆与本地欢迎草稿，并在 GPUI 共享文件中准备未知字段和已有欢迎草稿
- 准备一份 schemaVersion=2 与一份损坏 JSON 文件作为拒绝写入样本

**操作步骤**
1. 启动 Tauri 收集快照并调用共享数据导出，核对导出包含真实人格、提示词、记忆、本地欢迎草稿和 worktree 归属
2. 启动 GPUI 导入导出值，确认缺失文件被创建，已有文件、已有项目和未知字段保持不变
3. 在 GPUI 保持运行期间启动第二个 Tauri 实例并尝试导入，确认只读降级且文件不被写入
4. 用 schemaVersion=2 与损坏 JSON 再次导入，确认明确报错且原文件未被覆盖
5. 退出 GPUI 后让 Tauri 导入 GPUI 新写入的数据，确认仅报告实际导入的字段被回写旧版存储

**预期结果**：两端按同一契约交换数据；已有目标与未知字段不被覆盖或删除；写锁互斥、高版本与损坏文件拒绝写入且无部分回写；导出与回写只使用真实本地数据。

**验证历史**
- 暂无

### QA-076 · GPUI 本机会话界面全流程

- 待测试点：真实 GPUI 窗口中验证模型目录加载、项目/分支/模式/人格/模型/思考下拉、人格名称与 ID、目标弹窗、侧栏右键、居中弹窗与 760px 窄窗。
- 记录时间：2026-12-22T22:40:00.000+08:00
- 版本号：2.16.0
- 状态：pending
- 核心回归：是
- 来源：未记录

**前置条件**
- 安装 2.16.0 或更新测试包，使用独立 USERPROFILE、APPDATA、LOCALAPPDATA 测试目录
- 准备真实 Git 项目（main 与两个分支）、chat 与非 chat 模型目录、启用的人格和一条本地会话
- 准备可用的模型目录，确认 omp models --json 与 --kind all --json 均可返回数据

**操作步骤**
1. 启动 GPUI 确认首页无模型目录错误，项目与分支显示真实值
2. 打开项目/分支/模式/人格/模型/思考/更多下拉，核对供应商分组、能力标签、人格名称与 ID、模型菜单位于思考左侧
3. 选择人格后核对工具栏显示「名称 (ID)」，打开目标弹窗填写目标与费用上限并取消，核对草稿恢复
4. 右键侧栏会话核对按运行状态动态生成的菜单项
5. 依次打开终端、智能体、用量统计、历史会话、设置、诊断、模型管理与 Git 管理，核对居中弹窗与真实数据
6. 将窗口缩至 760px 宽，打开模型菜单确认锚定弹层不溢出视口且可滚动
7. 运行 omp-core 与 desktop-gpui 单元/窗口测试，覆盖模型目录 thinking 数组、人格标签与工具栏顺序

**预期结果**：所有流程均由真实数据驱动；模型选择仅列 chat 并按供应商分组；人格展示真实名称与 ID；工具栏模型在思考左侧；各弹窗居中且可关闭；760px 窄窗下拉不溢出；模型目录解析与窗口测试全通过。

**验证历史**
- 暂无

### QA-077 · WebView 失活自愈

- 待测试点：真实 Windows 测试包默认启动不弹前台控制台窗口、日志目录不生成 webview2/chromium.log，设 OMPDESKTOP_WEBVIEW_LOG=1 才生成 Chromium 日志；从旧版本继承 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 日志参数启动时会剥离该参数且不弹窗；强制结束其 WebView2 浏览器进程后，应用在 30 秒内自动重启；10 分钟内再次触发只弹原生提示、不再自动重启。
- 记录时间：2026-12-22T23:37:09.000+08:00
- 版本号：2.16.0
- 状态：pending
- 核心回归：否
- 来源：未记录

**前置条件**
- 安装 2.16.0-test 或更新测试包，使用独立 USERPROFILE、APPDATA、LOCALAPPDATA 测试目录
- 能按命令行参数（user-data-dir 指向测试包数据目录）在任务管理器或命令行定位测试包自己的 msedgewebview2.exe 浏览器进程，不得误杀其它应用的 WebView2

**操作步骤**
1. 默认（不设 OMPDESKTOP_WEBVIEW_LOG）启动测试包并等待 40 秒以上，确认没有多出的前台控制台窗口，应用日志目录下没有 webview2/chromium.log
2. 带环境变量 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--enable-logging=file --log-file="<日志目录>\webview2\chromium.log" 启动测试包（模拟旧版本自更新继承），确认同样不弹前台控制台窗口
3. 结束测试包的 msedgewebview2.exe 浏览器进程，等待不超过 30 秒，确认应用自动重新拉起且界面可用
4. 确认 app.log 记录 WebView 失活与自动重启，重新拉起后侧栏把上次运行中的会话标记为失败
5. 在 10 分钟内再次结束浏览器进程，确认只弹出原生提示对话框而不再自动重启
6. 设 OMPDESKTOP_WEBVIEW_LOG=1 重启测试包，确认日志目录生成 webview2/chromium.log 且含 Chromium 日志行、不含模型密钥等凭据（多出的前台控制台窗口是该开关的已知代价）

**预期结果**：默认启动无前台控制台窗口且不写 Chromium 日志；继承旧版本日志参数启动时该参数被剥离且不弹窗；浏览器进程被结束后应用自动重启恢复，界面可用；冷却期内不重复重启，只提示用户；失活原因有日志留痕；开启 OMPDESKTOP_WEBVIEW_LOG=1 时 Chromium 日志落盘在日志目录的 webview2 子目录。

**验证历史**
- 暂无

### QA-078 · 空参工具调用提示

- 待测试点：真实桌面端用会在长上下文下发出空参数工具调用的模型（workbuddy/mimo-v2.6-pro，上下文 ≥150K）时，连续两次参数校验失败后会话流出现系统行，说明不是工具/桌面端故障并给出当前模型与出路；偶发一次不提示；同一段连续失败只提示一条。
- 记录时间：2026-12-23T11:11:38.000+08:00
- 版本号：2.16.0
- 状态：pending
- 核心回归：否
- 来源：未记录

**前置条件**
- 安装 2.16.0-test 或更新测试包，本机 omp ≥19.8.0
- 模型配置里有 magpie/workbuddy/mimo-v2.6-pro（或任一在长上下文下会输出空参的模型），并准备一个上下文 ≥150K token 的长会话
- 准备一个只调一次工具就收尾的短会话，用于验证偶发一次不提示

**操作步骤**
1. 在长会话里切换模型为 workbuddy/mimo-v2.6-pro，发送需要连续调用工具（bash/read/grep）的提示词，直到出现参数校验失败的工具卡
2. 确认连续第 2 次空参失败后，会话流出现系统行，含失败次数、最近一次工具名与当前模型
3. 继续让模型重试，确认同一段连续失败只出现一条系统行，不刷屏
4. 切换为正常模型或压缩上下文，确认工具调用恢复且不再出现该系统行
5. 在短会话里制造一次空参失败，确认单次不提示

**预期结果**：连续空参失败达 2 次时出现一条系统行，明确说明是模型在长上下文下的输出退化、不是工具或桌面端故障，并给出压缩上下文/换模型的建议；同一段连续失败不重复提示；中间有工具正常结束后计数归零。

**验证历史**
- 暂无

### QA-079 · 新建会话选择已有 worktree 的分支

- 待测试点：真实桌面端在新建会话分支选择器中选择已被其他 worktree 检出的分支（如 gpui-new），会话直接在该工作树目录启动且不重复建 worktree；项目本身是工作树时主检出分支同样可复用；目录已丢失的工作树条目置灰不可选。
- 记录时间：2026-12-23T18:58:39+08:00
- 版本号：2.16.0
- 状态：pending
- 核心回归：否
- 来源：未记录

**前置条件**
- 安装 2.16.0-test 或更新测试包
- 准备隔离的临时 Git 仓库：main 有提交，另有分支 gpui-new 已在 ~/.omp/wt 下检出为 worktree
- 可在文件管理器中手工删除一个 worktree 目录以制造 prunable 条目

**操作步骤**
1. 在主仓库的新建会话页打开分支选择器，确认 gpui-new 显示「已有工作树」徽标且可点击
2. 选中 gpui-new 后发送首条消息，确认会话启动、实际工作目录为该 worktree 路径，且不弹出「已创建 worktree」提示
3. 在 Worktree 列表中对主检出目录点「新建会话」，确认分支选择器里主检出的 main 显示「已有工作树」并可选中，启动后会话工作目录为主检出路径
4. 手工删除 gpui-new 对应的工作树目录后刷新选择器，确认该分支置灰、显示「工作树已丢失」且点击无效

**预期结果**：已有工作树的分支可选并复用该目录，不再重复创建 worktree；项目本身是工作树时主检出分支同样可复用其路径；目录丢失的工作树置灰不可选，避免会话落进不存在的目录。

**验证历史**
- 暂无

### QA-080 · worktree 目录自动加入项目附加目录

- 待测试点：真实桌面端创建或进入 worktree 会话后，源项目项目设置的附加目录自动出现该工作树路径，护栏放行与多根下发生效；移除 worktree 后该路径自动从附加目录消失。
- 记录时间：2026-12-23T12:55:49.140Z
- 版本号：2.16.0
- 状态：pending
- 核心回归：是
- 来源：worktree 目录自动登记到项目附加目录｜2026-12-23

**前置条件**
- 启动包含本次改动的 OMP Desktop 测试包，版本与源码 Cargo.toml 一致
- 使用隔离的临时 Git 仓库，且源项目已登记在应用项目列表

**操作步骤**
1. 在临时仓库开启 worktree 新建会话，确认实际 cwd 在 ~/.omp/wt，打开项目设置确认附加目录自动出现该工作树路径
2. 在源项目普通会话中双击 worktree 内文件路径，确认可预览；确认该会话护栏与 --add-dir 包含该 worktree 目录
3. 从项目右键 Worktree 列表进入已有工作树并新建会话，重开项目设置确认对应工作树路径已在附加目录
4. 移除一个已无运行中会话的 worktree，确认它的路径从项目附加目录自动消失且项目设置可正常保存

**预期结果**：worktree 会话启动后源项目附加目录自动包含工作树路径且立即可用于护栏与文件预览；移除 worktree 后附加目录同步清理，不残留不可访问目录。

**验证历史**
- 暂无

### QA-081 · 长会话尾页加载与 RPC 输出防积压

- 待测试点：真实桌面端打开 1100+ 条长会话默认只加载尾页，早期提问可搜索并跳到目标页；长时间流式输出与大工具输出下界面卡顿不触发 RPC spool 退出或 WebView OOM，恢复后工具终态仍在。
- 记录时间：2026-12-24T04:50:00.000Z
- 版本号：2.17.4
- 状态：pending
- 核心回归：是
- 来源：长会话全量加载与 RPC 输出积压导致退出｜2026-12-24

**前置条件**
- 启动包含本次改动的 OMP Desktop 测试包，版本与源码 Cargo.toml 一致
- 准备一个 1100+ 条消息的真实会话，以及一个会产生 10MB 以上持续输出的构建命令

**操作步骤**
1. 打开 1100+ 条长会话，确认首屏只加载尾页；在历史问题面板点击早期提问，确认通过搜索定位并加载目标页后准确跳转，未全量加载历史
2. 运行持续输出的大构建命令，期间切换会话或让主窗口短暂卡顿，确认 omp 不退出、界面不白屏，结束后构建结果与错误输出完整可见
3. 触发一次超过 8MiB 的工具结果或关键帧，确认界面正常渲染该结果，未出现崩溃或空白消息
4. 重复切换多个长会话并运行任务，确认内存占用有上限且无 WebView2 渲染进程崩溃

**预期结果**：长会话默认只驻留尾页，早期提问可分页搜索定位；界面卡顿或大输出期间 omp 不因 128MiB spool 退出，WebView 不 OOM，关键终态不丢失。

**验证历史**
- 暂无

### QA-082 · 会话内后台工作流进度可视化

- 待测试点：真实 omp 会话里模型通过 workflow 工具运行工作流时，消息流末尾出现只读进度卡（阶段/子任务/运行中/失败/tokens/耗时），任务面板列出子智能体并点击聚焦卡片项，输入栏与侧栏显示运行态；结束后卡片显示完成/失败、进度轮询停止、只发一次终态通知，重启后旧运行显示已中断且不再计忙碌。
- 记录时间：2026-12-25T17:08:10+08:00
- 版本号：2.17.4
- 状态：pending
- 核心回归：是
- 来源：会话内后台工作流进度可视化需求｜2026-12-25

**前置条件**
- 启动包含本次改动的 OMP Desktop 测试包，版本与源码 Cargo.toml 一致
- 模型可调用 workflow 工具运行多阶段多 agent 的工作流（含并行阶段与一个会失败的分支）

**操作步骤**
1. 在会话中让模型用 workflow 工具运行含多个 agent 的工作流，确认消息流末尾出现进度卡且阶段、运行中/完成/失败计数与 tokens 随运行更新
2. 运行中查看任务面板智能体区与输入栏运行角标、侧栏会话运行态，确认反映工作流子智能体；点击一个子智能体条目确认聚焦到进度卡对应项且不打开右侧详情
3. 运行期间切走再切回会话、刷新页面，确认进度卡与计数从增量条目恢复正确
4. 等待工作流完成（以及另跑一次失败分支），确认状态变为完成/失败并停止轮询，只收到一次终态通知，无停止按钮或工作流中心跳转入口
5. 重启应用后打开该会话，确认进程启动前的旧运行显示已中断且不再让会话保持忙碌

**预期结果**：进度卡与各展示面实时反映插件写入的进度条目；初始拉取只在该会话出现工作流痕迹后发生；终态只通知一次并停止轮询；陈旧运行显示已中断且不计忙碌；全程只读，无额外控制入口。

**验证历史**
- 暂无

### QA-083 · 上下文容量面板的 billion-context 压缩账本

- 待测试点：已安装并启用 billion-context 且当前会话加载该插件的真实桌面会话里，打开上下文容量面板可见「上下文压缩」小节：压缩块数、净省 tokens、上下文占比与实测 bili 状态一致，「运行 /acp」按钮把 /acp 作为普通提示发出并收到插件通知；停用插件或未加载插件的会话不显示该小节；远程端不显示。
- 记录时间：2026-12-26T18:47:00+08:00
- 版本号：2.18.0
- 状态：pending
- 核心回归：否
- 来源：上下文容量面板展示 billion-context 压缩账本需求｜2026-12-26

**前置条件**
- 启动包含本次改动的 OMP Desktop 测试包，版本与源码 Cargo.toml 一致
- 全局启用 billion-context 插件（~/.omp/plugins/omp-plugins.lock.json 中 billion-context 未禁用），并有一个上下文使用量足以产生压缩块的会话

**操作步骤**
1. 在有压缩块的会话里点击状态条上下文胶囊打开上下文容量面板，核对「上下文压缩」小节的压缩块数、净省 tokens、上下文占比与 /acp 输出或 bili 状态接口一致
2. 点击小节里的「运行 /acp」按钮，确认输入区发出 /acp 命令并收到插件返回的压缩状态通知
3. 打开一个未加载 bili 工具的新会话（或停用插件后重开会话），确认上下文容量面板不显示「上下文压缩」小节
4. 切到远程端打开同一面板，确认不显示「上下文压缩」小节

**预期结果**：仅当 billion-context 已安装、全局启用且当前会话实际加载时展示压缩小节，数值与 bili 账本一致；未加载 / 停用 / 读取失败时整段隐藏；「运行 /acp」复用斜杠命令通道；远程端不展示。

**验证历史**
- 暂无

### QA-084 · 多子代理会话的子代理转录轮询不拖垮 omp

- 待测试点：真实桌面端运行 4 个以上并行子代理且转录达数 MB 的会话（如 /omp_dt_dev_squad），打开后台控制台或子代理详情面板并保持打开，会话持续运行不中断；日志无「RPC output spool limit」「远程帧超限」「分片空闲超时」「RPC 请求超时 operation=get_subagent_messages」。
- 记录时间：2026-12-28T03:10:00.000Z
- 版本号：2.19.0
- 状态：pending
- 核心回归：否
- 来源：未记录

**前置条件**
- 真实桌面端连接本机 omp 进程
- 一个会派发 4 个以上并行子代理、子代理转录达数 MB 的提示词（如 /omp_dt_dev_squad）

**操作步骤**
1. 发送多子代理提示词，等待子代理进入 running 且转录达数 MB
2. 打开后台控制台（SubagentPanel）并保持打开超过 10 分钟
3. 点开任一子代理的右侧详情面板（AgentDetailPanel）并保持打开
4. 查看 %LOCALAPPDATA%/com.argustang.ompdesktop/logs/app.log：get_subagent_messages 首拉之后应为 KB 级增量，无 spool limit / 远程帧超限 / 分片空闲超时 / RPC 请求超时
5. 确认会话运行到自然结束，子代理未被「宿主重启」打断

**预期结果**：会话与子代理持续运行至完成；日志无「RPC output spool limit」「远程帧超限」「分片空闲超时」「RPC 请求超时 operation=get_subagent_messages」；子代理转录面板正常显示并增量更新。

**验证历史**
- 暂无

<!-- MANUAL_QA:PENDING:END -->

<!-- MANUAL_QA:ARCHIVED:START -->
## 已归档（13）

### QA-047 · 遥测 v2 异常上报与辅助窗口采集

- 待测试点：在真实桌面端 main 与悬浮面板分别触发异常后等待 flush，核对 OmniDo 收到 schemaVersion=2 的 app_error，reason/operation/component/location/windowLabel/resourceKind/errorType/errorCode 符合白名单且不含 message/stack/路径/URL，异常诊断可见该聚类
- 记录时间：2026-12-15T03:40:46.623Z
- 版本号：2.10.0
- 状态：passed
- 核心回归：否
- 来源：未记录

**前置条件**
- analytics 0.4.3 已部署到 OmniDo 服务端
- 桌面端运行含 v2 遥测上报的测试包并已同意遥测

**操作步骤**
1. 在主窗口触发一次资源加载失败或命令错误，在悬浮面板触发一次 ZCode 重置失败
2. 等待 1 分钟或重启应用触发 flush，查询 analytics_event 中 app_error 的 schemaVersion 与属性
3. 打开异常诊断面板或调用 /actions/errors 与 /actions/error-detail 查看新字段

**预期结果**：新事件为 schemaVersion=2，字段仅含契约枚举/静态标识，无 message/stack/绝对路径/URL；旧 v1 历史仍可查询；辅助窗口错误不再漏报

**验证历史**
- 2026-12-15T09:18:44.248Z / 2.10.0-test / blocked：需 analytics 0.4.3 已部署的 OmniDo 服务端与已同意遥测的测试包；当前包遥测按设计锁定（telemetry.json：enabled=false、locked=true、noticeShown=false、queue=[]、lastVersion=2.10.0、lastSentAt=0、lastError 空。源码 telemetry.rs:1420-1448 的 apply_installation_policy 表明 .test 包未以 OMP_TELEMETRY_ALLOW_TEST=1 构建时按设计锁定遥测，与 docs/telemetry.md:26 一致。），app_error 事件不会发出，schemaVersion=2 字段白名单与异常诊断聚类无法核对。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-047/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-15T11:30:04.510Z / 2.10.0-test / passed：新包 2.10.0-test 实测 app_error schemaVersion=2 真实入队：properties 仅含 action/component=ipc/operation=quota_query_test/reason=network/code=IPC/scope=ipc/stage=ipc/windowLabel=main/fingerprint=e2be75dc0fa4502f/count/enqueuedAt/osVersion；无 message/stack/路径/URL。指纹按 component+operation+reason 计算，不再塌缩成 ipc_error。证据：QA-047/2.10.0-test-new/（app-error-v2-sample.json、telemetry-state.json）。未覆盖 float-panel 窗口与 OmniDo /actions/errors 服务端查询（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（buildId 2.10.0-1797332977，PID 4128）；遥测 enabled=true releaseChannel=test lastError 空）

### QA-041 · 测试版本强制遥测

- 待测试点：真实 .test 安装包的强制开启、不可关闭与安装升级行为。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：passed
- 核心回归：否
- 来源：01a2683a-4d9b-72ed-9915-eee8b26f386b｜遥测关闭入口移至设置基础｜2026-12-12T03:33:21.816Z

**前置条件**
- 构建测试包时设置 OMP_TELEMETRY_ALLOW_TEST=1
- 准备旧版测试安装包及独立测试配置目录

**操作步骤**
1. 安装并首次启动 .test NSIS 包并检查说明弹窗只有同意并继续
2. 检查设置基础页匿名使用统计固定开启且无法关闭
3. 尝试通过界面或命令关闭并确认状态不变、队列不清空
4. 从旧测试包覆盖升级并复查强制策略与渠道标识

**预期结果**：测试包安装后强制遥测立即生效，弹窗和设置页一致，前后端均拒绝关闭，升级不继承错误的关闭状态或渠道状态。

**验证历史**
- 2026-12-14T14:59:02.004Z / 2.9.0-test / blocked：需确认构建时设置 OMP_TELEMETRY_ALLOW_TEST=1 并做旧测试包覆盖升级。只读观测：当前测试包 telemetry.json enabled=false、locked=true、noticeShown=false，首次说明弹窗未出现。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-041/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-14T15:35:51.301Z / 2.9.0-test / blocked：当前 2.9.0-test 包为测试渠道默认锁定：telemetry.json enabled=false、locked=true、noticeShown=false、queue 为空，符合文档「.test 包默认锁定且不弹首次说明」；强制开启（说明弹窗加粗不可关闭、设置页开关禁用）需以 OMP_TELEMETRY_ALLOW_TEST=1 重新构建，本次未产出该包，UI 侧未测。live_flush 单测已证明配置齐全时链路可用。证据：QA-041/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（未带 ALLOW_TEST 构建））
- 2026-12-15T09:18:42.519Z / 2.10.0-test / blocked：需以 OMP_TELEMETRY_ALLOW_TEST=1 重新构建测试包并做旧包覆盖升级；当前 2.10.0-test 未带该构建参数，按设计锁定遥测（telemetry.json：enabled=false、locked=true、noticeShown=false、queue=[]、lastVersion=2.10.0、lastSentAt=0、lastError 空。源码 telemetry.rs:1420-1448 的 apply_installation_policy 表明 .test 包未以 OMP_TELEMETRY_ALLOW_TEST=1 构建时按设计锁定遥测，与 docs/telemetry.md:26 一致。），强制开启、不可关闭与渠道标识未实测。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-041/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-15T11:30:04.661Z / 2.10.0-test / passed：OMP_TELEMETRY_ALLOW_TEST=1 构建的 .test 包强制开启遥测：telemetry.json enabled=true / noticeShown=true / locked=false（allow_test 分支按设计置 locked=false + mandatory=true）/ releaseChannel=test；覆盖升级后旧 enabled=false/locked=true 被改写为新策略，队列未清空并立即上报。版本标识由 tauri.test.conf.json 硬编码 0.0.0-test 修正为 2.10.0-test。证据：QA-041/2.10.0-test/、QA-047/2.10.0-test-new/telemetry-state.json（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（buildId 2.10.0-1797332977，PID 4128）；遥测 enabled=true releaseChannel=test lastError 空）

### QA-040 · 桌面遥测真实上报

- 待测试点：当前版本桌面端在真实采集密钥与 TLS 环境下完成首次说明、开关持久化、事件入库、去重与版本统计。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：passed
- 核心回归：否
- 来源：01a25462-538a-7440-9e45-62726a2cdeaf｜应用版本活跃用户去重统计｜2026-12-08T06:40:59.786Z；01a25979-ecf5-756c-a978-0a932d4b2635｜遥测可用性核查与文本重排版｜2026-12-09 22:55；01a268e0-6f8d-74b4-9dd6-d7eadab5fe24｜遥测功能安全与插件完善度检查｜2026-12-12T07:22:52.457Z；01a268e0-6f8d-74b4-9dd6-d7eadab5fe24｜遥测功能安全与插件完善度检查｜2026-12-12T07:52:15.542Z

**前置条件**
- 构建或运行环境配置有效 .env.telemetry.local、site key、SPKI pin 及测试开关
- 准备可查证的接收端并使用测试用户数据

**操作步骤**
1. 安装并启动当前版本测试包，检查一次性遥测说明
2. 验证同意和关闭选择持久化且后续不重复提醒
3. 关闭后运行并确认不发送事件
4. 开启后触发启动、心跳和退出事件并在接收端核对版本、渠道、平台和去重
5. 按版本查询用户统计并检查设置页 lastError

**预期结果**：首次说明只出现一次；关闭后零上报；开启后事件真实入库、正确去重并形成版本统计，版本与渠道标识准确。

**验证历史**
- 2026-12-14T14:59:01.987Z / 2.9.0-test / blocked：需可查证的遥测接收端与测试采集配置。只读观测：telemetry.json enabled=false、locked=true、noticeShown=false、lastSentAt=0、lastError 为空。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-040/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-14T15:35:51.281Z / 2.9.0-test / blocked：文档指定的真实上报复验命令通过：cargo test --manifest-path src-tauri/Cargo.toml telemetry -- --ignored live_flush 返回 1 passed（telemetry::tests::live_flush_reaches_collector，0.21s），说明采集端 https://omnido.ggbond.fun:1688 可接收本机事件、根证书与 site key 校验正常。未验证：面板侧按安装去重呈现（无 analytics 面板凭据）。当前测试包 telemetry.json 为 enabled=false/locked=true（未以 OMP_TELEMETRY_ALLOW_TEST=1 构建），UI 层不采集。证据：QA-040/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test；cargo test live_flush）
- 2026-12-15T09:18:42.225Z / 2.10.0-test / blocked：需有效采集密钥与可查证接收端；本次未构造。只读观测：telemetry.json：enabled=false、locked=true、noticeShown=false、queue=[]、lastVersion=2.10.0、lastSentAt=0、lastError 空。源码 telemetry.rs:1420-1448 的 apply_installation_policy 表明 .test 包未以 OMP_TELEMETRY_ALLOW_TEST=1 构建时按设计锁定遥测，与 docs/telemetry.md:26 一致。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-040/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-15T11:30:04.816Z / 2.10.0-test / passed：真实采集端上报链路实测：首次说明仅一次（noticeShown=true 后不再弹）；事件 update_check/update_result/app_error 真实入队并在 60 秒 flush 内全部发送（队列 3→0，lastError 为空，lastSentAt 有值）；90 秒稳态观测队列保持 0 无重复发送；事件带 version=2.10.0 / buildId=2.10.0-1797332977 / releaseChannel=test / platform=windows / arch=x86_64 且 eventId 去重。证据：QA-047/2.10.0-test-new/telemetry-state.json（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（buildId 2.10.0-1797332977，PID 4128）；遥测 enabled=true releaseChannel=test lastError 空）

### QA-052 · 回复 ::: 指令块

- 待测试点：在真实桌面端让模型输出 ::: 提示块、:::details 折叠块与 diff 围栏，核对块样式、折叠交互与流式输出中途的显示。
- 记录时间：2026-12-16T01:43:28.000Z
- 版本号：2.11.1
- 状态：passed
- 核心回归：否
- 来源：未记录

**前置条件**
- 新建会话（系统提示词注入只对新会话生效）
- 模型可用

**操作步骤**
1. 新建会话，让模型用提示块总结三条风险、把一段日志放进折叠块、用 diff 展示一处改动
2. 观察流式输出过程中块逐字出现的形态
3. 核对提示块左侧色条与标题、折叠块默认折叠且可展开、diff 的增删行着色
4. 核对块内代码块、列表与路径链接照常渲染
5. 核对未写 ::: 收尾的回复按普通段落显示原文而不丢字

**预期结果**：三种块样式正确、折叠可交互、diff 增删行高亮；流式中不出现残缺的块容器；未闭合块显示原文

**验证历史**
- 2026-12-16T03:34:57.810Z / 2.11.1-test / blocked：未构造新会话让模型输出 ::: 提示块、:::details 折叠块与 diff 围栏并检查流式逐字形态、折叠交互、色条与未闭合块原文显示（本轮未做新建会话模型调用与界面核对），未执行。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-052/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T06:01:20.388Z / 2.11.1-test / passed：通过（新测试包 2.11.1-test，build 2.11.1-1797398668）：在真实桌面 WebView2 新会话（系统提示词已注入排版指令）中实测。步骤1/3：模型按提示输出 :::note 三条风险（标题 + 1-3 列表）、:::details 运行日志、```diff 围栏（- const retries = 3 / + const retries = 5）；UIA 与截图确认提示块标题+列表渲染、details 默认折叠为 Button「运行日志」、diff 有增删行高亮及 DIFF/复制/自动换行操作、块内列表与 F:/tmp/qa-note.md 路径链接正常（首轮会话在 PID 34428，后续新会话复测在 PID 32852，同一 build 2.11.1-1797398668）。步骤2：用 PrintWindow 以 300ms 间隔抓 60 帧，流式中间帧（qa052-streaming-midframe.png / f-009）显示 :::note 流式测试二 未闭合时按普通原文+逐步增长列表渲染、无残缺块容器；完成后（qa-uia-stream-final.txt、qa052-stream-final.png）转为带标题的正式块。步骤3交互：details 块默认折叠，用真实鼠标点击标题后 UIA 出现 HELLO-DETAILS（展开成功）。步骤5：新会话中让模型输出未闭合的 :::note 未闭合 / 这一块没有收尾，UIA 与截图确认按普通 Text 原文显示、不丢字、无块容器（qa-uia-unclosed.txt、qa052-unclosed-and-details-expanded.png）。证据：~/.omp/agent/manual-qa/ompdesktop/QA-052/2.11.1-test/（qa052-blocks-final.png、qa052-streaming-midframe.png、qa052-unclosed-and-details-expanded.png、qa-uia-*.txt、prompt 文件）。（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797398668，PID 34428/32852））

### QA-048 · 新建会话启动体验

- 待测试点：验证点击发送首条消息后立即进入会话页并显示启动态（正在启动会话/加载历史），omp 就绪后路由迁移为真实会话 id，且启动中刷新页面不会误 resume 临时 taskId。
- 记录时间：2026-12-15T04:28:35.017Z
- 版本号：2.10.0
- 状态：passed
- 核心回归：否
- 来源：01a277c5-ced7-71e6-80fe-c4c58d59f82c｜新建会话从欢迎页切会话页耗时 10 多秒

**前置条件**
- 已配置可用 omp 与模型
- 工作区含可正常启动的项目目录

**操作步骤**
1. 在欢迎页输入首条消息并点击发送
2. 观察是否立即进入会话页并显示启动加载态（不长期停在欢迎页）
3. 等待会话就绪后核对地址栏会话 id 已由临时 id 变为真实会话 id，消息正常下发
4. 启动瞬间刷新页面，核对回到欢迎页而不是报临时 id 恢复失败
5. 查看 app.log 是否有「新会话启动耗时」分段日志（总耗时 ≥3s 时）

**预期结果**：发送后迅速切到会话页并显示启动态；就绪后临时 id 迁移为真实 id 且首条消息正常发送；刷新残留临时 id 时回落欢迎页，不触发 --resume 报错。

**验证历史**
- 2026-12-15T09:19:04.026Z / 2.10.0-test / blocked：真实桌面实测通过关键路径：Ctrl+N 进入新会话页，URL 由 `#/workbench?task=new&t=<ts>` 迁移为 `task=new-1797325713371-2`（临时 taskId），首条消息回车后约 8 秒迁移为真实会话 id `task=01a278f6-0c39-7163-9c82-075c0c9cfe85`；app.log 记录「会话启动 tab=wb-1797325713372-t975z0 cwd=F:\personalProject\OmniDo model=zhipu-coding-plan/glm-5.4 resume=-」与「omp 进程已启动 pid=3836」，首条消息真实下发。启动耗时日志存在：「新会话启动耗时 {totalMs:7405, createMs:2654, readyMs:4590, promptMs:122}」。未测：启动瞬间刷新页面时临时 id 回落欢迎页（需刷新/重启，按约定不动进程）。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-048/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:56.949Z / 2.11.1-test / blocked：部分只读观测：本次运行有 3 条「新会话启动耗时」日志（如 11:10:38 totalMs=7435 createMs=2368 readyMs=4708 promptMs=335；11:15:09 totalMs=9239 createMs=95 readyMs=9046 promptMs=68）；会话启动 tab=wb-… cwd=F:/personalProject/ompDesktop model=magpie/auto/deepseek-v4.1-flash resume=-，omp 进程在 2.7 秒内启动。未实测发送后立即进入会话页的启动加载态与启动瞬间刷新回落欢迎页（未做界面操作）。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-048/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T06:39:18.918Z / 2.11.1-test / passed：通过（新测试包 2.11.1-test，build 2.11.1-1797398668，真实桌面端 PID 27736）：① 欢迎页（task=new&t=…）输入首条消息「QA-048-TEST 请只回复 QA048-OK，不要调用任何工具。」并点击发送；② 发送后立即进入会话页，路由为临时 id task=new-1797403067132-1&cwd=F:%5CpersonalProject%5CompDesktop，并显示「加载历史 0/0」「正在加载历史 0 / 0…」启动加载态；③ 约 5 秒后路由迁移为真实会话 id task=01a27d92-6854-7525-9ad7-1ba6721f6518，消息正常显示并进入思考态，最终回复「QA048-OK」；app.log 有「新会话启动耗时 {"taskId":"new-1797403067132-1",…}」分段日志，会话启动记录 resume=-；④ 再次新建会话发送首条消息后立即 F5 刷新：页面回落为 task=new（无临时 id 残留、未触发 --resume 报错），app.log 对应启动记录 resume=- 且前端重新挂载。证据：QA-048/2.11.1-test/qa-uia-welcome.txt、qa-uia-temp-taskid-loading.txt、qa-uia-real-uuid-thinking.txt、qa-uia-reply-ok.txt、qa-uia-refresh-during-startup.txt、qa048-applog.txt。（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797398668，PID 27736））

### QA-049 · 新建会话首条消息下发

- 待测试点：验证新建会话时首条消息不再被模型/命令/统计刷新挡住：首条消息的 agent_start 出现在 get_available_models 响应之前，且模型列表、命令清单随后正常到达。
- 记录时间：2026-12-15T06:05:00.000Z
- 版本号：2.10.0
- 状态：passed
- 核心回归：否
- 来源：新建会话首条消息被 get_available_models 挡住 1.3~10 秒（omp RPC 队列串行）

**前置条件**
- 已配置可用 omp 与模型
- 工作区含可正常启动的项目目录

**操作步骤**
1. 在欢迎页输入首条消息并点击发送
2. 观察首条消息是否很快开始处理（出现思考中/工具调用），而不是长时间无响应
3. 稍后打开模型选择器与命令补全，核对列表已正常加载
4. 查看 app.log：get_available_models 的「慢 RPC 响应」若出现，应晚于该会话的首个 agent_start
5. 打开一个历史会话（不发消息），约 1 秒后核对模型列表仍能加载

**预期结果**：首条消息先被引擎处理，模型/命令/统计刷新紧随其后；历史会话的模型列表照常加载。

**验证历史**
- 2026-12-15T09:19:04.335Z / 2.10.0-test / blocked：首条消息下发链路实测：欢迎页输入「只回复两个字：收到」并回车，约 2.2 秒内触发会话启动（17:08:33.391 提交 → 17:08:35.566 会话启动），omp 进程随即启动（pid=3836），未出现长时间无响应；随后模型列表与命令清单未阻塞首条消息。本进程 app.log「慢 RPC 响应」0 命中，无法直接核对 get_available_models 与首个 agent_start 的先后顺序；历史会话（不发消息）约 1 秒后模型列表加载未单独验证。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-049/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:57.185Z / 2.11.1-test / blocked：部分只读观测：11:13:03 出现慢 RPC 响应 get_available_models 8448ms、get_available_commands 8487ms、get_session_stats 8506ms（tab wb-1797390761532-8vxrqq，为恢复会话场景，非本轮新建会话）；无法核对首条消息 agent_start 早于 get_available_models 响应的顺序，历史会话约 1 秒后模型列表加载未单独验证。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-049/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T06:46:00.907Z / 2.11.1-test / passed：通过（新测试包 2.11.1-test，build 2.11.1-1797398668，真实桌面端 PID 27736）：① 新建会话（tab wb-1797403214067-0uhe9p，cwd F:/personalProject/ompDesktop，日志「会话启动 … resume=-」14:40:20.030）发送首条消息「QA-038-TEST 请只回复 QA038-OK，不要调用任何工具。」，会话 jsonl 记录 user 2026-12-16T06:40:47.616Z（本地 14:40:47.616）、assistant「QA038-OK」06:40:50.290Z（本地 14:40:50.290）；② app.log 中同一 tab 的 get_available_models「慢 RPC 响应」于 14:40:54.888 返回（elapsedMs=9773，请求约 14:40:45.115 发出），get_available_commands 14:40:55.130、get_session_stats 14:40:55.142/55.281、get_state 14:40:55.224/55.274 返回——均晚于首条消息的 assistant 回复 14:40:50.290，首条消息先被引擎处理；③ 随后模型选择器打开正常：显示「常用模型」（magpie DeepSeek V4.1 Flash、智谱 GLM Coding Plan GLM-5.4）及 8 个 provider 子菜单（国创token平台、magpie54、MiniMax4、minimax-code-wu1、StepFun1、wu-gateway6、智谱 GLM Coding Plan2、zhipu-wu3）与「管理模型」；④ 输入「/」后命令/技能补全列表正常出现（/skill:* 等，提示「↑↓ 选择 · Tab/Enter 接受 · Esc 关闭」）；⑤ 打开历史会话（cwd F:%5Ctmp，不发消息）后模型选择器同样正常加载常用模型与 provider 列表。证据：QA-049/2.11.1-test/qa049-timeline.txt、qa-uia-model-selector.txt、qa-uia-command-completion.txt、qa-uia-history-model-selector.txt。（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797398668，PID 27736））

### QA-067 · 窗口可见性与弹层显示

- 待测试点：真实桌面端主窗口在悬浮球或桌宠隐藏后，点击会话输入卡上方的文件变更胶囊能正常弹出最近修改 tips（可见、非透明）；模型选择等 MyPopover 弹层同样正常；关闭到托盘再恢复后动画恢复。
- 记录时间：2026-12-17T12:08:03.996Z
- 版本号：2.15.0
- 状态：passed
- 核心回归：否
- 来源：文件变更胶囊点击无响应排查｜2026-12-17

**前置条件**
- 开启悬浮球或桌宠，主窗口可见且当前会话已有文件变更记录

**操作步骤**
1. 让悬浮球或桌宠显示后自动隐藏，触发其 visibility 事件
2. 点击会话输入卡上方居中的「N 个文件变更」胶囊
3. 观察最近修改 tips 是否可见并列出文件
4. 点击模型选择等其它 MyPopover 弹层确认同样可见
5. 关闭主窗口到托盘再从托盘恢复，检查侧栏运行脉冲等动画恢复正常

**预期结果**：胶囊 tips 与其它弹层均正常可见；可见性事件不再串扰主窗口，窗口可见时动画不处于暂停态，主窗口隐藏期间无限动画暂停、恢复后继续

**验证历史**
- 2026-12-19T04:30:18.265Z / 2.15.3 / passed：通过：真实 WebView2 中点击「查看本会话文件变更：13 个文件变更」胶囊弹出「本会话变更」tips（最近一次文件修改+查看全部变更+文件列表 qa067.ps1/actshot.ps1/click2.ps1/qa063.ps1/open-filetree.ps1 等，可见非透明）；模型选择 MyPopover 弹层可见；关闭主窗口到托盘 visible True→False，单实例唤起恢复 visible=True，恢复后 450ms 两次抓图像素差证明动画继续。证据：~/.omp/agent/manual-qa/ompdesktop/QA-067/2.15.3/notes.md（omp 19.8.2）（Windows 11 10.0.26300 x64；OMP Desktop 2.15.3（build 2.15.3-1797572204，PID 16844））

### QA-028 · 内置桌面操作技能安装

- 待测试点：安装包首次启动确实释放内置 pc 技能及附带脚本，并能通过真实 omp 会话调用。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：passed
- 核心回归：是
- 来源：01a2599f-f15c-71fc-92c3-7a1e010f1771｜TuriX-CUA 技能安装可行性｜2026-12-09 15:32

**前置条件**
- 准备包含 builtin_skills 集成的测试安装包
- 用户技能目录尚无该技能或已备份
- 使用 Windows 桌面环境

**操作步骤**
1. 安装并启动测试包
2. 检查 SKILL.md、scripts/pc.ps1 等资源是否生成
3. 在真实会话执行 pc apps 或 pc tree
4. 执行无副作用的 focus 或 open 并检查重复启动不覆盖已有文件

**预期结果**：安装器启动后释放完整技能资源，真实 omp 能发现并执行 pc 工具，已有文件按预期跳过且不损坏。

**验证历史**
- 2026-12-14T14:59:01.748Z / 2.9.0-test / passed：技能目录存在 SKILL.md（4314B）、scripts/pc.ps1（13260B）、scripts/pc（395B），mtime 为 2026-12-09 15:29-15:30，早于本次启动 2026-12-14 22:00，重复启动未覆盖；真实会话经技能包装执行 pc apps 成功列出窗口、pc tree 成功读取控件树；pc.ps1 focus 成功聚焦 OMP Desktop。按 SKILL.md 方式 pc focus 自身窗口会失败，归入 QA-029。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-028/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-16T03:34:58.654Z / 2.11.1-test / passed：核心回归复测通过：内置技能目录存在且未因重复启动覆盖或损坏——~/.omp/agent/skills/omp_dt_agent_s_desktop/SKILL.md 4314B（mtime 2026-12-09 15:30）、scripts/pc.ps1 13260B（15:29）、scripts/pc 395B（15:29），早于本次 2.11.1-test 启动（2026-12-16 11:06）；真实会话经技能包装执行 pc apps 成功列出窗口（含 OMP Desktop (ompdesktop-test)）、pc tree 读取主窗口控件树、pc focus "OMP Desktop" 成功聚焦、pc screenshot 成功截图、pc key shift 正常发送；未见文件被覆盖。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-028/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-20T03:32:56.245Z / 2.15.3-test / passed：核心回归复测通过：内置技能 SKILL.md、scripts/pc.ps1、scripts/pc 均存在；真实会话调用 pc apps 成功列出窗口，pc tree 成功读取主窗口 401 行控件树。证据目录 QA-028/2.15.3-test/ 含 skill-files.txt、pc-apps.txt、pc-tree.txt。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））

### QA-037 · 跨项目会话协作

- 待测试点：真实 Tauri 桌面进程中两个真实模型会话的跨项目源码修改往返。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：passed
- 核心回归：是
- 来源：01a26a74-b373-77e7-b48b-6d3e81c31190｜子代理、长内容、Ask及跨项目会话优化｜2026-12-12T15:30:44.459Z

**前置条件**
- 安装包含跨项目协作修复的桌面版本
- 准备两个本地项目 A/B 及两个真实模型会话
- B 安排会派发子代理或后台命令的任务

**操作步骤**
1. 从 A 发起对 B 的跨项目协作并让 B 修改源码
2. 等待完整回合并检查子代理或后台任务仍运行时是否提前收到终态
3. 核对 B 的文件修改、工具结果与多轮响应
4. 结束并清理两个真实 omp 进程

**预期结果**：两个真实进程完成拉起、扩展挂载、鉴权、多轮调用和源码修改往返；非终态 agent_end 不提前收口，最终结果与目标会话状态一致。

**验证历史**
- 2026-12-14T14:59:01.928Z / 2.9.0-test / passed：22:52:57 经 cross_session_send 向 F:\tmp 会话（tab=cross-1，omp pid 8100）发送协作任务：目标会话写入 F:/tmp/qa037-collab.txt=A，派子代理运行 sleep 30 后追加 B（文件 mtime 22:54:02.88），我方 22:54:17 才收到终态（晚于子代理写入 14 秒，未提前收口），返回 FILE: A|B、AGENT: done、changedFiles 列出该文件；随后 cross_session_close 清理，pid 8100 已退出。说明：修改的是文本文件而非代码文件。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-037/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-16T03:34:58.864Z / 2.11.1-test / passed：核心回归复测通过：11:28:16 经 cross_session_start 从当前会话（magpie/auto/deepseek-v4.1-flash，思考 max）启动 F:/tmp 跨项目会话 cross-1（日志 tab=cross-1 cwd=F:/tmp model=magpie/auto/deepseek-v4.1-flash resume=-，omp pid 33084），任务写入 F:/tmp/qa037-collab.txt=A 并派发子代理 sleep 20 后追加 B，子代理约 29.3 秒完成（文件 mtime 11:28:53、内容 AB、2 字节，终态晚于子代理写入），最终回复 FILE: AB / AGENT: done，changedFiles 列出 F:/tmp/qa037-collab.txt；随后 cross_session_close 关闭 cross-1，会话记录保留。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-037/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-20T03:32:56.880Z / 2.15.3-test / passed：核心回归复测通过：cross_session_start 在 F:/tmp 启动真实会话并继承 StepFun/step-5；子智能体等待后完成，qa037-collab.txt 最终内容 AB，返回 FILE: AB、AGENT: done、changedFiles 正确，随后 cross_session_close 关闭 cross-1。证据 QA-037/2.15.3-test/cross-session-result.json、qa037-collab.txt、file-stat.txt。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））

### QA-062 · 输入框 @ 与 @ 空格立即列出文件目录

- 待测试点：在真实会话输入栏与新建会话页输入 @ 或 @ 后跟空格，立即展示项目根层文件与目录列表（不用等首字母），继续输入首字母后转为全项目模糊搜索，接受后回填 @路径 。
- 记录时间：2026-12-17T07:07:12.000Z
- 版本号：2.14.0
- 状态：passed
- 核心回归：否
- 来源：未记录

**前置条件**
- 真实桌面端选中一个本地项目（根目录下同时有文件与文件夹）
- omp 会话已就绪，输入框处于聚焦状态

**操作步骤**
1. 在会话输入栏输入 @，观察是否立即弹出文件/目录菜单
2. 删除后改为输入 @ 加空格，观察是否同样立即列出根层文件与目录
3. 继续输入首字母，确认列表转为全项目模糊匹配并可 ↑↓/Enter 接受
4. 按 Esc 关闭菜单，确认 Enter 恢复发送消息
5. 在新建会话页重复输入 @ 与 @ 空格，确认行为一致

**预期结果**：输入 @ 或 @ 空格后立即列出根层目录与文件；继续输入走模糊搜索；接受后插入 @路径 并关闭菜单；Esc 可关闭且不拦截发送。

**验证历史**
- 2026-12-19T04:30:33.573Z / 2.15.3 / blocked：部分实测：会话输入栏输入 @ 立即列出根层目录、@ 空格同样列出、继续输入 s 转全项目模糊搜索、Esc 关闭菜单且保留草稿；未完成 Enter/Tab 接受回填 @路径、Enter 恢复发送与新建会话页重复验证。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-062/2.15.3/notes.md（omp 19.8.2）（Windows 11 10.0.26300 x64；OMP Desktop 2.15.3（build 2.15.3-1797572204，PID 16844））
- 2026-12-20T03:45:25.673Z / 2.15.3-test / blocked：部分实测：真实新建会话页输入 @ 与 @ 空格均立即列出根层目录和文件（.github/、docs/、scripts/、src/、package.json 等）；继续输入 s 后列表包含 scripts/，截图与控件树已保存。方向键接受、Esc 关闭及 Enter 恢复发送未形成稳定、可重复的完整闭环，且忙碌会话输入会进入待提交态；未冒认通过。 证据：QA-062/2.15.3-test/notes.md（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T04:55:51.339Z / 2.15.3-test / passed：通过：欢迎页与真实会话输入栏输入 @ 均立即列出根层目录和文件；@ 空格同样列出；@s 转全项目模糊搜索；方向键接受回填 @scripts 并带尾随空格；Esc 关闭菜单后发送按钮恢复；真实消息发送成功进入同一会话。证据见本目录截图、控件文本与发送后截图。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））

### QA-063 · 副窗口文件树全项目搜索

- 待测试点：在副窗口「项目文件」筛选框输入关键字可搜到未展开目录里的文件与目录，点击文件打开预览，点击目录回树展开定位，清空恢复原树且展开态保留。
- 记录时间：2026-12-17T07:07:12.000Z
- 版本号：2.14.0
- 状态：passed
- 核心回归：否
- 来源：未记录

**前置条件**
- 真实桌面端打开含多层目录的项目副窗口「项目文件」标签
- 项目中存在未展开目录里的文件

**操作步骤**
1. 在筛选框输入未展开目录里的文件名片段，确认结果列表包含该文件完整相对路径
2. 点击结果中的文件，确认副窗口打开该文件预览
3. 返回文件树并搜索一个目录名，点击目录结果，确认清空筛选并在树中展开定位到该目录
4. 清空搜索前先展开一个目录，录入再清空搜索并确认原展开态保留、未重复请求
5. 输入不存在的关键字，确认显示「没有匹配的文件或目录」

**预期结果**：搜索结果来自全项目而非已加载树；文件打开预览、目录回树定位；清空恢复原树展开态；空结果有明确文案。

**验证历史**
- 2026-12-19T04:30:33.773Z / 2.15.3 / blocked：部分实测：筛选 manual-qa 搜到未展开目录文件（完整相对路径）、双击结果打开 docs/15-manual-qa.md 预览、搜索 docs 双击目录结果清空筛选并展开定位、不存在关键字显示「没有匹配的文件或目录」；步骤 4 先展开目录再搜索清空的展开态保留/未重复请求未完整执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-063/2.15.3/notes.md（omp 19.8.2）（Windows 11 10.0.26300 x64；OMP Desktop 2.15.3（build 2.15.3-1797572204，PID 16844））
- 2026-12-20T03:45:25.836Z / 2.15.3-test / blocked：尝试打开 ompDesktop 文件树副窗口，但目标项目组头位于侧栏屏外，欢迎页未提供文件树 tab；随后主窗口被并发会话切换到 my-gpui-kit。未执行全项目搜索、文件预览、目录定位、展开态保留与空结果验证。 证据：QA-063/2.15.3-test/notes.md（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T04:55:51.480Z / 2.15.3-test / passed：通过：真实文件树全项目搜索命中未展开目录下 docs/15-manual-qa.md 并显示完整相对路径；单击结果打开文件预览；目录结果 docs/ 回树定位；清空筛选后 docs 展开态保留；不存在关键字显示“没有匹配的文件或目录”。证据见本目录截图与控件文本。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））

### QA-065 · 副窗口毛玻璃外观

- 待测试点：真实桌面端核对副窗口外壳、文件树、Git、文件详情为毛玻璃半透明效果而非黑底；切换透明窗口材质下可读且不出方形模糊块。
- 记录时间：2026-12-17T07:07:12.000Z
- 版本号：2.14.0
- 状态：passed
- 核心回归：否
- 来源：未记录

**前置条件**
- 真实桌面端（Windows WebView2）选中本地项目，窗口材质为不透明
- 可切换设置中窗口材质到全透明/亚克力并恢复

**操作步骤**
1. 打开副窗口「项目文件」，核对文件树区域为半透明毛玻璃底、可读
2. 切到 Git 面板查看变更/分支/历史列表与 diff 背景不为整块黑底
3. 双击文件打开详情，核对阅读视图与代码区（深色半透明）文字可读
4. 切到设置把窗口材质改为全透明或亚克力，回到副窗口确认无方形模糊块且内容可读
5. 恢复不透明材质，确认毛玻璃模糊恢复

**预期结果**：不透明材质下副窗口外壳与内容区呈毛玻璃半透明；文件树、Git、文件详情不再黑色实底；透明窗口材质下自动退化为半透明底且无渲染异常。

**验证历史**
- 2026-12-19T04:30:34.210Z / 2.15.3 / blocked：部分实测：opaque 下副窗口文件树与 docs/15-manual-qa.md 预览为半透明毛玻璃可读；acrylic 下副窗口可读无方形模糊块；已恢复 opaque。Git 面板、clear 材质未测。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-065/2.15.3/notes.md（omp 19.8.2）（Windows 11 10.0.26300 x64；OMP Desktop 2.15.3（build 2.15.3-1797572204，PID 16844））
- 2026-12-20T03:45:26.102Z / 2.15.3-test / blocked：仅确认初始外观配置 windowMaterial=opaque、windowFrost=0.45；未成功打开并保持副窗口，未完成文件树、Git、文件详情、acrylic/clear 材质与恢复 opaque 的目视核对。 证据：QA-065/2.15.3-test/notes.md（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T04:55:51.624Z / 2.15.3-test / passed：通过：opaque 下文件树、Git 变更/分支/历史面板与图片预览为半透明毛玻璃且文字可读；acrylic 与 clear 下内容可读、无方形模糊块；最终已恢复 opaque。证据见本目录材质与面板截图。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））

### QA-064 · 文件树与文件预览拖入输入框

- 待测试点：真实桌面 WebView2 中把文件树文件/文件夹拖进会话与新建会话输入框，以及把文件预览划选代码拖进新建会话输入框，均按光标处插入正确引用文本。
- 记录时间：2026-12-17T07:07:12.000Z
- 版本号：2.14.0
- 状态：passed
- 核心回归：否
- 来源：未记录

**前置条件**
- 真实桌面端已打开本地项目与副窗口「项目文件」
- 文件树存在文件夹与文件；可双击文件打开预览并划选多行代码

**操作步骤**
1. 在新建会话页从文件树按住文件拖到输入框，确认插入 @相对路径（路径后带一个空格）
2. 在新建会话页从文件树按住文件夹拖到输入框，确认插入 @目录名（目录名后带一个空格）
3. 在会话输入栏重复拖入文件与文件夹，确认插入到当前光标处
4. 在文件树双击文件打开预览，划选多行代码后按住拖到新建会话输入框，确认插入 @路径#L起-L止 与代码围栏引用块
5. 在会话输入栏重复拖入划选代码，确认与会话原有行为一致

**预期结果**：文件与目录拖入会话/新建会话输入框均插入 @路径；预览划选拖入新建会话插入带行号与围栏的代码引用；插入位置按当前光标且不丢失草稿。

**验证历史**
- 2026-12-19T04:30:33.990Z / 2.15.3 / blocked：未执行：主窗口被用户频繁切换会话（副窗口随 tab 关闭），未做真实 WebView2 文件树文件/文件夹拖拽与预览划选代码拖拽。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-064/2.15.3/notes.md（omp 19.8.2）（Windows 11 10.0.26300 x64；OMP Desktop 2.15.3（build 2.15.3-1797572204，PID 16844））
- 2026-12-20T03:45:25.972Z / 2.15.3-test / blocked：前置未满足：本轮未成功打开并保持 ompDesktop 文件树副窗口，主窗口被并发会话切换。未执行文件/目录拖入与预览划选代码拖入。 证据：QA-064/2.15.3-test/notes.md（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T04:55:52.614Z / 2.15.3-test / blocked：仅尝试拖拽文件树“搜索结果行”，未覆盖清单要求的文件树节点、文件夹节点和预览划选代码拖拽；结果行未回填不作为规定入口的失败结论。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test（build 2.15.3-test-1797732656，PID 14392））
- 2026-12-20T06:08:47.428Z / 2.15.3-test / passed：真实 WebView2 完成会话态与新建会话态文件/目录拖拽、光标处插入、预览多行代码划选拖入；引用路径、行号与 json 围栏正确，原草稿保留。证据：QA-064/2.15.3-test/notes.md 与 01-07 截图。（omp 19.8.4）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.15.3-test build 2.15.3-test-1797732656 PID 14392）

<!-- MANUAL_QA:ARCHIVED:END -->
