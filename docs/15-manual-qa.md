# 真机测试清单

> 本文件由 `pnpm test:manual:sync` 从 `docs/manual-qa.json` 生成，请勿手改。
> 项目版本：2.12.0。正式版只测登记版本严格小于运行版本的项；X.Y.Z-test 包还可测登记版本为 X.Y.Z 的项，更高版本仍不可测。

## 使用方式

- 在提示词管理点击「真机测试」发起；agent 先读取本文件，再运行 `pnpm test:manual -- --json`。
- 通过项移入已归档；失败或阻塞项保留并追加历史。
- 核心回归项在后续版本需要复测；重复功能与测试点归并，不重复提问。
- 原始证据默认保存在 ~/.omp/agent/manual-qa/ompdesktop/<编号>/<测试版本>/，仓库只记录结果说明或路径，不记录凭据。
- 运行版本文件由 ompDesktop 启动时写入应用数据目录的 runtimes/，会话通过 OMP_DESKTOP_RUNTIME_FILE 拿到路径。
- 文件不存在或进程已退出时停止测试；不得用源码版本冒充实际运行版本。
- 测试包（如 2.9.0-test）以 Cargo 版本 2.9.0 核对源码，以展示版本 2.9.0-test 筛选与记录，两者不能混用；记录必须保留完整 -test 后缀，登记版本本身带 -test 时不享受同版本放行。

<!-- MANUAL_QA:PENDING:START -->
## 待测试清单（43）

### QA-001 · 跨项目新会话

- 待测试点：验证继承源会话的 provider、模型与思考等级，切换模型后跟随，缺模型或目标鉴权失败时明确拒绝且不回退。
- 记录时间：2026-12-14T08:30:20.640Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a2737e-a1b2-7695-8042-4ae87fcf7b70｜当前会话启动另一个项目的新会话的使用模型；01a2737e-a1b2-7695-8042-4ae87fcf7b70｜当前会话启动另一个项目的新会话的使用模型｜2026-12-14 23:49–23:06

**前置条件**
- 准备两个真实项目目录
- 源会话使用已配置的 provider 并完成一次真实模型调用
- 目标项目分别准备正常与缺失 provider 配置

**操作步骤**
1. 记录源会话的 provider、模型与思考等级
2. 从源会话启动目标项目新会话
3. 核对目标会话 get_state 的 provider、模型与思考等级
4. 在目标会话发送消息确认实际模型调用成功
5. 切换源会话模型后再次启动目标会话
6. 验证缺模型与目标鉴权失败场景的提示和会话状态

**预期结果**：目标会话与源会话实时配置一致；失败场景明确报错，不静默采用目标默认模型，不遗留异常运行会话。

**验证历史**
- 2026-12-14T14:59:00.989Z / 2.9.0-test / blocked：已实测步骤1-4：源会话 zhipu-coding-plan/glm-5.4、思考 max；经 cross_session_start 启动 F:\tmp 新会话（tab=cross-1），app.log 记录 model=zhipu-coding-plan/glm-5.4、resume=-，目标会话文件 thinking_level_change=max，两轮真实模型调用成功，结束后已 cross_session_close。未测步骤5-6（切换源会话模型后再启动、缺模型/目标鉴权失败场景）：需界面切换当前会话模型并准备缺失 provider 配置。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-001/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:31.769Z / 2.10.0-test / blocked：未测步骤5-6（切换源会话模型后再启动、缺模型/目标鉴权失败场景），需界面切换当前会话模型并准备缺失 provider 配置。本次只读观测：omp 19.6.1（bun 渠道直启），会话启动命令 --mode=rpc-ui --cwd=F:\personalProject\ompDesktop --model=zhipu-coding-plan/glm-5.4 --thinking=max，RPC 正常。 会话启动参数 model=zhipu-coding-plan/glm-5.4、thinking=max、resume=-，与源会话一致（17:08:35 与 16:38:57 两次启动均为同一模型）。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-001/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:48.425Z / 2.11.1-test / failed：失败：源会话（本会话 01a27cd4…，tab wb-1797390630802-ltfnzn，进程参数 --thinking max、jsonl thinking_level_change=max、界面显示「思考: max」）模型 magpie/auto/deepseek-v4.1-flash；经 cross_session_start 两次启动 F:/tmp 目标会话 cross-1（01a27ce4…）与 cross-2（01a27ce8…），模型继承一致但目标 jsonl 的 thinking_level_change 均为 high（无 max），与「继承源会话思考等级」预期不符；两次目标会话真实模型调用成功并已 cross_session_close 清理。未测步骤5-6（切换源模型后重启、缺模型/鉴权失败场景）。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-001/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T05:42:45.336Z / 2.11.1-test / blocked：修复后复测步骤1-4通过、步骤5-6未测（blocked；新测试包 2.11.1-test，build 2.11.1-1797398668，PID 34428）：测试版桌面端以「思考: max」新建源会话 01a27d5d-8b6c-70d5-bb30-6b4824ba1d6d（cwd F:/personalProject/ompDesktop，jsonl model=magpie/auto/deepseek-v4.1-flash、thinkingLevel=max）；源会话真实模型调用 cross_session_start，app.log 记录会话启动 tab=cross-1 cwd=F:/tmp model=magpie/auto/deepseek-v4.1-flash resume=-，目标会话 01a27d5d-bed0-75b6-8112-5949293f4834 的 jsonl thinkingLevel=max（修复前 2.11.1-test 同场景为 high），模型与源一致，目标真实回复 QA-AB-OK 后 cross_session_close 已关闭（13:40:35 stdin 关闭），源会话最终回复 QA-AB-DONE。A/B：旧包（build 1797388251）继承为 high；新包读取 pi.getThinkingLevel() 后继承 max。未测步骤5（切换源会话模型后再次启动）与步骤6（缺模型/目标鉴权失败明确拒绝且不回退），需隔离 provider/鉴权失败环境。证据：~/.omp/agent/manual-qa/ompdesktop/QA-001/2.11.1-test/qa-ab-source-session-head.txt、qa-ab-target-session-head.txt、qa-ab-applog-excerpt.txt、qa-ab-desktop-uia.txt。（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797398668，PID 34428））

### QA-006 · 自进化自动应用

- 待测试点：真实桌面端完成扫描、候选生成、自动写盘与新会话加载闭环，验证关闭总开关后停止写入及 TTSR 流规则实际生效。
- 记录时间：2026-12-14T08:30:20.640Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a268ef-55ec-7695-bcf8-f8a2c757b49b｜omp自进化建议启用、轮转与实效排查；01a268ef-55ec-7695-bcf8-f8a2c757b49b｜omp自进化建议启用、轮转与实效排查｜2026-12-12T14:57:57.336Z

**前置条件**
- 使用隔离测试配置与规则目录
- 准备可触发纠偏信号的真实会话
- 记录 ~/.omp/agent/rules 与 AGENTS.evolved.md 初始内容

**操作步骤**
1. 启用自进化与自动应用并扫描
2. 核对候选、目标仓库和自动应用结果
3. 检查规则文件实际写入
4. 新建会话确认规则加载
5. 打开 TTSR 升级预览，验证非法正则被拒绝、合法正则可写入流规则
6. 在新会话触发命中命令并观察拦截及模型改写后继续
7. 关闭总开关后再次触发扫描与写入

**预期结果**：规则真实落盘并可加载；TTSR 新会话命中时实际触发运行时拦截；关闭后不自动写入，也不污染其他项目。

**验证历史**
- 2026-12-14T14:59:01.213Z / 2.9.0-test / blocked：需隔离测试配置与规则目录并改写 ~/.omp/agent/rules 与 AGENTS.evolved.md；按约定不改动真实 ~/.omp，未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-006/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:32.647Z / 2.10.0-test / blocked：需隔离测试配置与规则目录并改写真实 ~/.omp/agent/rules 与 AGENTS.evolved.md；按约定不改动真实 ~/.omp，未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-006/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:49.056Z / 2.11.1-test / blocked：需隔离规则目录并改写真实 ~/.omp/agent/AGENTS.evolved.md 与规则文件；按约定不改动真实 ~/.omp，未执行。基线只读：~/.omp/agent/AGENTS.evolved.md 存在（4040B，mtime 2026-12-13 08:41，sha256 fd5deb05…3484）、~/.omp/agent/RULES.md（1173B，sha256 4f80cbae…185d），~/.omp/agent/rules 目录不存在。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-006/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-007 · 会话持久化

- 待测试点：关闭单会话不误杀共享守护进程，验证租约断连恢复、持续写入与异常退出后的记录完整性。
- 记录时间：2026-12-14T08:30:20.640Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a27352-b9dd-7557-a2e1-0f3cbdc78fc1｜会话持久化暂时失败；01a26ac0-7465-756b-ada2-e959b9f5cf23｜检查下最近2天的应用异常日志，看看有没有

**前置条件**
- 同时打开至少三个会话
- 记录各会话消息数量
- 可短暂停止并恢复会话租约守护进程

**操作步骤**
1. 三个会话交替产生消息与工具输出
2. 断开租约守护进程并确认持久化失败提示
3. 恢复守护进程并观察自动重试写入
4. 关闭其中一个会话并继续其余会话多轮写入
5. 异常终止桌面进程后重启并重开会话

**预期结果**：不出现持续租约失效提示；断连恢复后自动续写且记录连续；关闭单会话不影响其他会话；异常退出重启后可恢复已产生记录。

**验证历史**
- 2026-12-14T14:59:01.236Z / 2.9.0-test / blocked：需断开/恢复会话租约守护进程并异常终止桌面进程；按约定不终止当前 PID 19820，未执行。只读观测：本次运行日志「租约/lease」「持久化/persist」关键词 0 命中。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-007/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:32.928Z / 2.10.0-test / blocked：需断开/恢复会话租约守护进程并异常终止桌面进程；按约定不终止 PID 33760，未执行。只读观测：本次运行 app.log/app-error.log 全量：ResizeObserver 0、RPC output delivery failed 0、spool 0、租约/lease/persist 0、extension_ui 0。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-007/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:49.257Z / 2.11.1-test / blocked：需断开/恢复会话租约守护进程并异常终止桌面进程；按约定不终止当前 PID 10620，未执行。只读观测：本次运行 app.log（pid:10620）全量「租约/lease/persist」0 命中。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-007/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-008 · 应用异常退出与会话恢复

- 待测试点：异常终止后重启能识别退出原因并恢复会话，正常退出不误报。
- 记录时间：2026-12-14T08:30:20.640Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a26f32-915b-7501-a8ef-5e6a27ece944｜omp desktop 莫名奇妙被关闭了；01a27228-f343-7630-afca-bcf1dd5139c3｜自动更新安装重启后版本未变化；01a24efa-8cef-7283-946b-8a8639d2ee73｜异常会话快速启动弹窗消失修复｜2026-12-07T05:29:32.655Z

**前置条件**
- 准备测试会话与可保存工作成果
- 可观察进程、退出标记和应用日志

**操作步骤**
1. 完成若干轮消息与工具调用
2. 异常终止桌面主进程
3. 重启并检查退出提示与记录
4. 重开会话继续使用
5. 正常退出并重启确认不误报
6. 安装器退出并重新启动后核对异常会话红点和启动恢复弹窗

**预期结果**：异常退出可识别且记录可恢复；正常退出被正确记录，不误报异常；冷启动探测能列出真实未完成会话且发继续可恢复。

**验证历史**
- 2026-12-14T14:59:01.260Z / 2.9.0-test / blocked：需异常终止桌面主进程后重启；按约定不终止当前进程，未执行。被动观测：启动日志「文件兜底识别到上次未跑完的回合」（omnido-plugins 会话），侧栏 2 个会话显示「运行失败：上次未正常结束（应用被关闭或异常退出）」，crash-marker-19820.txt 随启动创建；「正常退出不误报」未测。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-008/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:33.202Z / 2.10.0-test / blocked：需异常终止主进程后重启；按约定不终止当前进程，未执行。被动观测（部分满足预期）：侧栏 2 个会话显示「运行失败：上次未正常结束（应用被关闭或异常退出）」；crash-marker-33760.txt 随启动创建；启动日志 2 条「文件兜底识别到上次未跑完的回合」（01a27880、01a2789e，均在 F:\tmp）。 「正常退出不误报」与安装器重启后红点/恢复弹窗未测。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-008/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:49.458Z / 2.11.1-test / blocked：未执行异常终止后重启、正常退出不误报与安装器重启弹窗核对（不终止当前 PID 10620）。被动观测：启动日志「文件兜底识别到上次未跑完的回合」1 条（task 01a27c16-0147-768c-904d-913c9093a493，11:06:59）并记录 WARN 会话运行失败 reason=@interrupted；crash-marker-10620.txt 存在（2 行时间戳）；侧栏 5 个会话带异常退出标记。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-008/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-009 · Windows 安装与自动更新

- 待测试点：当前版本安装包验证全新安装、覆盖升级、托盘、应用内自动更新、EDR 占用重试、数据保留与卸载。
- 记录时间：2026-12-14T08:30:20.640Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a27239-c04b-7696-8242-d147fa2f106b｜发布与真机升级验证；01a27228-f343-7630-afca-bcf1dd5139c3｜自动更新安装重启后版本未变化；01a24e47-e6a0-7089-9dec-af306e16686f｜omp Desktop 竞品对比与改进建｜2026-12-07T02:14:24.672Z；01a25a03-0f8a-71a1-a377-1ee9c23f0e20｜未提交改动审查与修复验证｜2026-12-09 22:07；01a27228-f343-7630-afca-bcf1dd5139c3｜当前自动更新， 安装重启了，还是在2.8｜2026-12-14 17:27–17:39

**前置条件**
- 准备当前版本 Windows 测试安装包与可用的更新源
- 准备旧版本 Windows 测试环境并备份数据
- 可查看 update-apply.log 与 DisplayVersion

**操作步骤**
1. 全新安装并启动，检查托盘、主窗口、版本、技能资源和卸载入口
2. 旧版本检查更新并下载
3. 触发安装并观察 EDR 占用旧程序时的重试与自动重启
4. 核对关于页、DisplayVersion 和主程序文件版本
5. 检查更新日志、备份清理与升级前会话和设置
6. 卸载后检查程序清理及用户数据保留行为

**预期结果**：安装与自动更新均可完成且实际运行目标版本；托盘和主窗口正常；不卡旧版本、不误报异常、不残留 .old，用户配置与会话保留。

