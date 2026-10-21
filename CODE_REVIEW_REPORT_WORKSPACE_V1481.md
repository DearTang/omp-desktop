# 工作区改动代码审计报告（ocr 本地模式，delegate 口径）

- **日期**：2026-10-17
- **工具**：`@alibaba-group/open-code-review` v1.13.1 本地模式
  - `ocr delegate preview` 圈定范围：44 个可审文件（+4066 / -807；`tests/`、`.md`、删除文件、二进制被默认排除）
  - `ocr delegate rule` 解析规则：3 组（TS/JS、Rust、default），全文随各切片下发
- **执行方式**：原计划 6 个并行审查子智能体全部被 LLM 侧 429 限流（5 小时额度上限，14:57 重置），改为宿主按同一规则组内联逐切片审查 + 跨模块交叉复核。
- **范围口径**：未提交工作区改动（含 3 个新增文件）；`scripts/tmp-*.mjs`（11 个历史一次性脚本）排除，另行清理。
- **回归信号**：`pnpm vitest run` → **162 files / 1837 tests 全过**（150s）。typecheck 干净。
- **统计**：P0 × 0 · P1 × 5 · P2 × 7（另有 3 条已记录的既有修复经复核确认成立，见「已核对无问题」）

---

## P1（5）

### P1-1 审批 overlay 的「判存在 + 写」锁不住启动路径的删除竞态
`src-tauri/src/approval_overlay.rs:196-210`（`set_approval_overlay`）+ `agent.rs:620-628`

锁（`write_lock`）确实是按 `tab_id` 分的，`set` 与 `remove` 也共用同一把。但 **`write`（启动落盘）与 `remove` 之间还有一个调用方不在锁语义里的窗口**：`start_agent_process` 在 spawn 之前调 `approval_overlay::write`，而 spawn 失败时的补偿 `remove`（`agent.rs:529-533`）与 `spawn` 之间隔着真实的 CreateProcess 失败返回。若用户在这一瞬点了「停止会话」，`agent_stop` 的 `remove` 会先删掉 overlay，随后 spawn 失败路径的 `remove` 再跑一次——`NotFound` 被吞，看起来无害。真正的漏点是反方向：**停止路径的 `remove` 与启动路径的 `write` 交错时，谁最后落盘不确定**，而 omp 进程是按 `--config <path>` 严格加载的：删早了 → 启动失败「Config overlay not found」；写晚了（停止后）→ 数据目录留一个孤儿文件（本次 `initialize` 只在进程启动时清，运行期不扫）。
- 后果：偶发「会话启动失败：Config overlay not found」，或退出后 overlay 文件残留。
- 规则：Rust / Concurrency and Shared State（check-then-act around shared state / file creation）
- 建议：把 `start_agent_process` 里的「写 overlay → spawn」整体纳入同一个 `write_lock(tab_id)` 持锁段（spawn 本身是同步调用，不会跨 await），使「停止」只能在整个启动段之前或之后生效；或在 `agent_stop` 的注册表摘除与 `remove` 之间也判一次「本 tab 是否已注册」，未注册就不删（把删除权完全交给启动段与退出生线程）。

### P1-2 `hasRunningTool` 的锚点缺省值把「时钟回拨保护」变成「永久续命」
`src/services/omp/session-registry.ts:648-668`

```ts
const anchor = Math.max(toolAnchor, activityAnchor)
if (anchor === 0) return frameAnchor === 0 || now - frameAnchor < maxAgeMs
const age = Math.max(0, now - anchor)
return age < maxAgeMs
```

`anchor === 0`（历史恢复条目、无 `startedAt` 也无 `lastActivityAt`）时按会话帧流兜底，这一条注释已声明是有意为之。但 `frameAnchor === 0` 时**直接返回 true 且无任何上界**：会话从没收到过帧（`lastFrameAt` 缺省 0）且工具条目没有自身锚点时，该工具被判活到天荒地老——`hasLiveWork` 判据 3 恒真，`hudIdle` 永不触发降级，与本次修复要消灭的「转圈永不熄灭」是同一类残留。
- 后果：从落盘恢复的会话（`mergeHistoryPage` 造出的条目不带 `startedAt`）在丢帧场景下把会话永久钉在「运行中」。
- 规则：default / Correctness（missing boundary condition）
- 建议：`frameAnchor === 0` 时退回一个宽松但有限的兜底（例如按条目在 `messages` 中的存在 + `STALE_BUSY_MS` 判 `lastFrameAt` 的缺失即视为「无证据」→ 不判活），或恢复路径给条目补一个 `startedAt`（取历史消息时间戳）。

### P1-3 `nearestRunningTool` 兜底在多 running 时静默丢弃真实输出
`src/services/omp/transcript.ts:1301-1318`

toolResult 帧挂靠：`findToolByCallId` 落空 → `nearestRunningTool`，多张 running 卡时返回 `undefined`，调用方 `return`（丢弃）。注释已说明这是刻意选择（宁可丢不错挂），但丢弃的**不只是这一帧**：`tool.output` 从此恒为空，且该帧若同时带 `isError`/终态，`tool_execution_end` 通常还会补一帧（走 `toolOfFrame` → 也能找到卡）。真正的风险在反方向——`nearestRunningTool` 在**恰有 1 张 running** 时命中，但那张未必是这条 toolResult 的归属者（上一轮的幽灵卡 + 本轮首帧丢失即可构造）。此时输出挂到幽灵卡上，真卡反而永远空输出。
- 后果：并行 task 派发时（本轮 mock 与快照都验证过这条路径），偶发「卡有终态但输出为空/挂错卡」。
- 规则：TS/JS / Null Checks + default / Correctness
- 建议：`toolCallId` 匹配不上时，先用「时间邻近」二次筛选（toolResult 帧的 `timestamp`/`endedAt` 与 running 条目 `startedAt` 的差最小者），仍有多解才丢弃；至少把丢弃记一条 `logWarn`，让丢帧可从日志发现（现在完全静默）。

### P1-4 计划联动在「会话已退出」时仍会改写档位并弹 toast
`src/views/workbench/index.vue:1694-1712`、`1740-1752`

两处 watch / `runPlanConfirm` 都只判 `streaming / awaitingResponse / exited`（后者只在 `runPlanConfirm`），`watch(pendingPlanAwaiting)` 里**没有判 `status.exited` 之外的进程存活**：`pendingPlanAwaiting` 显式排除了 exited，但 `switchApprovalTier` 内部对 `!this.started || this.disposed` 是静默 return。于是会话自然退出后（进程已回收、overlay 已删），用户点「按计划执行」→ `session.chatMode = restore` + `void switchApprovalTier(...)` 静默失败 + toast 显示「已恢复到 X 模式」，随后 `session.prompt` 失败再弹一个错误 toast。连续两个语义相反的提示。
- 后果：已退出会话上点计划按钮，得到「已恢复模式」+「发送失败」两条互相矛盾的反馈。
- 规则：default / Correctness（异常处理）
- 建议：`runPlanConfirm` 里把 `switchApprovalTier` 改为 `await` 并按返回值/结果决定是否弹「已恢复」toast（`switchApprovalTier` 目前返回 `Promise<void>`，失败只在自己的 catch 里弹，调用方无从分辨）；或在入口统一加 `status.exitCode !== null` 拦截。

### P1-5 `ask` 回显在「答案侧无 id 也无位置对应」时每题都显示「未作答」
`src/views/workbench/components/ToolCard.vue:216-254`

`answers` Map 以 `id` 或 `question` 原文为键；合成 id（`String(index)`）只在答案侧也恰好用 index 字符串当 id 时才命中。位置兜底 `answerList[index]` 能救回多数情况，但**答案数组与问题数组顺序不一致**（omp 按 id 排序返回）时，`answers.get(id)` 落空 → `positionalAnswer` 取到**另一题**的答案 → 问答对错配，用户看到的是「问题 A 配答案 B」。
- 后果：ask 批量作答回看时问答错配（比显示「未作答」更糟，是静默的错误归属）。
- 规则：default / Correctness
- 建议：位置兜底只在「答案侧没有任何 id 键」时启用（`answerList.every(e => !e.id)`）；有 id 域就严格按键匹配，配不上显示「未作答」。

---

## P2（7）