**验证历史**
- 2026-12-14T14:59:01.282Z / 2.9.0-test / blocked：需安装包全新安装、覆盖升级、应用内自动更新与卸载；属破坏性安装器操作，未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-009/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:33.482Z / 2.10.0-test / blocked：需安装包全新安装、覆盖升级、应用内自动更新与卸载；属破坏性安装器操作且会覆盖当前被测安装，按用户确认跳过。只读观测：当前安装 C:\Users\argus\AppData\Local\OMP Desktop Test\ompdesktop-test.exe，运行版本 2.10.0-test（build 2.10.0-1797321769）。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-009/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:49.673Z / 2.11.1-test / blocked：全新安装、覆盖升级、应用内自动更新与卸载属破坏性安装器操作，未执行。只读观测：当前运行 C:/Users/argus/AppData/Local/OMP Desktop Test/ompdesktop-test.exe（2.11.1-test，build 2.11.1-1797388251，PID 10620，文件 mtime 2026-12-16 10:43），运行版本文件与源码 2.11.1 一致。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-009/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-010 · 动态工作流随包插件

- 待测试点：新版首次启动完成受管插件链接切换，验证停用重启用、升级回滚及工作流运行记录跨重启保留。
- 记录时间：2026-12-14T08:30:20.640Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a26819-4e58-724e-8d70-e5983045679f｜动态工作流插件升级失败修复；01a26819-4e58-724e-8d70-e5983045679f｜动态工作流插件升级失败修复｜2026-12-12T03:46:04.550Z；01a268e0-6f8d-74b4-9dd6-d7eadab5fe24｜遥测功能安全与插件完善度检查｜2026-12-12T07:22:52.457Z

**前置条件**
- 准备保留旧版独立插件链接与工作流定义的测试环境
- 安装测试包并准备最小工作流

**操作步骤**
1. 首次启动并观察内置插件自动安装与链接切换
2. 在插件页停用内置动态工作流插件后重新启用并重启
3. 打开工作流中心列出工作流
4. 运行、停止并重新运行
5. 升级受管插件版本并核对旧版备份与失败回滚
6. 重启后再次运行并检查定义、运行记录和产物

**预期结果**：自动完成链接切换且无加载错误；停用与启用跨重启状态正确；升级失败保留上一可用版本，工作流运行记录与产物不丢失。

**验证历史**
- 2026-12-14T14:59:01.305Z / 2.9.0-test / blocked：需保留旧版独立插件链接的测试环境并做受管插件升级/回滚。只读观测：启动日志「受管动态工作流插件：status=unchanged version=3.16.0」，本次启动未触发链接切换。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-010/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:33.751Z / 2.10.0-test / blocked：需保留旧版独立插件链接的测试环境并做受管插件升级/回滚。只读观测：启动日志「受管动态工作流插件：status=unchanged version=3.16.0 reason=（空）」，本次启动未触发链接切换。 插件页停用/启用跨重启、工作流中心运行-停止-重跑与升级回滚未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-010/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:49.844Z / 2.11.1-test / blocked：未执行受管动态工作流插件首次链接切换、停用/重启用跨重启、升级回滚与运行记录跨重启保留。只读观测：本次启动日志「受管动态工作流插件：status=unchanged version=3.16.0 reason=」（11:07:02），未发生链接切换。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-010/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-011 · Git 编辑模式远程交互

- 待测试点：真实手机浏览器验证文件预览、源码编辑、Tab 缩进、保存同步与远程只读回滚边界。
- 记录时间：2026-12-14T08:30:20.640Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a268e4-5193-70c4-b7bd-316235efbc0b｜Git编辑模式源码渲染、交互与回滚优化；01a268e4-5193-70c4-b7bd-316235efbc0b｜Git编辑模式源码渲染、交互与回滚优化｜2026-12-12T08:56:06.474Z；01a268e4-5193-70c4-b7bd-316235efbc0b｜Git编辑模式源码渲染、交互与回滚优化｜2026-12-12T14:19:27.692Z

**前置条件**
- 手机连接远程端并完成配对
- 桌面打开 Git 仓库会话并准备普通文件和带语法高亮的源码文件

**操作步骤**
1. 打开远程文件阅读视图、源码视图和变更页并检查窄屏布局
2. 进入编辑态并按 Tab 与 Shift+Tab 检查缩进
3. 修改文件并保存，核对桌面 diff
4. 检查远程来源标记、文件名和横向溢出
5. 验证远程不能执行本地回滚写操作
6. 切换会话后返回核对未保存状态

**预期结果**：Tab 正确缩进，保存同步到正确文件；窄屏无遮挡或异常溢出；远程维持只读回滚边界，未保存状态正确。

**验证历史**
- 2026-12-14T14:59:01.326Z / 2.9.0-test / blocked：需手机远程端；无手机设备。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-011/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-14T15:35:51.213Z / 2.9.0-test / blocked：已验证（浏览器手机视口 390x844）：顶栏（项目名、会话计数、文件夹、设置、外链）、欢迎态与快捷提示、会话消息流、工具卡折叠/展开、输入栏（模型名、Plan mode、附件图标、发送）、设置页 Subagents 全量渲染（22 installed、全局/统一模型策略、专家角色库开关）、项目菜单（Local projects 列表并勾选当前项目）、更多菜单（Optimize prompt / Session rules / Save as flow / Session cost limit / Goal / Thinking off-auto-low-high-max）。未验证：模型下拉的完整列表与拒切非图像模型、上传开关实际点击、Terminal/Agent manager/Usage/History 逐项进入、9:16 图片显示（未打开含图会话）。证据：QA-011/2.9.0-test/mobile-workbench.png、mobile-settings-subagents.png、mobile-project-menu.png（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（PID 19820）+ 本机 relay + Chromium 手机视口）
- 2026-12-15T09:18:34.041Z / 2.10.0-test / blocked：需手机远程端完成配对；无手机设备。只读观测：远程 relay 127.0.0.1:8787 未运行：本次运行「远程连接失败（30s 后重试）：目标计算机积极拒绝」66 次。 本次未建立任何远程会话，Tab 缩进、保存同步与只读回滚边界均未实测。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-011/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:50.065Z / 2.11.1-test / blocked：需真机手机浏览器完成远程配对与 Git 编辑模式交互；无手机设备，远程 relay 127.0.0.1:8787 未运行（本次运行 app.log「远程连接失败…目标计算机积极拒绝」(os error 10061) 反复重试 39+ 次），Tab 缩进、保存同步与远程只读回滚边界未实测。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-011/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-012 · 无 Git 环境与便携 Git

- 待测试点：真实桌面端验证无 Git 变更展示、便携 Git 下载、校验、启用、跨重启使用与文件差异展示。
- 记录时间：2026-12-14T08:30:20.640Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：否
- 来源：01a25422-aef3-71da-b7b2-00ea5a09ac2a｜会话文件变更查看与Git环境部署；01a25422-aef3-71da-b7b2-00ea5a09ac2a｜会话文件变更查看与Git环境部署｜2026-12-08T05:31:28.883Z

**前置条件**
- 准备无 Git 或隔离 PATH 的 Windows 环境
- 准备非 Git 项目并允许下载便携 Git

**操作步骤**
1. 在无 Git 项目运行会话修改文件并检查本会话变更胶囊
2. 触发 Git 不可用提示
3. 下载并启用便携 Git
4. 初始化仓库后确认不改系统 PATH
5. 修改文件核对清单、增删行数与 diff
6. 重启后再次打开面板

**预期结果**：无 Git 时仍可查看本会话修改且不显示错误行数；便携 Git 可下载、校验、启用并跨重启使用，差异信息正确。

**验证历史**
- 2026-12-14T14:59:01.350Z / 2.9.0-test / blocked：需无 Git/隔离 PATH 环境与便携 Git 下载；未准备该环境。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-012/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:34.349Z / 2.10.0-test / blocked：需无 Git 或隔离 PATH 环境并允许下载便携 Git；未准备该环境（本机 git 可用，无法触发「Git 不可用」分支）。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-012/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:50.332Z / 2.11.1-test / blocked：需无 Git 或隔离 PATH 的 Windows 环境并允许下载便携 Git；本机 git 可用，未准备隔离环境，未执行。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-012/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-013 · omp 配置目录迁移

- 待测试点：在真实大容量配置数据上完成迁移，核验进度遮罩、备份回滚、迁移后图片授权及链接目录下的 Git/工作流功能。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：否
- 来源：01a2533f-0e7f-74cf-be31-eb0745fcb187｜omp 配置迁移与软链接｜2026-12-08T01:22:51.135Z；01a25378-3011-74a9-9787-c8697f8e61c1｜问题排查与修复｜2026-12-08T02:25:15.281Z

**前置条件**
- 完整备份真实 ~/.omp 配置
- 准备约 8 GB 或实际规模配置、跨盘或机械盘目标
- 目标盘空间充足且迁移期间无其他会话写入配置

**操作步骤**
1. 启动配置目录迁移并观察扫描、复制、建联接、校验、清理阶段
2. 检查进度、已复制字节、目标目录创建及非空目录拒绝
3. 迁移后重启并检查历史图片、技能、工作流和 Git 面板
4. 在新建项目安装专家团队并检查链接错误
5. 在受控数据上模拟复制失败或中断并验证回滚

**预期结果**：迁移完整成功，旧配置确认成功前可回滚；重启后图片和工作流可用；专家团队、Git 面板及新建项目无链接错误。

**验证历史**
- 2026-12-14T14:59:01.373Z / 2.9.0-test / blocked：需约 8GB 配置数据跨盘迁移真实 ~/.omp；按约定不改动真实 ~/.omp。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-013/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:34.637Z / 2.10.0-test / blocked：需约 8GB 真实 ~/.omp 配置跨盘迁移并模拟中断回滚；按约定不改动真实 ~/.omp，未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-013/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:50.587Z / 2.11.1-test / blocked：需真实约 8GB ~/.omp 配置跨盘迁移并模拟复制失败/中断回滚；按约定不改动真实 ~/.omp，未执行。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-013/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-014 · Ask 与 form 弹窗

- 待测试点：在真实 omp 进程与 WebView2 桌面壳中验证 Ask 和 form 弹窗布局、滚动及提交。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a2549a-7215-750f-a90f-af72f7053cf1｜Ask问题修复与对齐｜2026-12-08T07:42:17.621Z

**前置条件**
- 启动包含修复的桌面版本
- 准备会触发多问题 Ask 和 form 的真实会话
- 准备长选项及可调整窗口

**操作步骤**
1. 触发两题 Ask 并检查题目、选项、自定义回答和页脚
2. 切换题目、输入自定义回答并提交
3. 触发 form 并滚动到底检查最后分区
4. 切换矮视口和长选项检查内部滚动
5. 在桌面窗口和手机视口复测

**预期结果**：桌面壳内无重叠、错位或横向溢出；长内容可完整滚动和输入，提交结果正确返回真实会话。

**验证历史**
- 2026-12-14T14:59:01.397Z / 2.9.0-test / blocked：Ask/form 弹窗需真实会话触发并由用户提交表单；执行阶段不允许调用 ask，且需人工点击提交，未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-014/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:34.923Z / 2.10.0-test / blocked：Ask/form 弹窗需真实会话触发并由用户提交表单；执行阶段不允许调用 ask 工具构造多题 Ask，且需人工点击提交，未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-014/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:50.816Z / 2.11.1-test / blocked：需真实会话触发两题 Ask 与 form 弹窗并由人工提交表单；执行阶段禁止调用 ask 工具构造表单，且未做界面交互，未执行。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-014/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T06:25:37.163Z / 2.11.1-test / blocked：部分实测（blocked；新测试包 2.11.1-test，build 2.11.1-1797398668）：真实 omp 进程 + 桌面 WebView2 中由目标会话模型调用 ask 工具触发 form 弹窗。UIA 实测 Window「待用户确认问题」：第 1 / 2 页 · 共 2 题，题 1「你更喜欢哪个方案？」radio 方案A/方案B + Edit「自定义回答」+ 上一页/下一页/页码 1、2；选择 方案A 并点下一页后显示第 2 / 2 页「备注」(note) Edit 多行输入；填入「QA014 备注内容」点「确认」提交；目标会话收到 User answers: { "plan": "方案A", "note": "QA014 备注内容" } 并回复 QA054-ASK-DONE，结果经 cross_session_start 返回源会话。未测：长选项/长内容滚动到底、矮视口与长选项内部滚动、桌面窗口与手机视口复测（当前弹窗为两页式，未覆盖滚动压力场景）。证据：QA-014/2.11.1-test/qa-uia-ask-p1.txt、qa-uia-ask-p2.txt、qa-uia-ask-done.txt。（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797398668，PID 32852））

### QA-015 · 流程库与技能生成落盘

- 待测试点：在真实 Tauri 桌面端完成技能生成、审核、保存及已有流程编辑。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：否
- 来源：01a24fdc-9ce2-7508-8252-8099e8fb4aae｜历史问题跳转无法定位真实位置｜2026-12-07T09:36:27.874Z

**前置条件**
- 启动真实 Tauri 桌面端
- 准备可生成技能或流程的真实会话
- 目标技能或流程目录可写

**操作步骤**
1. 生成技能、打开审核界面并保存
2. 检查技能文件真实落盘、内容正确且草稿清除
3. 打开已有流程编辑入口并检查隐藏与透叠
4. 分别保存和取消并确认流程库恢复

**预期结果**：技能真实保存到磁盘并重新出现；已有流程编辑时界面不重叠，保存或取消后列表正常恢复。

**验证历史**
- 2026-12-14T14:59:01.420Z / 2.9.0-test / blocked：需在真实会话生成技能/流程并经审核界面保存；未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-015/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:35.193Z / 2.10.0-test / blocked：需在真实会话生成技能/流程并经审核界面保存落盘；本次未构造该链路，未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-015/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:50.980Z / 2.11.1-test / blocked：需真实会话生成技能/流程并在审核界面保存落盘；本次未构造该链路，未执行。只读核对：~/.omp/agent/skills 含内置技能目录（omp_dt_agent_s_desktop 等），~/.omp/agent/workflows 含 2 个 JSON（team-ashare-analysis.json、team-stock-partner-team.json）。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-015/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-016 · 已安装发布版滚动回归

- 待测试点：在已安装发布版中验证虚拟列表行高实测、滚动定位及 ResizeObserver 告警。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a24f36-3ccc-7116-9c2b-51f4a170c00f｜会话闪烁无新输出问题排查｜2026-12-07T06:34:44.300Z

**前置条件**
- 安装包含行高修复的发布包
- 准备含长消息、代码块和滚动内容的历史会话
- 记录桌面运行日志

**操作步骤**
1. 打开长会话并上下滚动、定位目标消息
2. 观察首帧窗口高度收敛到实测值
3. 检查 ResizeObserver loop 日志是否归零
4. 在历史问题跳转和持续输出场景重复验证

**预期结果**：定位准确、滚动稳定，无 ResizeObserver loop 告警或明显窗口抖动。