### P2-1 `initialize` 的残留清理会删掉别的实例正在用的 overlay
`src-tauri/src/approval_overlay.rs:28-58`。注释的立论是「会话进程随本进程退出而终止」。但 ompDesktop 允许多窗口（AGENTS.md 提到主/副窗口，且 `tab_id` 是跨窗口共享命名空间）：第二个实例启动时会把第一个实例**仍在运行中**的 overlay 全部删掉，omp 的 watcher 重载失败（文件消失），热切档对该会话静默失效。
- 规则：Rust / Concurrency
- 建议：`initialize` 只清理带 `.tmp` 后缀的原子写残留，`.yml` 留给退出路径（`remove` / `kill_all`）负责；或给 overlay 文件写 pid 前缀，仅清理非本 pid 的。

### P2-2 `is_windows_reserved_name` 漏了带扩展名的完整保留名判定路径
`src-tauri/src/approval_overlay.rs:84-96`。`RESERVED` 比对的是整个 sanitized 串。`safe_tab_id` 会把 `com1.log` 原样留下（点号不在替换集）→ `is_windows_reserved_name("com1.log")` 为 false → 写入 `com1.log.yml`。Windows 的设备名规则是「名字的首段」（`.` 前的部分）即设备名，`com1.log.yml` 的写入**仍会**落到 CON 设备上（实测类问题：报错与真实原因无关）。
- 规则：Rust / Security-Sensitive（path validation）
- 建议：判定时先取 `name.split('.')
).next()` 再比对，或对 `.` 也做替换。

### P2-3 `ToolGroupRow` 的 `ownExpanded` 初值与 watch 竞争
`src/views/workbench/components/ToolGroupRow.vue:100-118`。`ownExpanded = ref(hasFailure.value)` 只在 setup 时求值一次；组内工具运行中失败（`hasFailure` false→true）由 watch 补开，但 watch 的第一行守卫 `props.force != null` 会跳过——用户先点了「全部折叠」再出现失败时，失败卡被锁在折叠里，只剩组头计数。这是有意的两层保证中的第二层失效。
- 规则：default / Maintainability + Correctness（边界）
- 建议：可接受（组头已有失败计数），但应在注释里说明「全局下压优先于失败自动展开」，否则后人会以为是 bug。

### P2-4 `previewNames` 只取前两个工具且路径键互斥
`src/views/workbench/components/ToolGroupRow.vue:79-98`。`PREVIEW_PATH_KEYS` 与 `pattern/query` 是「或」关系：一个工具同时带 `path` 与 `pattern`（grep 常态）时 `Object.entries` 的遍历顺序决定显示哪个——JSON 键序不稳定时，组头预览会在「文件名」与「搜索词」之间跳变。
- 规则：default / Correctness
- 建议：显式优先级（path > file > glob > pattern > query），不要依赖键序。

### P2-5 `serializeSettingsForPersist` 的键剥离对嵌套对象同样生效
`src/stores/modules/omp-settings.ts:134`。`JSON.stringify` 的 replacer 对**每一层**的每个键都会调用，`approvalMode` 若作为某个深层对象的键名出现（设置项快照、导入的配置）也会被静默删掉。当前 state 里没有这种嵌套，属潜在坑而非现实 bug。
- 规则：TS/JS / Code Quality
- 建议：加一句注释说明「仅顶层有效，嵌套同名键会被误删」，或改成在 replacer 里判 `this === state`。

### P2-6 `optionLabel` 的 `t()` 模板键在未知 label 下不回退原文
`src/views/workbench/components/UiRequestDialog.vue:53-58`。`APPROVAL_OPTION_LABELS[label]` 是精确匹配；引擎若给 `Allow all` / `Deny all` 这类变体，会原样显示英文。已知前缀（`approvalLine*`）有正则容错，选项侧没有——两侧容错口径不一致。
- 规则：default / Maintainability
- 建议：选项侧同样用前缀匹配（`/^(allow|approve)/i` → 批准），与行前缀策略对齐。