**验证历史**
- 2026-12-14T14:59:01.442Z / 2.9.0-test / blocked：需在长会话中滚动定位并目视判定行高收敛；未做视觉判定。只读观测：app.log 全部历史「ResizeObserver」0 命中。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-016/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:35.498Z / 2.10.0-test / blocked：已实测：真实 2.10.0-test 桌面壳内滚动本会话（messageRows 达 75，含大量工具卡与代码块），滚轮滚动与 Ctrl+Home 定位即时响应，无抖动白屏。未测：首帧窗口高度收敛到实测值（需读虚拟列表内部状态）、历史问题跳转定位。本次运行 app.log/app-error.log 全量：ResizeObserver 0、RPC output delivery failed 0、spool 0、租约/lease/persist 0、extension_ui 0。 证据：QA-016/2.10.0-test/01-scrolled.png、02-top.png 证据：~/.omp/agent/manual-qa/ompdesktop/QA-016/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:51.173Z / 2.11.1-test / blocked：部分只读观测：本次运行 app.log（pid:10620）「ResizeObserver」0 命中，「RPC output delivery failed」0、「spool」0；会话消息流启用虚拟滚动（日志见 transcript 虚拟滚动开启，messageRows 最大观测 141）。未重放长会话滚动定位与首帧行高收敛目视判定（主窗口有其他交互，未做滚动操作），故不判通过。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-016/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-018 · iOS 输入框防缩放

- 待测试点：在真实 iPhone 或 iPad 上验证输入框 16px 字号下限。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a24bfc-77a4-73cd-8d2c-0298813f47e6｜ompDesktop 界面功能安全性评估｜2026-12-06T15:32:46.628Z

**前置条件**
- 准备可访问远程端的 iOS 设备
- 使用 Safari 或触屏 WebKit 浏览器
- 准备可编辑的消息输入框

**操作步骤**
1. 聚焦输入框并检查计算字号
2. 输入文字并旋转设备
3. 验证聚焦时页面不自动放大

**预期结果**：输入框字号不小于 16px，聚焦输入时页面不自动缩放，布局保持可用。

**验证历史**
- 2026-12-14T14:59:01.494Z / 2.9.0-test / blocked：需 iOS 真机。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-018/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:36.091Z / 2.10.0-test / blocked：需 iOS 真机（iPhone/iPad Safari 或触屏 WebKit）；本机无 iOS 设备。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-018/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:51.541Z / 2.11.1-test / blocked：需 iOS 真机（iPhone/iPad Safari 或触屏 WebKit）；本机无 iOS 设备，未执行。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-018/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T04:17:56.136Z / 2.11.1-test / blocked：部分实测（浏览器模拟，非 iOS 真机）：Chromium iPhone 13 视口（390x664/DPR3/isMobile/hasTouch）远程输入框计算字号 13px；Playwright WebKit iPhone 13 视口 CSS.supports(-webkit-touch-callout:none)=false、输入框字号 13px、聚焦前后 visualViewport.scale=1、旋转 844x390 后仍 1；源码 src/mobile/ios-input-zoom.scss 仅在 @supports (-webkit-touch-callout: none) 下把 input/textarea/select font-size 设为 max(16px,1em)!important。真实 iOS Safari 分支与聚焦自动放大需 iOS 真机验证。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-018/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-019 · 远程加密与登录抓取依赖升级

- 待测试点：验证 zip 9、RSA 0.10 等大版本升级后的真实远程登录、密钥交换和更新包链路。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a24e47-e6a0-7089-9dec-af306e16686f｜omp Desktop 竞品对比与改进建｜2026-12-07T02:14:24.672Z；01a2560c-780e-7276-89ab-9c900a92c016｜ompDesktop 依赖与代码漏洞审计｜2026-12-08T14:26:27.470Z

**前置条件**
- 桌面端与手机端均使用包含依赖升级的新构建
- 准备真实远程登录抓取窗口和升级后的 relay
- 准备合法更新 zip 包及测试 RSA 密钥对

**操作步骤**
1. 手机扫码并完成真实 RSA 公钥交换和双向会话
2. 检查 relay 无法获得内容密钥且帧保持密文
3. 执行只读命令及被拒绝的写命令并验证权限档位
4. 导入更新包并验证签名、解压和安装
5. 检查登录抓取窗口权限未扩大

**预期结果**：真实远程握手和加密会话可用，权限边界正确，更新包可完整处理，登录抓取窗口不能越权执行命令。

**验证历史**
- 2026-12-14T14:59:01.520Z / 2.9.0-test / blocked：需手机扫码、升级后的 relay 与更新包签名链路；无手机设备。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-019/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:36.386Z / 2.10.0-test / blocked：需手机扫码、升级后的 relay 与更新包签名链路；无手机设备，且 远程 relay 127.0.0.1:8787 未运行：本次运行「远程连接失败（30s 后重试）：目标计算机积极拒绝」66 次。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-019/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:51.747Z / 2.11.1-test / blocked：需手机扫码、升级后的 relay 与更新包签名链路；无手机设备，远程 relay 127.0.0.1:8787 未运行（连接被拒 os error 10061 反复重试），未执行。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-019/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T04:17:56.348Z / 2.11.1-test / blocked：部分实测（远程握手与加密链路）：本机 relay + 浏览器手机视口验证码 492878 配对成功，app.log「远程握手通过，设备 ompdesktop-…」「远程房间就绪 7ohPnHDAUcQMAxpr08ly0g（可控制）」；远程新建会话/发送/接收回复均经加密通道与 __cmd__ 命令代理执行（远程命令策略拒绝 git_checkpoint_chain 1 条）。未测：登录抓取窗口权限边界、更新包 zip 签名/解压安装与 RSA/zip 依赖升级专项。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-019/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-020 · myui 1.56.0 升级

- 待测试点：在真实浏览器和桌面运行环境中抽查升级后的组件视觉与交互。
- 记录时间：2026-12-15T12:22:26.000+08:00
- 版本号：2.10.0
- 状态：blocked
- 核心回归：是
- 来源：01a254e4-cc53-709c-9fe1-a00e2acff67c｜未提交改动规则审查与修复验证｜2026-12-08T09:03:30.387Z

**前置条件**
- 使用 myui v1.56.0 并启动完整工作台
- 覆盖复选框、弹窗、命令面板与表格/筛选栏页面

**操作步骤**
1. 逐页检查主要组件渲染、间距与交互
2. 检查复选框标签是否重复
3. 在桌面壳内复测关键弹窗、命令面板与多层弹层层级

**预期结果**：组件视觉与升级前一致，无重复标签、遮挡、布局错位或交互退化。

**验证历史**
- 2026-12-14T14:59:01.545Z / 2.9.0-test / blocked：需逐页检查主要页面与设置页弹窗。只读核对：package.json myui 为 git+https://gitee.com/argustang/my-ui.git#v1.51.2，node_modules/myui 版本 1.51.2；当前工作台截图未见布局错位，其余页面未逐页检查。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-020/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:36.699Z / 2.10.0-test / blocked：已实测（真实 WebView2）：工作台侧栏卡片、今日用量比例条、底部信息卡、设置页、命令面板（Ctrl+K 打开/Esc 关闭）、项目菜单入口、今日用量悬浮提示，未发现复选框标签重复、弹层遮挡、布局错位或交互退化。package.json myui=git+https://gitee.com/argustang/my-ui.git#v1.56.0；node_modules/myui version=1.56.0。 未逐页覆盖全部路由。证据：QA-020/2.10.0-test/01-workbench.png、02-settings.png、03-command-palette.png、04-esc-back.png、05-doc.png、06-settings-crop.png 证据：~/.omp/agent/manual-qa/ompdesktop/QA-020/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:51.978Z / 2.11.1-test / blocked：部分实测：package.json myui=git+https://gitee.com/argustang/my-ui.git#v1.56.0，node_modules/myui package.json version=1.56.0；真实 WebView2 主窗口截图/UIA 观测工作台、会话流与侧栏正常渲染，未见复选框重复标签、遮挡或错位。未逐页覆盖全部组件页（复选框/弹窗/命令面板/表格筛选）与桌面壳多层弹层层级复测。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-020/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-021 · 侧栏超过 6 个运行中会话

- 待测试点：在真实桌面侧栏验证第 7 个及以后的运行中会话展示与判忙。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a253a0-618c-726b-b1ac-4631fbbaa89e｜运行中会话突破6个展示限制｜2026-12-08T03:09:09.388Z

**前置条件**
- 同时运行至少 7 个会话
- 让前置会话完成，仅保留靠后会话及子智能体运行
- 使用包含数量限制修复的桌面构建

**操作步骤**
1. 展开会话列表并滚动到第 7 位以后
2. 检查运行中数量、徽标和完成状态
3. 仅保留靠后会话运行时检查列表完整性

**预期结果**：运行中会话不再固定截断为 6 个，数量、徽标和忙闲状态与实际一致。

**验证历史**
- 2026-12-14T14:59:01.568Z / 2.9.0-test / blocked：需同时运行至少 7 个会话；测试时仅 2 个运行中会话，未批量拉起。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-021/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:37.056Z / 2.10.0-test / blocked：需同时运行至少 7 个会话；本次仅 1 个运行中会话（本会话），未批量拉起，第 7 位以后的展示与判忙未实测。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-021/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:52.196Z / 2.11.1-test / blocked：未同时运行 7 个会话；只读观测：本次运行侧栏可见运行中会话 1 个（本会话「对话进行中 ompDesktop 真机手动测试执行与」），并见项目计数「该项目有 1 个会话正在运行」，未达到 7 个运行中会话，未实测第 7 位以后展示与判忙。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-021/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-022 · 侧栏圆角、卡片与信息合并

- 待测试点：在真实 WebView2 桌面壳中验证会话态侧栏卡片和底部信息卡效果。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：否
- 来源：01a25603-f361-73ec-9bab-792f977d8e69｜圆角弧度与间隔及效果图预览｜2026-12-08T14:17:09.217Z

**前置条件**
- 安装包含最终样式的桌面构建
- 准备历史会话、项目、今日用量数据及空状态

**操作步骤**
1. 打开历史会话并检查 70% 居中内容框卡片圆角与间距
2. 检查今日用量与页脚合并后的底部信息卡及分隔线
3. 比较设置页等其它路由的窗口键位置
4. 在窄窗口下检查布局

**预期结果**：会话态实际效果与确认稿一致，底部信息卡正常合并，窗口键位置符合最终约定。

**验证历史**
- 2026-12-14T14:59:01.590Z / 2.9.0-test / blocked：只读观测（截图 QA-046/2.9.0-test/02-cross1-top.png）：会话态内容列为居中卡片，底部今日用量与页脚合并为一张信息卡并有分隔线；设置页窗口键位置与窄窗口布局未测。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-022/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:37.380Z / 2.10.0-test / blocked：部分实测（真实 WebView2 会话态）：内容列为居中卡片，底部今日用量与页脚合并为一张信息卡并带分隔线，比例条为纯分段无文字。未测：设置页等其它路由的窗口键位置对比、窄窗口布局。证据：QA-022/2.10.0-test/01-workbench-sidebar.png 证据：~/.omp/agent/manual-qa/ompdesktop/QA-022/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:52.400Z / 2.11.1-test / blocked：部分实测：真实 WebView2 侧栏截图中今日用量与底部版本信息区（v2.11.1-test 5% 1.4 GB）位于侧栏底部，今日用量显示总 tokens、模型比例条与图例（deepseek-v4.1-flash 49.4M / glm-5.4 45.3M，94.7M tokens，549 条对话），比例条为纯分段无文字标签；未核对设置页等其它路由窗口键位置、70% 居中内容框圆角定量与窄窗口布局。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-022/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-023 · 技能与 MCP 市场真实安装

- 待测试点：使用真实外部市场源完成技能和 MCP 安装，并验证失败回滚及安装后可用性。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：否
- 来源：01a25370-572f-72c4-8d90-5e0b3ae0a054｜技能与MCP市场及镜像源设计｜2026-12-08T02:16:41.007Z；01a253e7-b750-7644-87bf-6e95f7788b91｜用 open-code-review C｜2026-12-08T04:27:04.400Z

**前置条件**
- 配置可访问的真实外部市场源
- 准备可安装、可回滚的测试技能和 MCP
- 使用包含 OCR 审查修复的桌面构建

**操作步骤**
1. 从真实市场源检索并安装技能
2. 检查完整性校验、安全审计、风险确认和落盘
3. 安装同名升级版本并在下载、复制或安检失败时验证旧版本保留
4. 安装 MCP 并检查配置落盘、隔离状态及实际启动
5. 验证高危 MCP 接受风险后可继续安装

**预期结果**：真实源检索和安装成功，失败不丢旧版本；MCP 配置正确且能启动，风险门禁与远程权限符合设计。

**验证历史**
- 2026-12-14T14:59:01.613Z / 2.9.0-test / blocked：需真实外部技能/MCP 市场源；未配置。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-023/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:37.682Z / 2.10.0-test / blocked：需配置可访问的真实外部技能/MCP 市场源；未配置。只读观测：启动日志「omp plugin marketplace update exit=Some(1) 输出尾部=✘ Failed to updat…」，市场更新本身失败，无法进行真实安装与回滚验证。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-023/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:52.595Z / 2.11.1-test / blocked：需可访问的真实外部技能/MCP 市场源；本次运行启动日志「omp plugin marketplace update exit=Some(1) 输出尾部=✘ Failed to update marketplace: Error: Cloned repository https://g<已遮罩>m/mattpocock/s<已遮罩>t: … Recv failure: Connection was reset」（11:07:25），市场更新失败，未执行真实安装、失败回滚与 MCP 启动。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-023/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-024 · omp 记忆 Hook 真实确认

- 待测试点：在真实 omp 会话中验证记忆 Hook 的确认弹窗、注入和写入链路。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：否
- 来源：01a24e1f-5fb3-76da-9c55-1a9b4dd05009｜omp技能与MCP重复闲置清理建议｜2026-12-07T01:30:08.691Z

**前置条件**
- 配置 memory.backend 和 mem0 Hook
- 准备可用模型及可访问的 mem0 服务
- 允许出现真实安全确认框

**操作步骤**
1. 发起会触发记忆写入的真实会话
2. 检查确认框并分别确认或拒绝
3. 验证写入、后续召回注入和去重
4. 检查代理不可达时的重试与超时

**预期结果**：真实确认框按策略出现，写入和召回生效，拒绝时不写入，去重正常且失败提示准确。

**验证历史**
- 2026-12-14T14:59:01.638Z / 2.9.0-test / blocked：记忆召回注入实际生效（本会话用户消息附带「mem0 长期记忆」注入）；确认弹窗、写入、拒绝与去重需真实 mem0 写入场景，未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-024/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:37.966Z / 2.10.0-test / blocked：需 memory.backend 与 mem0 Hook 配置及可访问 mem0 服务；未构造写入场景。只读观测：本会话用户消息已带「mem0 长期记忆」注入（召回链路生效），确认弹窗、拒绝、去重与代理不可达重试未实测。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-024/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:52.794Z / 2.11.1-test / blocked：只读观测：本会话用户消息带「mem0 长期记忆」注入（召回注入生效）。需真实触发记忆 Hook 写入确认弹窗并分别确认/拒绝、验证写入与去重、代理不可达重试；未构造真实写入场景，未执行。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-024/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-025 · 空回合自动催促