### P2-7 新增 `--session-shell-max` token 只有一个消费方且注释与默认值重复
`src/styles/tokens.scss:151-168`。新 token 命名符合 `--*` 约定、有注释、被 `index.vue:2494` 消费，符合规范；但注释里 1680px 的推导过程（「≈ 主窗 1000 + 副窗 560」）与实际默认 split（60:40）不符，属会误导后人的过期算术。
- 规则：default / Maintainability（comments）
- 建议：删掉推导数字，只留「并排态外框宽度上限」的语义说明。

---

## 跨模块交叉复核

1. **帧契约三层一致性**（transcript / rpc-client / mock）——`toolResult` 帧的 `role/toolCallId/content/isError` 四键在三层的读取与产出完全一致；mock 的 `message_end` 补全 content 与真实引擎「两帧都带完整 content」的实测口径一致；`agent_start` 已补。**无发现。**
2. **档位热切换链路**（ComposerBar → `switchApprovalTier` → `set_approval_overlay` → overlay 文件）——trim 归一在 Rust 单点完成，前端直传字面量；`CHAT_MODE_APPROVAL_TIER` 四档映射与 AGENTS.md 记录一致。**无发现**（并发窗口见 P1-1）。
3. **i18n 双语 parity**——脚本比对 zh/en 键集合：**2458 = 2458，零差异**；`approvalLine*` / `approvalOption*` 12 组新词条双语齐备。
4. **AGENTS.md 已记录修复的回归检查**——逐条复核：grid 份额比（`100 - split` 互补份数已写）、全部折叠反向（`!props.force` 取反 + 注释钉住）、工具卡路径键表（`PATH_KEYS` 与 `HEADLINE_KEYS` 已分离，search 不再取 query）、绝对/相对路径归一（`toRepoRelative` 含大小写折叠）、审批档位不变也重启（该路径已整体删除）、任务面板 history-busy 绑定（`session-ui-state` 新增 `proseOnly`/`capabilityPanelOpen` 后仍按 tabId 分桶）。**均成立。**

## 已核对无问题（抽查项）

- `transcript.ts` 去 MyUI 依赖：钩子注入点在 `rpc-client.ts:38-40`（已知 UI 库的层），解析层零 UI import；`persistenceNoticeText` 未命中一律回退原文，不吞消息。
- `toolOfFrame` 的跨消息回落：注释里的实测案例（121 条 bash 无一丢终态）与实现一致，`findToolByCallId` 从后往前找最近的，同会话 id 唯一不会串台。
- `ToolGroupRow` 的 `force` 显式 `undefined` 默认值（避免布尔推断），与 ToolCard 同款处理。
- `MessageMarkdown` 的 `force` 同样显式 `undefined`；结构化计划豁免的围栏剥离含未闭合围栏。
- `TranscriptRawOutput` 的 diff 判定：要求 hunk 头 **且** 存在 `+/-` 行，文件头只认前两行（正文 `++/--` 不再误弱化）——与 AGENTS.md 记录一致。
- `omp-settings` 持久化对旧键的剥离（P2-5 的潜在坑外）方向正确，`removeWorkspace` 的派生 map 回收已随审批覆盖一并删除，无残留引用。
- Rust 侧 `set_approval_overlay` 用 `await spawn_blocking` 且锁在阻塞段内获取，没有同步锁跨 await；错误统一转 String 带上下文。
- 测试侧新增 `omp-approval-i18n` / `omp-capability-panel` / `omp-tool-group` / `omp-agent-runs` / `omp-session-busy-guard` 等覆盖本轮新路径；`omp-side-window-split` 把源码字符串断言改成了行为/结构断言。

## 顺带发现（非本次 diff，建议单独处理）

- `scripts/tmp-*.mjs` 11 个一次性脚本仍以 added 状态留在工作区，`git status` 干净前应删除（其中 `tmp-bin.mjs` 被 ocr 判为 binary）。
- `RELEASE_NOTES_STAGING.md` 已累积 40+ 条待发布条目，下次打包时 `git diff --stat <baseline>..HEAD` 的完整性检查需要覆盖 `src-tauri/src/approval_overlay.rs` 等新增文件（baseline 仍是 v1.48.0）。

---

## 整改结果（2026-10-17 第二轮）

| # | 结论 | 落点 |
|---|---|---|
| P1-1 | **已修**：启动「写 overlay → spawn → 注册表 insert」整段持每会话锁（`lock_handle` + `OverlayLockExt`），spawn 失败分支先放锁再清理（防同线程重入自死锁——二审自查发现并修复） | `approval_overlay.rs` / `agent.rs:516-572`，Rust 测试 +1（锁同 tab 共享 / 跨 tab 隔离 / 互斥性） |
| P1-2 | **降级为「非缺陷」并部分修复**：「双锚缺失无界判活」经复核是**有意 fail-safe**（busy-guard 测试钉定「两个锚点都拿不到 → 仍忙」），且生产不可达（`start()` 即置 `lastFrameAt`）。落地的是根治侧：`mergeHistoryPage` 给恢复条目回填 `startedAt`/`lastActivityAt`（取消息时间戳），恢复会话的工具从此有自己的锚点、不再靠全局帧流续命 | `transcript.ts` 回填 + 回归测试；判据本体以 `session-registry.ts` 并行收敛版为准（见下方「并行会话说明」） |
| P1-3 | **已修**：兜底挂靠加时间邻近二次筛选（帧时刻 vs 候选卡 `startedAt` 最近者，并列/无时间戳仍丢弃），丢弃记 `logWarn`（丢帧可从日志发现） | `transcript.ts:1307-1362`，回归测试 ×2 |
| P1-4 | **已修**：`switchApprovalTier` 改返回 `Promise<boolean>`（true=已写入）；`runPlanConfirm` 入口补 `exitCode !== null` 拦截、`pending` 提前到任何 await 之前置位（防双击重入——二审自查发现并修复）、只在真正写入时弹「已恢复」 | `rpc-client.ts:672` / `index.vue:1740-1774` |
| P1-5 | **已修**：ask 问答回显位置兜底只在答案侧**无任何 id 域**时启用，有 id 域严格按键匹配（配不上显示「未作答」），乱序答案不再错配 | `ToolCard.vue:218-228` |
| P2-1 | **澄清不改码**：`tauri-plugin-single-instance` 已启用，多实例互删 overlay 的情形不存在；`initialize` 注释补说明与放开多实例时的前置条件 | `approval_overlay.rs:27-33` |
| P2-2 | **已修**：保留设备名判定改按「`.` 前首段」（`com1.log` 命中）；点号仍被 sanitize 替换（防 `..` 穿越），判定在替换**之前**做（替换后就认不出 `com1.log`） | `approval_overlay.rs:76-114`，测试 +4 组用例 |
| P2-3 | **已修**（注释）：组行「全局下压优先于失败自动展开」补设计取舍说明 | `ToolGroupRow.vue:111-117` |
| P2-4 | **已修**：组头预览键改显式优先级 `path > file > glob > pattern > query`，不再依赖 JSON 键序 | `ToolGroupRow.vue:78-98` |
| P2-5 | **已修**：persist replacer 改普通 function（箭头函数 `this` 恒不等于 state），`approvalMode*` 剥离限定顶层（`this === state`），嵌套同名键保留 | `omp-settings.ts:121-138`，回归测试 ×1 |
| P2-6 | **已修**：审批选项加行首前缀容错（`/^(allow|approve)\b/i` 等），与行前缀策略同口径 | `UiRequestDialog.vue:52-74` |
| P2-7 | **已修**：token 注释删除过期宽度推导数字 | `tokens.scss:151-156` |

### 整改期间二审新发现（均已当场修复）

1. **spawn 失败清理的自死锁（critical，修复引入）**：启动段持 overlay 锁后，`spawn_omp_session` 失败的 `map_err` 闭包里调 `approval_overlay::remove` 会同线程重入同一把 `std::sync::Mutex`——自死锁且连坐 `START_LOCK`，堵死所有后续会话启动。改为 `match` 错误分支先 `drop(_overlay_guard)` 再清理（`agent.rs:534-547`）。
2. **runPlanConfirm 双击重入窗口（修复引入）**：`switchApprovalTier` 从 `void` 改 `await` 后，`sessionCommandPending = true` 落在了 await 之后——让出事件循环的窗口里快速双击可穿过守卫重入（正是该守卫要防的场景）。`pending` 提前到任何 await 之前置位，`try/finally` 收口（`index.vue:1751-1753`）。