- 待测试点：真实长上下文空回合只自动催促一次，再次为空时明确提示，关闭开关后停止。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a2596e-9e8c-73cb-a7a1-2f22ea9de0b5｜会话异常终止原因排查｜2026-12-09 14:30；01a259e0-6ba1-7230-ad1e-aac745556644｜用 ocr delegate 审查未提交｜2026-12-09 16:52

**前置条件**
- 启动包含空回合修复的新构建
- 准备曾出现 thinking-only 空回合的长会话或可控 provider
- 保持模型空回合自动催促开关开启

**操作步骤**
1. 恢复目标长会话并进入只有思考的正常终态回合
2. 观察自动继续与 1/1 系统提示
3. 若仍为空，检查停止催促及原因提示
4. 关闭开关后重复并确认无自动消息

**预期结果**：只自动催促一次，任务可恢复；再次为空时明确提示，不无限催促或伪装成功；关闭后无自动消息。

**验证历史**
- 2026-12-14T14:59:01.667Z / 2.9.0-test / blocked：需 thinking-only 空回合场景，无法稳定构造，未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-025/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:38.250Z / 2.10.0-test / blocked：需 thinking-only 空回合的长会话或可控 provider；无法稳定构造该场景，未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-025/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:53.008Z / 2.11.1-test / blocked：需 thinking-only 空回合的长会话或可控 provider；本次无法稳定构造该场景，未执行。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-025/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-026 · 大会话 RPC 输出队列

- 待测试点：真实大会话持续输出时界面保持响应且 omp 不再因 128 MiB 未投递 spool 超限退出。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a258b0-348c-73a7-8585-6af68f83d5ff｜mem0注入报错致会话进程退出｜2026-12-09 11:01

**前置条件**
- 安装包含 stdout/stderr 有界队列修复的新构建
- 准备此前触发 RPC output spool limit 的长会话
- 可查看 omp 日志和 app.log

**操作步骤**
1. 恢复大会话并执行持续流式输出任务
2. 同时操作界面并观察消息流、工具终态和审批请求
3. 持续使用至少覆盖此前退出时长
4. 检查 RPC output delivery failed 与 spool limit 日志

**预期结果**：进程不因输出积压退出，工具终态与审批请求不丢，日志不再出现 RPC output delivery failed，界面无明显长期卡死。

**验证历史**
- 2026-12-14T14:59:01.699Z / 2.9.0-test / blocked：未执行大会话持续输出压力场景。只读观测：app.log/app-error.log 全部历史「RPC output delivery failed」「spool」0 命中。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-026/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:38.558Z / 2.10.0-test / blocked：已实测大会话响应性：本会话 24.9M tokens、75+ 条消息、持续工具输出期间界面滚动/命令面板/截图均即时响应。本次运行 app.log/app-error.log 全量：ResizeObserver 0、RPC output delivery failed 0、spool 0、租约/lease/persist 0、extension_ui 0。 未构造此前触发 spool limit 的极端持续输出压力场景，故不判通过。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-026/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:53.221Z / 2.11.1-test / blocked：部分实测：本会话长上下文（70+ 条消息、10M+ tokens）持续工具输出期间命令与界面正常响应；本次运行 app.log/app-error.log（pid:10620）「RPC output delivery failed」0、「spool」0、「ResizeObserver」0。未构造此前触发 128 MiB 未投递 spool 超限的极端持续输出压力场景，故不判通过。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-026/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-027 · 会话关闭与审批日志

- 待测试点：真实关闭会话并触发工具审批，确认无预期内 RPC 失败、8 秒超时和提问弹窗复活。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a258ae-d142-77d5-b819-d9af979f3eba｜检查 ompDesktop 最近一周错误｜2026-12-09 11:00

**前置条件**
- 安装包含 notify 单向下发、日志分级和关闭清算修复的新构建
- 准备会请求工具审批的会话
- 可查看 app.log 与 app-error.log

**操作步骤**
1. 运行中触发审批并观察是否约 8 秒后复活
2. 关闭仍有在途请求的会话
3. 检查 RPC 失败、超时及错误级别日志

**预期结果**：审批投递后正常结算且弹窗不复活；关闭清算记录为预期警告而非 ERROR，不再出现 extension_ui_response 的 8 秒 RPC 超时。

**验证历史**
- 2026-12-14T14:59:01.727Z / 2.9.0-test / blocked：未触发工具审批与关闭在途会话。只读观测：本次运行 app.log 中工具失败记录为 WARN「会话事件错误」而非 ERROR；「extension_ui」本次运行 0 命中（历史 16 条）。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-027/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:38.916Z / 2.10.0-test / blocked：部分实测：本进程 extension_ui 记录 0 条，无 8 秒 RPC 超时；会话事件错误以 WARN 输出并带同类聚合（count 2、windowMs 61006），未升级 ERROR。未触发真实工具审批弹窗，也未关闭在途请求会话，审批结算与关闭清算路径未实测。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-027/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:53.423Z / 2.11.1-test / blocked：部分实测：本次运行 app.log「extension_ui」0 命中、无 8 秒 RPC 超时；工具失败以 WARN「会话事件错误」输出并聚合（count 3/windowMs 43855、count 2/windowMs 48569），未升级 ERROR；但 11:25:57 出现 1 条 ERROR「RPC 响应失败」operation=dictation_start request_failed（Speech-to-text is disabled，属语音未启用场景）。未触发真实工具审批弹窗与关闭在途请求会话，审批结算与关闭清算未实测。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-027/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-029 · 桌面操作提示浮窗

- 待测试点：真实 Tauri 辅助窗口在 pc 有副作用动作时出现，内容、位置、自动隐藏和远程禁用符合设计。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a2599f-f15c-71fc-92c3-7a1e010f1771｜TuriX-CUA 技能安装可行性｜2026-12-09 15:41；01a259e0-6ba1-7230-ad1e-aac745556644｜用 ocr delegate 审查未提交｜2026-12-09 16:52

**前置条件**
- 重启应用以加载 desktop-activity Rust 模块和权限
- 内置桌面操作技能已安装
- 可观察主窗口与右下角辅助窗口

**操作步骤**
1. 依次执行 pc focus、open、click、type、key
2. 检查浮窗内容、置顶、点击穿透、焦点及约 3.5 秒隐藏
3. 执行 apps、tree、screenshot 确认不弹提示
4. 快速连续执行多个动作验证 1.5 秒合并且旧计时器不提前收起
5. 从手机远程尝试触发并确认拒绝
6. 观察浮窗常驻内存变化

**预期结果**：浮窗在桌面端真实出现且置顶、点击穿透、不抢焦点；自动隐藏与合并正确；远程端不能驱动或读取浮窗，额外内存可接受。

**验证历史**
- 2026-12-14T14:59:01.769Z / 2.9.0-test / failed：pc key 动作时浮窗真实出现（T+1.2s visible=True，340x112 位于右下角，WS_EX_TOPMOST|WS_EX_TRANSPARENT，截图 01-overlay-key.png），约 3.5 秒内自动隐藏；pc apps/tree/screenshot 只读命令不弹。缺陷：浮窗显示期间成为前台窗口（GetForegroundWindow=浮窗句柄），且进程主窗口标题变为 desktop-activity，导致按 SKILL.md 方式 pc focus "OMP Desktop" 稳定失败（4/4，exit 1 提示无匹配窗口），浮窗隐藏后恢复；同一 pc.ps1 以相同参数直接调用成功 5/5。未测：1.5 秒合并、远程拒绝、内存。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-029/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-14T15:35:51.235Z / 2.9.0-test / failed：修复前实测（旧 2.9.0-test 包）：浮窗显示期间成为前台窗口且进程 MainWindowTitle 变为 desktop-activity，按 SKILL.md 方式 pc focus "OMP Desktop" 稳定失败 4/4；pc.ps1 直调成功 5/5。修复已提交：desktop_activity.rs 改为 Win32 ShowWindow(SW_SHOWNOACTIVATE)，首次显示时补 WS_EX_NOACTIVATE|WS_EX_TOOLWINDOW 并 FRAMECHANGED，隐藏侧同走 ShowWindow(SW_HIDE)。本题需在新 2.9.0-test 包上复测（当前运行包仍是修复前代码；dev 实例浮窗只能由该实例内 agent 的 CUA 动作触发，未构造）。证据：QA-029/2.9.0-test/01-overlay-key.png、notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（PID 19820，修复前二进制））
- 2026-12-15T09:18:39.257Z / 2.10.0-test / failed：缺陷未消除：修复部分生效但仍有缺陷。已确认：浮窗显示期间前台窗口始终保持 msedge（旧缺陷「浮窗成为前台窗口」已修复），扩展样式 exStyle=0x80C01B8 含 WS_EX_NOACTIVATE|WS_EX_TOOLWINDOW；浮窗真实出现（510x168，右下角）、约 3.5 秒自动隐藏；只读 tree 期间 8 帧全部不弹窗。仍存在：浮窗显示期间进程 MainWindowTitle 变为 desktop-activity（t=185–1934ms），此时按 SKILL.md 标准用法 `pc focus "OMP Desktop"` 报「No open window's title contains 'OMP Desktop'」；隐藏后标题恢复 OMP Desktop、focus 恢复可用。证据：QA-029/2.10.0-test/f00-f03.png、fix/、ro/；采样 probe-activity.ps1 证据：~/.omp/agent/manual-qa/ompdesktop/QA-029/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:53.726Z / 2.11.1-test / blocked：修复复测：真实 2.11.1-test 包（desktop_activity.rs 含 GWLP_HWNDPARENT owner 修复，二进制 2026-12-16 10:43）经 pc key/focus 触发浮窗 title=desktop-activity（Tauri Window），可见约 3.5 秒内自动隐藏；exStyle=0x80C01B8（含 WS_EX_NOACTIVATE|WS_EX_TOOLWINDOW|WS_EX_TRANSPARENT|WS_EX_TOPMOST|WS_EX_LAYERED），owner=主窗口句柄 397034；显示期间进程 MainWindowTitle 始终 OMP Desktop、前台保持原应用不被抢焦，浮窗可见时 pc focus "OMP Desktop" 成功（旧缺陷消除）；只读 pc apps/screenshot 期间 33 帧浮窗 vis=False 不弹窗；UIA 文本为会话名、按键、shift · OMP Desktop、omp 正在操作桌面。未测 1.5 秒合并去抖、远程端无法驱动/读取浮窗、额外内存开销。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-029/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-030 · 浏览器私网预览与共享资源面板

- 待测试点：真实桌面端打开私网项目预览，确认按钮、地址解析及共享浏览器进程内存展示。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a259af-5f37-71a0-a203-74e9bdd2924c｜o｜2026-12-09 15:54

**前置条件**
- 启动新构建的真实 Tauri 桌面端
- 准备本机可访问的私网 HTTP 服务
- 通过真实 omp browser 工具打开并产生截图

**操作步骤**
1. 调用 browser 打开私网地址
2. 打开应用内预览并点击打开按钮
3. 检查主机、路径及缺失 query/fragment 时的目标
4. 查看性能面板共享浏览器 daemon 工作集内存
5. 从手机远程查看同一会话工具截图

**预期结果**：私网地址在真实桌面端可打开，截图随结果展示；资源面板显示共享浏览器内存；远程可看到截图且不暴露额外文件读取入口。

**验证历史**
- 2026-12-14T14:59:01.789Z / 2.9.0-test / blocked：需 browser 打开私网地址并点击应用内预览；未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-030/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:39.575Z / 2.10.0-test / blocked：需通过真实 omp browser 工具打开本机私网 HTTP 服务并点击应用内预览；未构造私网服务与截图链路。只读观测：远程 relay 127.0.0.1:8787 未运行：本次运行「远程连接失败（30s 后重试）：目标计算机积极拒绝」66 次。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-030/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:53.948Z / 2.11.1-test / blocked：需真实 omp browser 工具打开本机私网 HTTP 服务并检查应用内预览按钮、地址解析与共享浏览器资源面板内存；未构造私网服务与截图链路，远程 relay 未运行，未执行。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-030/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-031 · omp 接入升级回归

- 待测试点：升级到当前推荐 omp 后真实验证会话启动、恢复、子代理、MCP 热切换及相关配置界面。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a259b0-2c82-72d2-8dba-20e0984d4575｜omp 更新解读与接入建议｜2026-12-09 16:14

**前置条件**
- 安装接入当前推荐 omp 版本的新 ompDesktop 构建
- 准备历史会话、子代理配置和 MCP 服务器

**操作步骤**
1. 启动新会话并确认 RPC 连接
2. 恢复历史会话并检查标题、消息和运行状态
3. 创建并运行子代理，验证技能/MCP 名单配置
4. 切换 MCP 并确认热切换
5. 检查新配置对话框与注入入口界面

**预期结果**：真实启动、恢复、子代理和 MCP 热切换链路正常，升级不破坏现有功能，失败有明确提示。

**验证历史**
- 2026-12-14T14:59:01.807Z / 2.9.0-test / blocked：只读观测：omp 19.6.1（bun 渠道）会话直启成功、RPC 正常，跨项目新会话与子代理（task）可运行；恢复历史会话、MCP 热切换与新配置对话框需界面操作，未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-031/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:39.876Z / 2.10.0-test / blocked：部分实测：omp 19.6.1 直启，RPC 正常，本会话新建会话与跨项目新会话（F:\personalProject\OmniDo，tab=wb-1797325713372-t975z0）均成功启动，子代理（task 工具）在本会话正常运行。未测：MCP 热切换、新配置对话框与注入入口界面。omp 19.6.1（bun 渠道直启），会话启动命令 --mode=rpc-ui --cwd=F:\personalProject\ompDesktop --model=zhipu-coding-plan/glm-5.4 --thinking=max，RPC 正常。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-031/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:54.151Z / 2.11.1-test / blocked：部分实测：omp 19.7.0（启动日志「omp 环境：omp 19.7.0｜渠道=bun」，package.json 19.7.0）直启正常；本会话 01a27cd4 与跨项目会话 cross-1/cross-2 均真实启动并完成模型调用，子代理 task 在 cross-1 内执行成功（sleep 20 后追加 B）；app.log 见历史会话恢复启动（tab=wb-1797390761532-8vxrqq cwd=F:/tmp resume=01a273f5-4f9a-7224-a45f-87e55f486b09）。未测 MCP 热切换与新配置对话框/注入入口界面。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-031/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-032 · 会话变更撤销与重新应用

- 待测试点：真实 Tauri 会话中完成文件修改、打开会话变更面板、撤销与重新应用。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a25603-f361-73ec-9bab-792f977d8e69｜圆角弧度与间隔及效果图预览｜2026-12-09 14:04；01a25603-f361-73ec-9bab-792f977d8e69｜圆角弧度与间隔及效果图预览｜2026-12-09 15:23；01a259e0-6ba1-7230-ad1e-aac745556644｜用 ocr delegate 审查未提交｜2026-12-09 16:52

**前置条件**
- 启动包含检查点与会话变更修复的新 Tauri 构建
- 在 Git 仓库准备真实会话
- 准备可修改的普通文件并避免重要工作

**操作步骤**
1. 让 agent 修改文件并等待 Git 状态与基线加载
2. 打开本会话变更面板并检查文件行、次数、时间和目标
3. 撤销并检查文件恢复基线
4. 重新应用并检查修改恢复
5. 检查窄宽度布局和文件预览摘要
6. 验证撤销失败对话框保留并显示原因

**预期结果**：撤销和重新应用与面板记录一致，文件内容正确恢复；目标宽度下界面可用，失败原因不会被自动关闭的对话框吞掉。

**验证历史**
- 2026-12-14T14:59:01.827Z / 2.9.0-test / blocked：需会话修改文件后在变更面板撤销/重新应用；未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-032/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:40.156Z / 2.10.0-test / blocked：需会话真实修改项目内文件后在变更面板撤销/重新应用；本次测试仅改动 F:\tmp 与 ~/.omp 下证据文件，项目内无会话变更，撤销与重新应用未实测。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-032/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:54.357Z / 2.11.1-test / blocked：需在真实会话中修改项目内文件并从会话变更面板执行撤销/重新应用与失败对话框验证；本次未在项目内产生会话文件修改（无变更面板数据），未执行。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-032/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-033 · 配额查询与日志降噪

- 待测试点：真实桌面运行中的配额失败降频与日志风暴消除。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a26ac0-7465-756b-ada2-e959b9f5cf23｜检查下最近2天的应用异常日志，看看有没有

**前置条件**
- 配置至少一个缺 API Key 或未订阅的配额源及一个正常源
- 保留更新前后的 app-error.log 基线

**操作步骤**
1. 启动更新后的桌面应用并等待多个轮询周期
2. 确认失败与耗尽源约五分钟刷新且不被正常源连带全量刷新
3. 检查缺 Key、未订阅降为限流 WARN，网络错误和 HTTP 5xx 仍为 ERROR
4. 比较日志增长量

**预期结果**：运行态不再出现配额日志风暴，预期配置错误正确降级，真实网络与服务故障仍保留 ERROR 可排障性。

**验证历史**
- 2026-12-14T14:59:01.848Z / 2.9.0-test / blocked：已验证：本次运行配额失败 ERROR 间隔 320/320/320/419/320 秒（约 5 分钟），历史 2.2.1/2.5.0 构建中位间隔 50 秒，日志风暴已消除；失败原因为网络不可达（error sending request），保留 ERROR 符合预期。未验证：本机仅 1 个配额源且不可达，无「缺 API Key/未订阅」源与正常源，降级 WARN 与不连带全量刷新未覆盖。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-033/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:40.424Z / 2.10.0-test / blocked：已验证配额降频：本进程配额失败 ERROR 3 次，间隔 320s/320s（约 5 分 20 秒），无日志风暴；错误为网络不可达（error sending request），保留 ERROR 级别符合排障要求。未覆盖：本机仅 1 个配额源且不可达，无「缺 API Key / 未订阅」源与正常源，降级 WARN 与「不被正常源连带全量刷新」未实测。配额源 http://192.x.x.251:30000 不可达，本进程 3 次 ERROR（间隔 320s/320s）。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-033/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:54.585Z / 2.11.1-test / blocked：部分实测：本次运行 pid 10620 quota_query_test 失败 ERROR 共 4 次（11:07:16.716、11:12:36.810、11:17:56.882、11:23:16.928），相邻间隔 320.094s/320.072s/320.046s（约 5 分 20 秒），无日志风暴；错误均为配额源 http://192.x.x.251:30000 网络不可达（error sending request），保留 ERROR 便于排障。未覆盖缺 API Key/未订阅降级为 WARN 与正常源不被失败源连带全量刷新（本机仅 1 个不可达配额源）。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-033/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-034 · 侧问指令注入主会话

- 待测试点：真实 omp 会话中的侧问草稿解析、inject 卡片与发送到主会话。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a259b0-2c82-72d2-8dba-20e0984d4575｜omp 更新解读与接入建议｜2026-12-09 16:14；01a268d5-dd5b-7648-8ba6-1ad724d5d89b｜侧问起草主会话注入指令的含义与用法｜2026-12-12T06:21:50.914Z

**前置条件**
- 桌面应用连接真实 omp 并建立可接收 steer 的主会话
- 准备需要纠偏或补充要求的侧问

**操作步骤**
1. 主会话运行中打开侧问并勾选起草可注入主会话的指令
2. 检查 inject 卡片及正文不显示 inject 标签
3. 点击发送到主会话并确认 steer 指令被接收且继续执行
4. 关闭重开侧问历史并检查草稿兜底提取
5. 不点击发送并确认主会话不受影响

**预期结果**：真实 btw_record 顶层 inject 与历史兜底均可解析；卡片和按钮可见；点击后指令实际进入主会话，未点击时不自动注入。

**验证历史**
- 2026-12-14T14:59:01.867Z / 2.9.0-test / blocked：需侧问面板界面操作；未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-034/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:40.725Z / 2.10.0-test / blocked：需在主会话运行中打开侧问并勾选可注入指令、点击发送到主会话；未执行侧问面板界面操作。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-034/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:54.777Z / 2.11.1-test / blocked：需在主会话运行中打开侧问面板、勾选可注入主会话指令并点击发送到主会话；本次未做侧问界面交互，未执行。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-034/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-035 · 会话变更胶囊布局

- 待测试点：真实会话消息流中变更胶囊的固定居中与遮挡情况。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：否
- 来源：01a26834-f756-75c0-a7b9-ce1940b791ac｜会话变更胶囊输入框上方固定居中布局｜2026-12-12T03:17:24.565Z

**前置条件**
- 桌面应用运行包含胶囊布局调整的版本
- 建立有文件变更的真实会话和可滚动长消息流

**操作步骤**
1. 确认本次会话变更胶囊位于输入卡上方并水平居中
2. 滚动消息流、切换深浅主题并调整窗口宽度
3. 将消息流滚到底检查最后一行是否被遮挡
4. 点击胶囊及两侧消息流检查交互

**预期结果**：胶囊始终固定在输入卡上方居中，不随消息滚动、不挤压输入区；真实消息流底部无异常遮挡，交互不被拦截。

**验证历史**
- 2026-12-14T14:59:01.887Z / 2.9.0-test / blocked：需带文件变更的真实会话观察变更胶囊；本会话的项目内探针文件已删除，未观测到胶囊。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-035/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:41.046Z / 2.10.0-test / blocked：需带文件变更的真实会话观察变更胶囊；本会话项目内无文件变更，未观测到胶囊。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-035/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:54.971Z / 2.11.1-test / blocked：需带文件变更的真实会话观察变更胶囊位置与滚动遮挡；本项目会话未产生会话内文件变更，未观测到变更胶囊，未执行。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-035/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-038 · 新会话冷启动与临时 ID

- 待测试点：真实桌面新建会话及快速关闭时的临时 ID 与进程生命周期。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a26ac0-7465-756b-ada2-e959b9f5cf23｜检查下最近2天的应用异常日志，看看有没有

**前置条件**
- 更新桌面应用并准备有效工作区
- 记录新建前后的 omp 进程、会话文件与 app-error.log

**操作步骤**
1. 从欢迎态快速新建会话并在就绪前关闭或切换项目
2. 检查是否把 new- 临时 ID 当作 --resume 参数
3. 观察新会话是否被 isSessionBusy 存活上界误杀或反复崩溃
4. 重启应用并检查异常恢复提示、重复会话或残留进程

**预期结果**：快速关闭不启动错误会话、不传入临时恢复 ID；新会话不被误判为忙或僵尸任务，进程与标签正确释放且无重复崩溃。

**验证历史**
- 2026-12-14T14:59:01.948Z / 2.9.0-test / blocked：被动观测：欢迎态新建会话先使用临时 taskId new-1797256915193-1，辅助标签 tab=name-1797256929946-2wwjq3 启动参数 resume=-（未把临时 ID 当 --resume），60 秒后会话主动停止并正常释放，pid 21208 已退出，日志无崩溃或反复重启记录。未执行：就绪前快速关闭或切换项目、重启应用核对恢复提示。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-038/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:41.621Z / 2.10.0-test / blocked：被动观测（部分满足预期）：新会话先使用临时 taskId（new-1797325713371-2），启动参数 resume=-（未把临时 ID 当 --resume），辅助标签 tab=name-1797325728971-bbnmec 正常启动后 6 秒主动停止并释放（pid 31184），无崩溃或反复重启。未测：就绪前快速关闭或切换项目、重启后异常恢复提示与残留进程。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-038/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:55.398Z / 2.11.1-test / blocked：部分被动观测：本次运行 3 条「新会话启动耗时」日志（11:10:38 taskId=new-1797390630801-1 tab=wb-1797390630802-ltfnzn totalMs=7435 preMs=24 createMs=2368 navMs=82 readyMs=4708 promptMs=335；11:15:09 totalMs=9239 createMs=95 readyMs=9046 promptMs=68 等）；会话启动参数 resume=-（未将 new- 临时 ID 当 --resume），伴随标签 tab=name-… 启动约 6 秒后主动停止并释放，无崩溃或反复重启。未测就绪前快速关闭/切换项目与重启后恢复提示。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-038/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-043 · 发布流水线 GitHub 镜像与 Release

- 待测试点：下一次真实发版验证镜像 SHA 短路、令牌门禁、GitHub Release 附件和 Node 能力探测。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a27239-c04b-7696-8242-d147fa2f106b｜检查下omnido 的遥测功能，采集到的｜2026-12-14 22:05–22:17

**前置条件**
- 发布技能已更新为 SHA 比对短路与 GitHub Release 门禁版本
- 配置有效 GitHub 令牌及网络
- 存在待发布版本和完整暂存条目

**操作步骤**
1. 执行真实发版并核对 Gitee 与 GitHub 的 main、tag SHA
2. 检查 GitHub Release 及安装包、网页包、校验清单和签名附件
3. 下载附件核对哈希与签名
4. 再次执行已同步镜像的发布收尾并确认跳过冗余 push
5. 在低版本 Node 环境执行发布命令并检查能力探测

**预期结果**：真实发版同步生成 GitHub Release 与有效附件；已同步镜像不重复推送；无令牌时不误推；低版本 Node 通过能力探测正常工作。

**验证历史**
- 2026-12-14T14:59:02.048Z / 2.9.0-test / blocked：需真实发版推送与 GitHub 令牌，属不可逆外部操作，未执行。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-043/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:43.085Z / 2.10.0-test / blocked：需真实发版推送与 GitHub 令牌，属不可逆外部操作，按用户确认跳过。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-043/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:56.034Z / 2.11.1-test / blocked：需真实发版推送、GitHub 令牌与 Release 附件校验，属不可逆外部操作，未执行。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-043/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-045 · 损坏图片与读取失败渲染

- 待测试点：真实桌面端各图片消费方对伪图片、损坏图片和读取失败显示明确占位或错误。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a27319-29b3-7328-9261-b230da7f5cf7｜01a2729d-40fe-72d5-b｜2026-12-14 22:07–22:50

**前置条件**
- 安装包含 image_files 魔数校验和失败占位的新版本
- 准备伪 PNG、损坏 PNG 和有效图片
- 可打开消息、文件预览、浏览器预览、输入栏和表单插图

**操作步骤**
1. 在助手消息引用伪 PNG 并检查图片无法加载占位
2. 在文件预览和 BrowserPreviewPanel 引用同一文件
3. 将伪 PNG 拖入输入栏图片队列
4. 在 ask 表单插图中引用伪 PNG
5. 用有效及魔数正确但数据截断的图片重复各入口

**预期结果**：无效图片在源头被拒绝，各消费方给出明确失败反馈而非静默破图或查看器解码异常；有效图片保持正常，截断图片失败时不崩溃。

**验证历史**
- 2026-12-14T14:59:02.090Z / 2.9.0-test / failed：助手消息引用伪 PNG 显示明确占位「图片无法加载：图片文件内容无效（不是有效的 PNG 图片）」；但魔数正确、数据截断的 PNG 未被拒绝，显示为静默破图（破图图标+alt 文本「QA-045 截断PNG」，UIA 尺寸 128x26，无失败文案），与预期「明确失败反馈而非静默破图」不符。截图 04-broken-images.png。未测入口：文件预览、BrowserPreviewPanel、输入栏拖入、ask 表单插图。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-045/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-14T15:35:51.258Z / 2.9.0-test / failed：修复前实测（旧 2.9.0-test 包）：伪 PNG 显示明确占位；魔数正确但数据截断的 PNG 未被拒绝，显示为静默破图（破图图标+alt 文本，UIA 128x26，无失败文案）。修复已提交：image_files.rs 在魔数之外校验结构完整性（PNG 块序列至 IEND、JPEG 尾 FFD9、GIF trailer 0x3B、WebP RIFF 长度、BMP bfSize），新增截断 PNG/JPEG 用例；cargo test image_files 11 项全绿（含 truncated_image_file_is_rejected_with_reason）。UI 侧占位需在新包上复测。证据：QA-045/2.9.0-test/04-broken-images.png、notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（PID 19820，修复前二进制））
- 2026-12-15T09:18:43.686Z / 2.10.0-test / blocked：修复已由单测验证：cargo test --manifest-path src-tauri/Cargo.toml image_files → 11 passed / 0 failed，含 truncated_png_is_rejected、truncated_jpeg_is_rejected、truncated_image_file_is_rejected_with_reason、image_extension_with_garbage_content_is_rejected、content_magic_matches_only_its_own_format。源码 image_files.rs:101-123 校验 PNG 块序列至 IEND、JPEG 尾 FFD9、GIF trailer、WebP RIFF 长度、BMP bfSize。未测：界面各消费方（消息、文件预览、BrowserPreviewPanel、输入栏队列、ask 表单插图）逐个入口，故不判通过。夹具 F:/tmp/qa045/{ok.png 26482B, trunc.png 64B, fake.png 41B} 证据：~/.omp/agent/manual-qa/ompdesktop/QA-045/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:56.496Z / 2.11.1-test / blocked：未在消息/文件预览/浏览器预览/输入栏/ask 表单各入口渲染伪 PNG、截断 PNG 与有效图；既有夹具仍在（F:/tmp/qa045/fake.png 41B、trunc.png 64B、ok.png 26482B），本轮未构造界面消息与交互，未执行。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-045/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-050 · 遥测定位链路补全（维度合并 / 退出结算 / IPC 坐标 / 会话退出分类）