### 并行会话说明（重要）

整改期间 `src/services/omp/session-registry.ts` 被另一会话并行改写（`hasLiveWork` 内联化、`hasRunningTool` 锚点链化），一度处于连自身契约测试都失败的中间态，后收敛为通过 busy-guard 全部 20 例的版本。本轮**未再触碰该文件**，P1-2 的判据语义以该版本及其测试为准；上文 P1-2 的原始描述按新契约重新定级。同时操作本仓库时建议避开 `session-registry.ts`，或先与另一会话协调。

### 验证

- `cargo test --lib`：328 passed / 1 failed（`zcode_proxy::serve_responds_over_real_socket`，本机 DNS 解析 `127.0.0.1` 失败的存量环境问题，与本轮改动无关、该文件未触碰）
- `pnpm typecheck`：通过（bg_4）
- `pnpm vitest run`：全量见交付消息（整改收敛后最终一轮）
- i18n 双语 parity：2458 = 2458 维持零差异

---

## 第二轮审计（针对整改后的全部变更，2026-10-17）

范围：本轮 12 项修复的自审 + 并行会话对 `session-registry.ts` 的重写 + 全量回归。

### 新发现（1 条 P1，属并行会话的重写，未代改——该文件正被其活跃编辑）

**SA-1（P1）后台长任务的存活判据在锚点链化后回归**
`session-registry.ts:607`：`const anchor = tool.startedAt ?? tool.lastActivityAt ?? session.state.lastFrameAt`

`??` 链在 `startedAt` **存在但已过期**时永远选它，`lastActivityAt` 再新也进不了锚点。受影响场景（本工作区暂存条目 46 行明确修过、58 行的重写又丢了）：
- bash 带 `timeout: 3600` 跑 20 分钟（`startedAt` = 20 分钟前，超过 `STALE_TOOL_MS` 15 分钟）
- 60 秒后 auto-background 转后台，`streaming` 已 false，但 update 帧持续刷新 `lastActivityAt`（= 刚刚）
- 链取 `startedAt` → 判过期 → `hasLiveWork` 走到 `if (anyRunningTool) return false` → **界面停止计时、任务面板降级「已中断」，而工具实际还在跑**

证据链：`transcript.ts` 的 `ToolCallView.lastActivityAt` 注释（「长耗时工具靠 update 帧持续刷新它，因此合法长任务不会被误判成幽灵」）与暂存条目 46（「锚点改取 startedAt 与帧流更近者」）都指向 **max 语义**；当前链实现与两者矛盾，且测试无该场景用例（`lastActivityAt` 全仓仅 1 处断言，在回填测试里）。

建议修法（交给活跃编辑该文件的会话）：锚点取 `Math.max(startedAt, lastActivityAt)`（均为合法时刻时），缺失者按 0 参与；`session.state.lastFrameAt` 仍作两者皆缺时的兜底。补一条「startedAt 过期 + lastActivityAt 新鲜 → 仍忙」的用例。

### 本轮修复的自审结论

- P1-1/P1-4/P1-5/P2-2/P2-4/P2-5/P2-6：实现与计划一致，各带回归用例，无新引入缺陷。
- 整改过程自查抓到并当场修掉两个「修复引入」缺陷：spawn 失败清理的同线程锁重入（critical，`agent.rs:534-547`）、`runPlanConfirm` 的 await 重入窗口（`index.vue:1751`）。
- P1-2 定级修正：原判「无界判活是缺陷」不成立——该分支是 busy-guard 测试钉定的 fail-safe，且生产不可达（`start()` 即置 `lastFrameAt`）；保留的实质修复是 transcript 侧的锚点回填。
- `session-registry.ts` 以并行会话收敛版为准（busy-guard 20/20 通过）；除 SA-1 外其内联实现与其文档自洽。

### 第二轮验证

- `pnpm typecheck`：通过
- `cargo test --lib`：328 passed / 1 failed（`zcode_proxy` DNS 存量环境问题，非本轮）
- 关键回归套件（audit-regressions / busy-guard / transcript / workbench）：127/127 通过
- 全量 `pnpm vitest run`：见交付消息