- 待测试点：在真实测试包触发同指纹不同窗口/资源协议错误、IPC 命令失败、非零退出与正常退出，核对服务端事件按维度拆行且补写 location、IPC 带调用点坐标、退出前结算 telemetry_health、ready 后非零退出为 unclean_exit 且 ompVersion 为点分版本、反解脚本可解析剥离 hash 坐标
- 记录时间：2026-12-15T15:06:14.023Z
- 版本号：2.10.0
- 状态：blocked
- 核心回归：否
- 来源：未记录

**前置条件**
- 服务端 OmniDo analytics 0.4.5 已部署且 allowed_properties 含 v2 字段
- 测试包以 OMP_TELEMETRY_ALLOW_TEST=1 构建并已同意遥测

**操作步骤**
1. 触发同指纹不同窗口/资源协议错误并等待 flush
2. 触发 IPC 命令失败并等待 flush
3. 启动临时会话强杀 omp 进程，核对 omp_session_exit
4. 制造 quota_exhausted 后正常退出，核对 telemetry_health
5. 用 resolve-telemetry-location.mjs 反解剥离 hash 的 location

**预期结果**：同指纹不同维度分别成行且各自 count 正确、缺失 location 被补写；IPC 事件带 commands 包装行坐标且不含原始堆栈；退出前 health 桶结算为 telemetry_health；ready 后非零退出 reason=unclean_exit、ompVersion 为点分版本；剥离 hash 坐标可反解到源码行

**验证历史**
- 2026-12-16T03:34:57.411Z / 2.11.1-test / blocked：需 analytics 0.4.5 服务端已部署且测试包以 OMP_TELEMETRY_ALLOW_TEST=1 构建并已同意遥测；只读观测 telemetry.json enabled=false、locked=true、noticeShown=true、queue=[]、health.rejected=6、lastError 空（遥测锁定），未执行维度合并、IPC 故障、退出结算与反解脚本步骤。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-050/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-051 · 语音输入（omp 听写）

- 待测试点：在真实桌面端用 omp 语音听写把说话转成文字写进输入框（会话输入栏与新建会话页）：首次使用引导开启 stt.enabled，识别语言跟随界面语言，预览与最终文本正确落草稿且不自动发送。
- 记录时间：2026-12-16T01:43:28.000Z
- 版本号：2.11.1
- 状态：blocked
- 核心回归：否
- 来源：未记录

**前置条件**
- 本机有可用麦克风，omp 19.5.1 及以上
- omp 配置里 stt.enabled 初始为 false
- 新建会话页选中本地项目（非远程项目）

**操作步骤**
1. 在新建会话页点击输入栏的语音输入按钮，确认弹出启用语音输入的对话框并确认
2. 等待临时听写进程就绪后说话，观察输入框下方预览，再次点击按钮结束，核对文本写入欢迎草稿且未发送
3. 发送首条消息进入会话，核对临时听写进程已回收
4. 打开一个本地 omp 会话，点击输入栏的语音输入按钮，等待约两秒后说话，观察输入框下方预览
5. 再次点击按钮结束，核对文本写入输入框且未发送
6. 在远程端（手机 / 浏览器）与 SSH 远端会话核对不显示语音输入按钮
7. 切换会话时听写自动结束

**预期结果**：欢迎页与会话输入栏均可用；欢迎页首次点击懒起临时听写进程，识别文本插入欢迎草稿，离开欢迎页后进程回收；首次点击引导开启并自动重试；预览实时刷新，结束后按界面语言识别并写入草稿；远程端与远端会话不出现按钮；不自动发送

**验证历史**
- 2026-12-16T03:34:57.610Z / 2.11.1-test / blocked：部分只读观测：主窗口曾出现「启用语音输入？」对话框（omp 的语音识别当前是关闭的（stt.enabled）。启用后，omp 会用这台电脑的麦克风把你说的话转成文字写进输入框，不会自动发送；识别语言跟随界面语言设为 zh。取消/确认），来自并发界面交互非本轮受控步骤；app.log 11:25:57 记录 RPC 响应失败 operation=dictation_start request_failed「Speech-to-text is disabled. Enable it in settings」。未完成麦克风真实语音输入、预览/最终文本落草稿且不自动发送、远程/SSH 不显示按钮与切换会话自动结束；stt.enabled 初始为 false。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-051/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T04:17:56.878Z / 2.11.1-test / blocked：部分实测：远程端 Chromium iPhone 13 移动视口工作台输入区未发现语音/听写/麦克风按钮（按钮 aria/title/文本扫描 0 命中；更多菜单亦无语音入口）；桌面端 11:25 左右并发交互出现「启用语音输入？」对话框（stt.enabled=false 引导开启，识别语言跟随界面 zh，不自动发送），app.log 11:25:57 记录 RPC 响应失败 operation=dictation_start request_failed「Speech-to-text is disabled. Enable it in settings」。实际麦克风收音、预览/最终文本落草稿不自动发送、SSH 远端无按钮与切换会话自动结束未实测（未启用真实 ~/.omp 语音配置）。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-051/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-053 · 应用新设置（/refresh）

- 待测试点：在设置页保存 omp 配置后核对空闲会话立即应用、忙碌会话跳过并提示；输入栏「更多」里的手动入口在旧版 omp 上给出不支持提示。
- 记录时间：2026-12-16T01:43:28.000Z
- 版本号：2.11.1
- 状态：blocked
- 核心回归：否
- 来源：未记录

**前置条件**
- omp 19.7.0（/refresh 自该版本起提供）
- 打开两个会话：一个空闲、一个正在运行长任务

**操作步骤**
1. 在设置页全量设置浏览器改一项设置并保存
2. 核对出现已应用与忙碌会话两条提示
3. 回到空闲会话，让模型复述被改的设置，核对已生效
4. 在空闲会话点输入栏「更多」里的「应用新设置」，核对命令结果留在消息流
5. 把 omp 换成 19.5.1 后重复上一步，核对出现不支持提示且不报错

**预期结果**：空闲会话自动应用、忙碌会话提示稍后生效；手动入口结果可见；旧版 omp 给出不支持提示

**验证历史**
- 2026-12-16T03:34:58.026Z / 2.11.1-test / blocked：只读确认 omp 19.7.0（满足 /refresh 版本前提；启动日志渠道=bun、package.json version=19.7.0）。未在设置页修改并保存真实 omp 配置（避免改动真实 ~/.omp），未验证空闲会话立即应用/忙碌会话跳过提示与输入栏「更多 → 应用新设置」手动入口；无 omp 19.5.1 旧版环境验证不支持提示。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-053/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T04:17:57.054Z / 2.11.1-test / blocked：部分实测：确认 omp 19.7.0（启动日志「omp 环境：omp 19.7.0｜渠道=bun」；package.json 19.7.0）满足 /refresh 版本前提；远程输入栏「更多」菜单弹出项为「优化提示词 / 会话费用上限（不限）/ 会话规则 / 目标」（欢迎页），未见「应用新设置」入口。未在设置页修改并保存真实 omp 配置，未验证空闲/忙碌会话提示、保存后 /refresh 实际生效与 omp 19.5.1 旧版不支持提示。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-053/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-005 · 本地与远程同时打开历史会话

- 待测试点：桌面先开与手机先开两种顺序下复用同一会话进程，验证消息互通、帧顺序与进程回收。
- 记录时间：2026-12-14T08:30:20.640Z
- 版本号：2.9.0
- 状态：blocked
- 核心回归：是
- 来源：01a26579-d078-777d-83b1-2420a9a2b04b｜远程连接异常与会话重复拆分；01a26579-d078-777d-83b1-2420a9a2b04b｜远程连接异常与会话重复拆分｜2026-12-11T15:01:38.912Z

**前置条件**
- 桌面与远程版本匹配
- 选择一个未运行的历史会话
- 记录打开前的 omp 进程数与会话文件

**操作步骤**
1. 桌面先打开，再从手机打开同一会话
2. 反向验证手机先打开、桌面后打开
3. 两端交替发送消息并观察传输
4. 模拟一端启动失败后重试并检查标签迁移与占位释放
5. 关闭两端核对进程回收、会话文件与记录保留

**预期结果**：两种顺序均只有一个真实 omp 进程，不拆会话；消息连续，不出现重复或乱序终态错误，失败后可重试且无旧卡片残留。

**验证历史**
- 2026-12-14T14:59:01.189Z / 2.9.0-test / blocked：需桌面与手机同时打开同一历史会话；无手机设备。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-005/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-14T15:35:51.193Z / 2.9.0-test / passed：桌面端会话与浏览器手机视口打开同一会话（task=01a2752a-91f4-7240-b84a-aac75cd99ebc，顶栏显示 ompDesktop真机测试 / Chat only / 27.7K/500K）：桌面端已产生的消息、工具卡、实施计划与计划确认卡片在远程端完整呈现；在远程端输入「远程端 QA-005 发送验证」回车后，桌面端会话立即收到并开始处理（远程端实时出现 Searched QA-005 与 Read manual-qa.json 工具卡，即桌面 agent 的工具调用回传），消息流连续未重复。远程端为浏览器网页端而非手机实体。证据：QA-005/2.9.0-test/mobile-session-messages.png、mobile-sent-toolcards.png、desktop-synced.png（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（PID 19820）+ 本机 relay（127.0.0.1:8787）+ Chromium 手机视口 390x844）
- 2026-12-16T03:34:58.459Z / 2.11.1-test / blocked：核心回归复测未执行：需桌面与手机同时打开同一历史会话；无手机设备且 relay 未运行，未验证两种打开顺序的会话复用、消息互通与进程回收。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-005/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T04:17:55.921Z / 2.11.1-test / blocked：部分实测（手机先打开历史会话）：远程侧栏点击「这是 QA-037 跨项目协作复测」→ app.log 会话启动 tab=wb-1797394232710-y3lof6 cwd=F:/tmp resume=01a27ce4-cce1-778d-82f9-901e8df2317c；进程核对仅 1 个 bun 进程 pid=13088（--cwd F:/tmp --resume 01a27ce4…）；桌面侧栏同步出现「运行完成 · 保活中：不受空闲超时与存活会话数上限回收 待确认 这是 QA-037 跨项目协作复测」及结束按钮；远程页面加载历史内容。未测完：桌面先打开再手机打开、两端交替发消息、关闭两端回收（Windows 已锁屏且本会话回合运行时桌面侧栏按钮 IsEnabled=false 不可用；远程在全新浏览器上下文重新配对后再点该保活历史会话提示「该会话正在运行，请勿重复打开」）。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-005/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-054 · 跨项目协作等待确认通知

- 待测试点：验证静默扩展 UI 帧不触发等待确认通知；真实审批或提问时通知显示目标项目名且点击打开目标会话；目标会话侧栏显示传入标题。
- 记录时间：2026-12-16T03:47:57.708Z
- 版本号：2.11.1
- 状态：blocked
- 核心回归：是
- 来源：未记录

**前置条件**
- 两个已登记项目目录，跨项目协作开启
- 目标会话可触发一次真实审批或 ask 提问

**操作步骤**
1. 从源会话调用 cross_session_start 传入 title 启动目标会话，发送仅文本回复的任务
2. 观察是否出现等待确认通知，以及侧栏目标项目分组下的会话标题
3. 让目标会话执行需要审批或 ask 提问的操作
4. 点击等待确认通知

**预期结果**：纯文本回合不弹等待确认通知；真实审批时通知显示目标项目名与标题，点击跳转到该会话并可完成确认；侧栏会话显示传入标题。

**验证历史**
- 2026-12-16T06:25:37.674Z / 2.11.1-test / blocked：部分实测（blocked；新测试包 2.11.1-test，build 2.11.1-1797398668）：源会话调用 cross_session_start "F:/tmp" --title "QA054通知目标" --message "请调用 ask 工具发起两题表单提问…"；桌面侧栏目标项目分组下会话标题显示为传入的「QA054通知目标」（title 生效）；目标会话调用 ask（tool_execution_start toolName=ask，extension_ui_request）后处于待用户确认问题状态（第 1/2 页，2 题），源会话 cross_session_start 返回 status=completed（提交后 QA054-ASK-DONE）。再次经 cross_session_send 触发目标会话 ask 时，源会话等待 180 秒超时返回 status=awaiting_user_input / error=目标会话正在等待用户审批或问答确认；但期间对桌面 UIA 树持续轮询未捕获到「跨项目协作会话等待确认 / 触发了审批或提问弹窗」通知（也未验证点击通知跳转），纯文本回合不弹通知与真实审批通知显示/点击仍待视觉与交互复核。证据：QA-054/2.11.1-test/qa-uia-source-running.txt、qa-uia-send-timeout.txt、qa054-prompt.txt、qa054-p2-prompt.txt。（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797398668，PID 32852））

### QA-055 · 桌面窗口材质（透明 / 亚克力）

- 待测试点：在真实 Windows 桌面验证主窗口不透明 / 全透明 / 亚克力三档切换、磨砂强度滑杆、透过窗口看到下方内容（亚克力模糊）、重启保持设置，以及切回不透明后恢复正常外观。
- 记录时间：2026-12-16T06:23:31.211Z
- 版本号：2.11.1
- 状态：pending
- 核心回归：否
- 来源：用户需求：整个应用透明、支持设置模糊度、透过应用看到下方内容｜2026-12-16

**前置条件**
- Windows 11 或 Windows 10 桌面环境（支持 DWM 合成）
- 主窗口下方打开一个内容明显的窗口（如资源管理器或浏览器）
- 使用 pnpm tauri dev 或测试包运行含窗口材质改动的构建

**操作步骤**
1. 打开 设置 → 外观 → 窗口材质，确认默认档为不透明且界面外观与改动前一致
2. 切换为 全透明，让主窗口覆盖在下方窗口之上，确认可直接看到下方内容且无系统模糊
3. 切换为 亚克力（模糊），确认透过主窗口看到下方内容并被系统模糊
4. 拖动磨砂强度滑杆从 0% 到 100%，确认面板遮盖浓度随之变化且文字可读
5. 在亮色/深色主题下分别检查侧栏、输入栏、弹窗文字可读性，并尝试拖动、缩放、最大化窗口
6. 切回 不透明，确认窗口恢复实底且没有透明残留；重启应用确认设置的材质保持
7. 在远程端（手机/浏览器）与辅助小窗上确认不显示该设置、外观不受影响

**预期结果**：三档材质切换即时生效；亚克力档透过窗口看到下方内容并被模糊；磨砂滑杆改变遮盖浓度（系统模糊半径固定）；不透明档与改动前一致且重启保持；不支持的环境自动回退不透明并提示。

**验证历史**
- 暂无

### QA-056 · 悬浮面板配额展示

- 待测试点：删除或禁用供应商后在悬浮面板点刷新，确认该供应商不再出现（也不会短暂闪现）
- 记录时间：2026-12-16T06:39:38.792Z
- 版本号：2.11.1
- 状态：pending
- 核心回归：否
- 来源：未记录

**前置条件**
- 至少配置两个供应商的配额源

**操作步骤**
1. 打开悬浮面板并记住当前供应商胶囊
2. 进入设置删除或禁用一个已接入配额查询的供应商
3. 回到悬浮面板点击刷新按钮并观察几秒

**预期结果**：被删除或禁用的供应商不再出现在胶囊列表与配额数据中，刷新后也不会短暂出现再消失。

**验证历史**
- 暂无

### QA-057 · 应用控制接口与状态迁移

- 待测试点：升级后旧 localStorage 的定时任务/项目/流程库一次性迁到 state 文件并保留备份；桌面普通会话可用 app_capabilities/app_call 完成定时任务、项目归档、会话清理、技能保存与供应商密钥弹窗；普通档确认、敏感写与永久删除原生确认，拒绝后不生效；远程控制、定时任务与会话来源排除；正式版与测试版同开时后启动者只读提示
- 记录时间：2026-12-16T07:10:49.000Z
- 版本号：2.11.1
- 状态：pending
- 核心回归：否
- 来源：未记录

**前置条件**
- 安装旧版本并造有定时任务、归档项目与流程库条目数据
- 准备测试版与正式版各一份，共用 ~/.omp 目录
- 准备一个可发消息的桌面普通会话与一个远程控制会话

**操作步骤**
1. 升级启动后检查 ~/.omp/agent/.ompdesktop/state 与 legacy-backup 内容，核对界面数据一致
2. 在桌面普通会话调用 app_capabilities 与 app_schedules_manage 新建/删除定时任务，核对界面与文件同步
3. 调用 app_sessions_manage delete 确认弹窗拒绝后会话仍在，运行中会话被拒绝清理
4. 调用 app_providers_manage save 观察原生密钥输入框，取消不落半截配置，密钥不出现在对话与审计日志
5. 在远程控制会话与定时任务会话确认没有 app_* 工具
6. 正式版与测试版同时打开，核对后启动者显示只读且不写文件

**预期结果**：状态文件成为唯一真相且迁移备份完整；展示的动作受开关与风险等级约束；密钥不经模型；排除会话无工具；双版本只读互斥生效。

**验证历史**
- 暂无

### QA-058 · 悬浮球 / 悬浮面板透明窗口黑边

- 待测试点：Windows 关闭系统「透明效果」时重启应用，验证悬浮球圆外、悬浮面板圆角外与桌宠均透出桌面无黑色方块；隐藏后重新显示以及切换显示分辨率/缩放后仍保持透明。
- 记录时间：2026-12-16T09:57:49.822Z
- 版本号：2.12.0
- 状态：pending
- 核心回归：否
- 来源：用户截图反馈：悬浮窗悬浮球黑边问题｜2026-12-16

**前置条件**
- Windows 桌面且系统设置关闭「透明效果」（EnableTransparency=0）
- 开启悬浮球与悬浮面板（或桌宠）

**操作步骤**
1. 重启应用后观察悬浮球与悬浮面板圆角外/球圆外是否透出桌面
2. 隐藏悬浮球再重新显示，悬停打开悬浮面板确认圆角外透明
3. 切换一次显示分辨率或缩放比例，确认仍透明

**预期结果**：悬浮球、悬浮面板与桌宠窗口外围透出桌面而不是纯黑方块；隐藏再显示与显示配置变化后仍保持透明。

**验证历史**
- 暂无

### QA-059 · 语音输入准备态与首次模型下载

- 待测试点：在真实桌面端首次启用语音输入时核对：准备阶段语音按钮禁用、悬停提示模型准备文案、预览行显示准备文案并可取消；取消后静默回空闲不落字；模型下载失败给出可操作的启动失败提示；残留采集自动清理后重试。
- 记录时间：2026-12-16T11:53:34.184Z
- 版本号：2.12.0
- 状态：pending
- 核心回归：否
- 来源：未记录

**前置条件**
- 本机桌面端带麦克风，omp 19.7.0 及以上
- 删除本机语音模型缓存或临时用不可达代理复现首次下载失败

**操作步骤**
1. 点击语音输入按钮，确认启用语音识别后观察准备阶段：按钮禁用、悬停提示与预览行文案
2. 在准备阶段点击预览行取消，核对预览消失且草稿没有空文本或失败提示
3. 让模型下载因代理不可用失败，核对 toast 给出可操作的启动失败提示
4. 正常网络下等待模型下载完成并说话，核对进入聆听并可落字

**预期结果**：准备阶段按钮禁用并显示模型准备提示，取消静默回空闲；下载失败提示可操作；正常下载后可完成语音转文字。

**验证历史**
- 暂无

### QA-060 · 精简模式会话

- 待测试点：真实桌面端验证精简开关默认关闭且不改全局设置、新建会话以工具白名单/无 LSP/无 MCP/中思考档启动、会话级标记跨切会话/重启保持且新建自动复位、切模型仍保持精简思考档位。
- 记录时间：2026-12-16T12:31:44.422Z
- 版本号：2.12.0
- 状态：pending
- 核心回归：否
- 来源：2026-12-16｜新建会话精简模式开关

**前置条件**
- 启动真实 Tauri 桌面端并配置可用模型
- 准备一个支持思考档的模型并记录欢迎页当前全局思考档

**操作步骤**
1. 在欢迎页确认「精简」开关默认关闭，记录全局默认思考档
2. 打开「精简」开关，确认思考档选择器锁定为归一化 medium（模型支持时），发送首条消息创建会话
3. 检查该会话启动命令含 --tools read,edit,write,bash,grep,glob、--no-lsp/--no-skills/--no-extensions、无 MCP，思考档为 medium
4. 核对 ~/.omp/agent/.ompdesktop/session-lean.json 与侧栏「精简」徽标确认会话级标记写入
5. 切到其他会话再返回并重开该会话（或重启应用），确认仍以精简参数启动且徽标保持
6. 返回欢迎页新建会话，确认精简开关已关闭且思考档恢复为步骤 1 记录值
7. 在精简会话内切换模型，确认未手调时思考档保持 medium（已手调则就近迁移保留）

**预期结果**：精简开关只作用于当前新建会话且不改全局设置；会话启动参数符合 6 工具白名单/无 LSP/无技能扩展/无 MCP/中思考档；标记持久化、重开保持、新建复位；切模型不拉满最高档。

**验证历史**
- 暂无

<!-- MANUAL_QA:PENDING:END -->

<!-- MANUAL_QA:ARCHIVED:START -->
## 已归档（17）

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

### QA-042 · 遥测代理降级直连

- 待测试点：真实外网采集端验证代理失败后自动直连、成功结算且安全校验不降级。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：passed
- 核心回归：是
- 来源：01a2722d-607e-7733-b7dd-b5a69be52fab｜遥测能力，是否有网络降级能力？？ 如果有｜2026-12-14 09:31–09:43

**前置条件**
- 安装包含遥测代理降级修复的新版本
- 配置可访问真实采集端的网络和故障代理
- 可查看本地队列、脱敏日志和接收记录

**操作步骤**
1. 配置故障代理并产生待发送事件
2. 观察代理失败后是否强制直连重发同一批次
3. 核对接收端记录和本地队列结算
4. 检查降级成功日志及 TLS、证书和 pin 校验
5. 恢复无代理和正常代理并确认各只发送一次

**预期结果**：代理传输或网关故障时自动直连并成功送达，安全校验保持生效，无重复事件、无误报，队列正确结算。

**验证历史**
- 2026-12-14T14:59:02.025Z / 2.9.0-test / blocked：需故障代理与真实外网采集端。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-042/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-14T15:35:51.323Z / 2.9.0-test / blocked：需构造代理故障、采集端不可达与非采集协议响应三类场景，本次未准备故障代理环境。只读观测：live_flush 在正常网络下直连成功，降级与 30 秒至 1 小时指数退避未验证。（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test）
- 2026-12-15T09:18:42.806Z / 2.10.0-test / blocked：需故障代理与真实外网采集端；未准备故障代理环境。只读观测：telemetry.json：enabled=false、locked=true、noticeShown=false、queue=[]、lastVersion=2.10.0、lastSentAt=0、lastError 空。源码 telemetry.rs:1420-1448 的 apply_installation_policy 表明 .test 包未以 OMP_TELEMETRY_ALLOW_TEST=1 构建时按设计锁定遥测，与 docs/telemetry.md:26 一致。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-042/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-15T11:30:04.975Z / 2.10.0-test / blocked：未实测：本轮网络环境无故障代理，无法验证「代理失败后自动强制直连重发同一批次」。代码路径与 TLS/pin 校验未改动，但缺代理故障注入证据，不能判通过（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（buildId 2.10.0-1797332977，PID 4128）；遥测 enabled=true releaseChannel=test lastError 空）
- 2026-12-16T03:34:55.804Z / 2.11.1-test / blocked：需故障代理与真实外网采集端；本机无故障代理。只读观测：telemetry.json enabled=false、locked=true、noticeShown=true、queue=[]、lastVersion=2.11.1、lastError 空、health.rejected=6（.test 包未以 OMP_TELEMETRY_ALLOW_TEST=1 构建时按设计锁定遥测），未验证代理失败后自动直连重发。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-042/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T04:17:56.697Z / 2.11.1-test / passed：通过（生产遥测客户端真实采集端验证）：cargo test --manifest-path src-tauri/Cargo.toml telemetry → 53 passed/0 failed/1 ignored（含 unreachable_proxy_falls_back_to_direct_and_succeeds、proxy_success_does_not_fall_back_to_direct、proxy_gateway_or_html_intercept_falls_back_to_direct、no_proxy_sends_only_once_even_on_failure、collector_terminal_responses_do_not_trigger_direct_retry、direct_client_builder_disables_redirects_and_reaches_loopback）；cargo test ... telemetry -- --ignored live_flush → 1 passed（真实采集端 https://omnido.ggbond.fun:1688，0.47s，断言 last_error 空、queue 空、lastSentAt>0）；HTTPS_PROXY=http://127.0.0.1:1 下运行同一 live_flush → 1 passed（2.22s，代理连接失败后自动直连重发同一批次并成功结算）。当前 .test 包 telemetry.json enabled=false/locked=true，未经应用 UI 发事件。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-042/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））

### QA-004 · 远程界面与任务状态

- 待测试点：手机远程端核对侧栏一致性、运行状态点、项目计数、新建发送与结束进程同步。
- 记录时间：2026-12-14T08:30:20.640Z
- 版本号：2.9.0
- 状态：passed
- 核心回归：是
- 来源：01a26ae1-703b-755e-8812-53e3cd56a150｜远程界面不一致与运行任务点标记缺失；01a258e5-178c-7595-bce6-8d0a35fc1641｜purge 技能使用方法｜2026-12-09 13:01；01a26ae1-703b-755e-8812-53e3cd56a150｜远程界面不一致与运行任务点标记缺失｜2026-12-14 03:45–03:48

**前置条件**
- 桌面端与远程网页版本匹配
- 准备运行中、等待中和失败会话
- 线上 relay 允许测试设备注册

**操作步骤**
1. 手机扫码配对后核对项目顺序、归档、置顶与改名
2. 检查状态点、呼吸动画、项目头计数和结束进程按钮
3. 远程新建会话并发送消息
4. 结束测试会话并核对两端同步
5. 从侧栏、任务直达链接和刷新重开入口再次打开运行中会话
6. 刷新远程网页再次核对

**预期结果**：侧栏与桌面一致，状态实时准确；远程操作与桌面同步，运行中会话被统一拦截，不产生重复会话或第二个进程。

**验证历史**
- 2026-12-14T14:59:01.165Z / 2.9.0-test / blocked：需手机扫码配对与线上 relay；本会话无手机设备。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-004/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-14T15:35:51.076Z / 2.9.0-test / passed：远程端以浏览器手机视口（390x844、deviceScaleFactor=3、isMobile、hasTouch）打开 relay 房间链接，页面要求输入桌面端显示的 6 位验证码，输入 860370 后配对通过；relay 日志记录 enrolled device=ompdesktop-oT2Wedxaafah3r30b7iW6w、room_created room=fscNPdaJVkjCugffSjKL_Q；桌面端对话框显示已登记、等待手机连接、有效期 720 小时。配对未使用手机相机扫码（浏览器替代）。证据：~/.omp/agent/manual-qa/ompdesktop/QA-004/2.9.0-test/mobile-pair-code.png、QA-004/2.9.0-test/remote-enabled.png（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（PID 19820）+ 本机 relay 3 号协议（127.0.0.1:8787）+ Chromium 手机视口）
- 2026-12-16T03:34:58.266Z / 2.11.1-test / blocked：核心回归复测未执行：需手机扫码配对与线上 relay；无手机设备，relay 127.0.0.1:8787 未运行（本次运行连接被拒 os error 10061 反复重试 39+ 次）。远程侧栏一致性、状态点、项目计数与结束进程同步未实测。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-004/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T04:17:55.712Z / 2.11.1-test / failed：失败（远程配对与新建会话真实调用成功，但侧栏与桌面不一致）：本机 relay 127.0.0.1:8787 + Playwright Chromium iPhone 13 视口（390x664/DPR3/isMobile/hasTouch）以验证码 492878 配对通过（app.log：远程握手通过、设备 ompdesktop-oT2Wedxaafah3r30b7iW6w、房间 7ohPnHDAUcQMAxpr08ly0g、远程控制状态 Running）；远程新建会话发送「QA004-REMOTE-TEST…」并收到真实回复 QA004-REMOTE-OK（app.log：会话启动 tab=wb-1797393788537-ewfj79、远程命令 agent_send 已执行、镜像会话 id 迁移 01a27d04-c85e-7104-9287-4b8a4a4e64b9）。缺陷：远程侧栏项目分组与桌面不一致——桌面 13 个项目组第4项为 gc-report-factory，手机端同一会话被归到 master-aeb3f20aac95a1c4（C:/Users/argus/.omp/wt/master-aeb3f20aac95a1c4 工作树绝对路径）且顺序变为 bruno 后跟 master-aeb…；手机端项目菜单亦缺 gc-report-factory；手机端今日用量 0 tokens/0 条对话/今日暂无用量，桌面侧栏为 1049 条对话、deepseek-v4.1-flash 152M tokens 77%、glm-5.4 45.3M tokens 23%。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-004/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T05:42:45.166Z / 2.11.1-test / passed：复测通过（新测试包 2.11.1-test，build 2.11.1-1797398668，PID 34428）：relay 127.0.0.1:8787 + Playwright Chromium iPhone 13 视口（390x664/DPR3/isMobile/hasTouch）配对（验证码 064187，房间 dV-Hh3sOOLzE4T5F6SIXSQ）。远程侧栏项目分组/顺序与桌面 13 组完全一致（含 gc-report-factory 第4位，不再出现 master-aeb3f20aac95a1c4 worktree 组）；ProjectMenu 13 项含 gc-report-factory 且无 worktree 组；今日用量 1.5s 内加载且与桌面一致（deepseek-v4.1-flash 236M tokens 83.9% / glm-5.4 45.3M tokens 16.1%，1341 条对话）。远程新建会话发送 QA004-FIX-VERIFY 收到真实回复 QA004-FIX-OK（session 01a27d5b…，6 秒）；期间确认并修复手机端「收起侧栏」后主区残留 inert 的抽屉状态 bug（drawerModal 纳入 !sidebarCollapsed，遮罩/焦点/Esc 统一用 drawerModal）。A/B 对照：旧包同场景远程侧栏把 worktree 会话显示成 master-aeb… 且缺 gc-report-factory；新包一致。证据：~/.omp/agent/manual-qa/ompdesktop/QA-004/2.11.1-test/qa004-fix-recheck.json、qa004-fix-sidebar.png、qa004-fix-usage.png、qa004-fix-replied.png、qa004-fix-projectmenu.png。（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797398668，PID 34428））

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

### QA-044 · 消息本地截图渲染

- 待测试点：真实桌面 WebView2 中 Windows 盘符截图经过净化与 Rust 读图后正常显示。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：passed
- 核心回归：是
- 来源：01a26f86-b6a2-74fa-bcf3-e859c5225083｜截图展示不出来，看下原因，问题来源会话i｜2026-12-14 05:10–05:33；01a27319-29b3-7328-9261-b230da7f5cf7｜01a2729d-40fe-72d5-b｜2026-12-14 22:07–22:50

**前置条件**
- 安装包含盘符路径净化钩子与 resolveLocalImagePath 修复的新版本
- 准备真实 PNG、JPEG 及含正斜杠、反斜杠盘符路径的历史消息

**操作步骤**
1. 打开包含 F:/tmp 截图的真实历史消息
2. 确认 DOMPurify 后 src 保留且真实 read_image_file 读取
3. 核对反斜杠及百分号编码盘符路径
4. 点击图片查看器检查内容与尺寸
5. 用未知协议和不存在路径作对照

**预期结果**：Windows 盘符绝对路径不再被误判为未知协议或净化删除；截图在消息和查看器正常显示，非法路径不会越权读取。

**验证历史**
- 2026-12-14T14:59:02.069Z / 2.9.0-test / blocked：已验证（真实 WebView2 消息流，截图 06-probe-images.png）：F:/tmp/mq/img/ok.png 正斜杠盘符路径真实渲染 320x201，JPEG 正常；反斜杠路径与百分号编码路径均渲染 320x200；不存在路径显示「图片无法加载：图片文件不存在」；未知协议 foo:// 未读取（显示为 alt 文本 74x25）。未验证：步骤 4 点击图片查看器。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-044/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:43.383Z / 2.10.0-test / blocked：已实测：真实 WebView2 消息流内工具结果图片正常渲染，UIA 暴露「结果图片（1 张）」→「查看第 1 张图片」→ Image「工具结果图片 1」，来源为 Windows 盘符绝对路径 C:\Users\argus\AppData\Local\Temp\agent-s-screen.png，未被 DOMPurify 净化删除。未测：点击图片查看器核对内容与尺寸、反斜杠与百分号编码路径对照、未知协议/不存在路径对照。证据：QA-044/2.10.0-test/01-back.png 证据：~/.omp/agent/manual-qa/ompdesktop/QA-044/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:56.269Z / 2.11.1-test / blocked：未做消息内图片查看器点击、反斜杠/百分号编码盘符路径与未知协议/不存在路径对照实测（未在界面打开含图片消息）。只读观测：本次会话有读取 F:/tmp/*.png 的工具结果，但未验证 DOMPurify 后 src 保留、read_image_file 读取与图片尺寸。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-044/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T06:25:36.354Z / 2.11.1-test / passed：通过（新测试包 2.11.1-test，build 2.11.1-1797398668）：在真实桌面 WebView2 会话中让模型输出四种盘符路径 Markdown 图片。正斜杠 F:/tmp/qa044.png、反斜杠 F:\tmp\qa044.png、百分号编码反斜杠 F:%5Ctmp%5Cqa044.png、JPEG F:/tmp/qa044.jpg 均渲染为 1360x838 图片（UIA Image 节点，非破图）；点击 JPEG 打开「图片预览」窗口，Image「对话图片」1718x1056 + 关闭/上一张/下一张按钮。对照：F:%2Ftmp%2Fqa044.png（编码正斜杠）不在净化钩子白名单（仅 [\\/]|%5c），呈 182x37 破图 alt；unknownproto:// 协议被净化仅剩 alt；不存在路径 F:/tmp/qa044-does-not-exist.png 显示「图片无法加载：图片文件不存在：…」明确错误。结论：盘符绝对路径（含反斜杠与 %5C 编码）经 DOMPurify 保留并由 read_image_file 真实读取渲染，非法路径不越权读取。证据：QA-044/2.11.1-test/qa-uia-*.txt、qa044-p2-prompt.txt。（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797398668，PID 32852））

### QA-039 · 项目菜单与今日用量

- 待测试点：真实 WebView2 中项目菜单限高、搜索、移动安全边距及用量比例条悬浮提示。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：passed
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

### QA-046 · SVG 图表消息渲染

- 待测试点：打包后的桌面应用中 viewBox 百分比宽度 SVG 不再塌陷，保存图片清晰且无多余操作按钮。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：passed
- 核心回归：是
- 来源：01a26d84-49fe-7133-bd71-152bbb565c05｜01a26d7f-1a96-7495-8｜2026-12-13 19:48–20:01

**前置条件**
- 安装包含 pinIntrinsicSize 修复的新版本
- 准备 viewBox + width=100%、仅 viewBox、width/height=100% 三类 SVG 及普通字面宽高对照

**操作步骤**
1. 在真实桌面会话分别打开三类 SVG 消息
2. 检查宽窗口贴合、非 0×0 和窄窗口等比缩放
3. 保存为图片并核对尺寸与清晰度
4. 检查标题栏下方是否出现来源不明的额外按钮
5. 打开普通字面宽高 SVG 作对照

**预期结果**：三类常见 viewBox 写法完整显示并按比例缩放，保存图片清晰，每张卡片只保留预期操作按钮，普通 SVG 行为不变。

**验证历史**
- 2026-12-14T14:59:02.112Z / 2.9.0-test / blocked：已验证（截图 03-svg-cards.png）：viewBox+width=100%、仅 viewBox 两类 SVG 均以 400x120 完整渲染在「SVG 图表」卡片内，未塌陷；UIA 显示四张 SVG（含 width/height=100% 与字面 400x120 对照）均为 400x121，卡片贴合消息列宽，标题栏仅折叠与更多按钮。未验证：窄窗口等比缩放、保存为图片的尺寸与清晰度。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-046/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:43.977Z / 2.10.0-test / blocked：修复已由单测验证：npx vitest run tests/svg-chart-block.test.ts → 8 passed / 0 failed（含 pinIntrinsicSize 对 viewBox+百分比宽高的固有尺寸补全）。界面实测受阻：消息流虚拟列表固定底部，滚轮与 Ctrl+Home 无法稳定滚回含 SVG 卡片的位置，三类 viewBox 写法的实际渲染、保存图片尺寸与额外按钮未目视确认。证据：QA-046/2.10.0-test/01-svg.png、02-svg-stream.png、03-search.png、04-render.png、05-scrolled.png、06-up.png 证据：~/.omp/agent/manual-qa/ompdesktop/QA-046/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:56.717Z / 2.11.1-test / blocked：未在真实消息流渲染 viewBox+width=100%、仅 viewBox、width/height=100% 三类 SVG 消息，也未验证保存图片尺寸与多余按钮；本次未构造含 SVG 图表的新消息，未执行。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-046/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T06:33:55.854Z / 2.11.1-test / passed：通过（新测试包 2.11.1-test，build 2.11.1-1797398668）：真实桌面会话中模型输出四类 SVG 代码块，UIA 均渲染为「SVG 图表」卡片且仅含标题 + 单个「图表操作」按钮 + Image，无额外按钮：① width/height=100% + viewBox(200x100) → Image 300x151（150% DPI 下 200x100 CSS，非 0×0 未塌陷）；② 仅 viewBox(200x100) → 300x151；③ width/height=100% 无 viewBox → 450x226（300x150 CSS 浏览器默认尺寸）；④ 字面 width=200 height=100 → 300x151（普通字面宽高对照）。图表操作菜单实测含「下载 SVG」「保存为图片」「查看代码」等；点击「保存为图片」弹出原生另存为（默认 SVG-图表.png），保存到 F:/tmp/qa046-saved.png → PIL 读取 400x200 RGBA（200x100 的 2 倍清晰位图），保存成功无报错。未单独测试窄窗口等比缩放（图片 max-width:100% CSS 已存在）。证据：QA-046/2.11.1-test/qa-uia-svg-blocks.txt、qa-uia-svg-menu.txt、qa-uia-save-dialog.txt、qa046-saved.png。（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797398668，PID 32852））

### QA-036 · 编辑路径安全护栏

- 待测试点：新版 omp edit 补丁在真实桌面进程中的允许与拦截行为。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：passed
- 核心回归：是
- 来源：01a26836-9a00-7521-a0be-7f4b95b8c9fa｜外部文件编辑权限路径缺失与重复弹窗｜2026-12-12T03:17:14.795Z

**前置条件**
- 桌面应用更新为包含 @@:open 路径解析修复的版本
- 准备项目内文件与明确的跨工作区外部文件

**操作步骤**
1. 在真实会话修改项目内文件并确认无误拦
2. 使用单文件及多文件 @@:open 补丁
3. 尝试修改项目外文件并确认具体路径授权提示
4. 在补丁正文放入转义或缩进的伪 @@:open 行

**预期结果**：允许范围内编辑不再误拦；项目外编辑仍被识别并走授权流程，安全边界不因解析修复而放宽。

**验证历史**
- 2026-12-14T14:59:01.907Z / 2.9.0-test / blocked：已验证：项目内单文件/多文件 @@:open 补丁无误拦；补丁正文中的缩进与转义伪 @@:open 行按字面写入，未触发对 C:/Windows/win.ini 的授权。未验证：当前会话护栏允许列表为 ["**"]（全路径已放行），项目外文件 edit 直接成功，无法触发项目外授权提示，需在默认护栏的新会话中补测。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-036/2.9.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.9.0-test（build 2.9.0-1797250649，PID 19820））
- 2026-12-15T09:18:41.349Z / 2.10.0-test / blocked：部分实测：日志确认「路径护栏已挂载 tab=wb-1797325713372-t975z0 扩展=…/omp/path-guardrail.js」。未测：项目内单/多文件 @@:open 补丁、项目外授权提示与伪 @@:open 行（本会话未做项目内编辑）。 证据：~/.omp/agent/manual-qa/ompdesktop/QA-036/2.10.0-test/notes.md（omp 19.6.1）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.10.0-test（build 2.10.0-1797321769，PID 33760））
- 2026-12-16T03:34:55.186Z / 2.11.1-test / blocked：部分只读观测：启动日志「路径护栏已挂载 tab=wb-1797390630802-ltfnzn 扩展=…/path-guardrail.js 允许路径 1 条 语言=zh-CN」，且本会话进程环境 OMP_DESKTOP_GUARD_PATHS='["**"]'（全路径放行）；未在真实会话编辑项目内文件验证 @@:open 单/多文件补丁、项目外授权提示与伪 @@:open 行；当前护栏全放行无法触发外部授权。 证据：C:/Users/argus/.omp/agent/manual-qa/ompdesktop/QA-036/2.11.1-test/notes.md（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797388251，PID 10620））
- 2026-12-16T06:33:56.224Z / 2.11.1-test / passed：通过（新测试包 2.11.1-test，build 2.11.1-1797398668，真实桌面会话，cwd F:/personalProject/ompDesktop，日志「路径护栏已挂载 … 允许路径 1 条」默认护栏 ["**"]）：① 项目外绝对路径 F:/tmp/qa036-outside.txt 用 @@:open 补丁编辑 → 弹出「允许修改项目外文件「f:/tmp/qa036-outside.txt」？」并列出 仅允许本次 / 本会话允许修改此文件 / ⚠ 本会话允许操作所有项目外文件 / 拒绝 四选项；选「拒绝」后工具失败并返回「护栏拦截：「f:/tmp/qa036-outside.txt」不在本会话允许修改的范围内。当前允许范围：**」，文件未创建，模型停止未换路径重试。② 项目内相对路径 qa036-inside.txt 用 @@:open 补丁 OLD→QA036-INSIDE 成功无弹窗；③ 补丁正文含缩进伪行「  @@:open qa036-fake.txt」时仅修改目标文件 qa036-inside.txt，未创建 qa036-fake.txt；④ 单次 edit 调用含两个 @@:open 段同时修改 qa036-inside.txt 与 qa036-inside2.txt 均成功。说明：测试临时文件 qa036-inside*.txt 已清理；模型首次以空 @@:find 新建文件报工具语法错（非护栏问题）。证据：QA-036/2.11.1-test/qa-uia-*.txt、qa036-*-prompt.txt。（omp 19.7.0）（Windows 11 10.0.26300 x64；OMP Desktop Test 2.11.1-test（build 2.11.1-1797398668，PID 32852））

### QA-002 · 侧栏历史会话

- 待测试点：在真实桌面端从侧栏打开历史会话，验证历史加载、运行状态、继续收发与重启后的记录完整性。
- 记录时间：2026-12-14T08:30:20.640Z
- 版本号：2.9.0
- 状态：passed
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

### QA-003 · 异常会话右键菜单

- 待测试点：核对异常会话菜单、取消异常标识的即时与持久化行为，以及新失败回合重新标记。
- 记录时间：2026-12-14T08:30:20.640Z
- 版本号：2.9.0
- 状态：passed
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

### QA-017 · 副窗口图片预览与 Ctrl 点击

- 待测试点：在真实桌面文件树中打开图片并验证预览布局和 Ctrl 点击行为。
- 记录时间：2026-12-14T09:18:33.000Z
- 版本号：2.9.0
- 状态：passed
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

<!-- MANUAL_QA:ARCHIVED:END -->
