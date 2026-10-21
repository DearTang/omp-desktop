# 工作区改动代码审计报告（ocr 本地模式，第三轮）

- **日期**：2026-10-17
- **工具**：`@alibaba-group/open-code-review` v1.13.1 本地模式
  - `ocr delegate preview` 圈定范围：53 个可审文件（+5071 / -867；`tests/`、`.md`、删除文件、二进制被默认排除）
  - `ocr delegate rule` 解析规则：3 组（TS/JS、Rust、default），全文随各切片下发
- **执行方式**：6 个并行审查子智能体按模块分工（Rust 后端 / transcript 核心 / api+stores / workbench 主视图 / 消息流+工具卡 / 面板+设置），宿主逐条交叉复核后整改。
- **范围口径**：未提交工作区改动（含第二轮整改落码与 4 个新增文件）；`scripts/tmp-*.mjs`（12 个历史一次性脚本，V1481 已列入清理）与 `tests/`、`.md` 不在范围。
- **总体结论**：1 P0（启动死锁，已修）+ 5 P1（已修 5）+ 21 P2（已修 13，报告存档 8）。全都是「界面看着对、实际行为错」或「主路径必现」类，无风格噪音。

---

## P0（1，已修）

### P0-1 启动路径持锁重入同一把 per-tab Mutex：选了审批档位的会话启动必然死锁
- 位置：`src-tauri/src/agent.rs:517-523`；`src-tauri/src/approval_overlay.rs:139-151`
- `start_agent_process` 持有 `lock_handle(&tab_id)` 后调用 `approval_overlay::write()`，而 `write()` 内部对**同一把** `OVERLAY_LOCKS` 里取出的 `Arc<Mutex<()>>` 再次 `lock()`。`std::sync::Mutex` 不可重入 → 同线程自死锁；`START_LOCK` 被连坐持有，**所有后续会话启动全部堵死**。spawn 失败路径的注释明确意识到这个坑（对 `remove` 先 drop 再调），唯独漏了紧邻的 `write`。
- **修复**：`write()` 改为不加锁内核，前置条件「调用方已持有该 tab 写入锁」写入函数文档；启动路径持锁调用不变。该缺陷不可单元复现（死锁），以编译 + 全量 Rust 测试回归。
- **状态**：✅ 已修复

## P1（5，全部已修）

### P1-1 toolResult `message_end` 可把 tool_execution_end 判定的 error 翻回 success
- 位置：`src/services/omp/transcript.ts`（applyMessageEvent toolResult 分支）
- `message_end` 相位不带 `isError` 键时 `bool()` 返回 undefined → falsy → 无条件覆写成 `success`。失败结果显示为成功，静默失效。
- **修复**：`isError` 键存在时才落终态；缺键且已终态保持原值；缺键且仍 running（没等到 end 帧的兜底）才按成功收口。回归：`omp-audit-regressions` 三用例（error 保持 / running 收口 / 显式 isError 权威）。
- **状态**：✅ 已修复

### P1-2 logger 的 `{ ...console }` 快照在原型链 console（Node/jsdom）下是空对象
- 位置：`src/services/logger.ts`
- WebView2（Chromium）console 方法是自身属性，spread 可行；Node/jsdom 方法在 `Console.prototype` 上，spread 得 `{}` → `.bind` 直接 TypeError。生产暂不可达（main.ts 只在 WebView2 跑），但任何 Node 侧消费（vitest 引入即触发）必炸。
- **修复**：按名抓函数引用（缺失级别记 null），emit 侧 `?.` 跳过缺失级别。回归：`installLogger` + `logWarn` 不抛错用例。
- **状态**：✅ 已修复

### P1-3 欢迎页草稿发送后清错键：开 worktree 时已发内容「复活」
- 位置：`src/views/workbench/index.vue`（sendWelcomeMessage）
- 存稿 watch 按**源项目路径**落键；发送成功后却用 `prepareSessionWorktree` 之后的 wt 路径清键。`worktreePerSession` 开启时原项目键里的已发内容永不清除，恢复 watch 把已发送过的消息回填输入框。同文件 `newSessionInProject`（`draftCwd = prepared.sourceCwd || workspace`）早已用对键，唯独这条发送路径漏了。
- **修复**：捕获 `preparedWorktree.sourceCwd`，清键用 `sourceCwd || workspace`，与草稿搬家口径一致。
- **状态**：✅ 已修复

### P1-4 select 键盘 Enter 提交的是「高亮项」而非「焦点项」：审批框方向性错误
- 位置：`src/views/workbench/components/UiRequestDialog.vue`
- 容器 `@keydown` 捕获 Enter 且 `preventDefault` 吞掉按钮原生激活 → 焦点在 Deny 上按 Enter，提交的是高亮的第 0 项 Approve。审批对话框上方向性错误。
- **修复**：Enter 仅在 `event.target === selectGroup`（焦点在容器自身）时提交高亮项；焦点在按钮上放行原生 click 提交焦点项；方向键同步移动 DOM 焦点 + 按钮 `@focus` 同步高亮，焦点↔高亮永不脱钩。回归：三用例（容器 Enter / 按钮 Enter 不抢提交 / 原生 click 提交焦点项）。
- **状态**：✅ 已修复

### P1-5 选项前缀汉化把不同审批选项渲染成同一文案
- 位置：`UiRequestDialog.vue` optionLabel 前缀兜底
- `Allow` 与 `Allow all`（会话级放行，语义不同）同屏时都渲染成「允许」，按钮不可区分（回发 value 正确，显示层丢区分度）。
- **修复**：前缀兜底命中后保留原尾巴（`允许 all`），与 `APPROVAL_LINE_PREFIXES`「只换行首、尾巴原样保留」的既定口径对齐。回归：双选项渲染文案断言。
- **状态**：✅ 已修复

## P2（21：已修 13，存档 8）

### 已修复

| # | 位置 | 问题 → 修法 |
|---|------|------------|
| P2-1 | `session-registry.ts` hasLiveWork | 幽灵 running 条目否决新鲜的 `hasPendingAsyncWork` → 幽灵改为「不计入」非「否决」；回归用例钉住 |
| P2-2 | `session-registry.ts` hasRunningTool | 锚点链缺 `lastActivityAt` 中间层，与 hasLiveWork 两套口径 → 补齐同链 |
| P2-3 | `tool-category.ts` | `/^todo(_|$)/` 漏 `todowrite`（lowered 后无下划线）落进 edit 子串规则 → 改 `/^todo/` 前缀；回归用例钉住 |
| P2-4 | `transcript.ts` tool_execution_start | start 未跨消息查重：缺 messageId + 期间有新 assistant 时同 id 建两张卡、旧卡停转 15 分钟 → 先 `findToolByCallId` 复用；回归用例钉住 |
| P2-5 | `transcript.ts` mergeHistoryPage | 历史 toolResult 挂靠失败纯静默丢弃，与实时路径（有 logWarn）口径不一 → 补 logWarn |
| P2-6 | `workbench/index.vue` 计划联动 | `normalizeChatMode(session.chatMode)` 注释说兜全局默认实际兜 `'edit'` → 对齐 spawn 处 `?? settings.chatMode` |
| P2-7 | `workbench/index.vue` 计划联动 | 用户不确认、直接追问让 pending 失效时 `planLinkPrevMode` 陈旧记账跨回合存活，很久后的 confirm 按陈旧档位恢复 → watch 补清理（仅在消息流里计划真消失时清；切会话/忙碌造成的 null 不动账） |
| P2-8 | `workbench/index.vue:1129` | 注释引用已删除的 `approvalModeByProject` → 改写 |
| P2-9 | `TranscriptRawOutput.vue` | diff 文件头 `index < 2` 对 `diff --git` 前缀形态失效（`+++ b/x` 染成新增绿）→ 放宽到前 4 行（unified diff 头最多 3 行前缀） |
| P2-10 | `TranscriptRawOutput.vue` | diff 免落盘无大小上限，多 MB diff 全量建 DOM 卡主线程 → 64KB 上限，超限回落落盘文件卡 |
| P2-11 | `TranscriptRawOutput.vue` | read 读 `.patch/.diff` 文件被误判为 diff（内容含 hunk）→ `defaultCollapsed`（素材输出）不认 diff |
| P2-12 | `ToolGroupRow.vue` | 失败计数/自动展开是**永假死代码**（MessageRow 分组条件已把 error 工具逐出组，`stats.failed` 恒 0）→ 整段删除（含 `toolGroupFailed` 词条 zh/en 与死样式）；组头留注释说明口径 |
| P2-13 | `mock.ts` + `session-ui-state.ts` | 审批/计划剧本不发 `agent_start`、审批剧本无收口（预览「思考中」永久转圈）、t0 批与 t1 时序交错毁掉相邻读分组演示 → 补帧 + 重排时序（t0 批 40ms 起 300ms 收完，t1 500ms 起，收口 900ms，t2 1020ms）；接口多余空行删除 |
| P2-14 | `CapabilityPanel.vue` | MCP 静默失败警示（`role="alert"`）藏在非默认的「全部」视图里 → 提升为面板级渲染，两个视图都可见 |
| P2-15 | `AgentDetailPanel.vue` | 终态且 result 为空时输出标题误标「实时输出」→ `showingLiveTail` 加 `state === 'running'` 前置 |

### 存档不修（含理由）

| # | 位置 | 问题 | 不修理由 |
|---|------|------|---------|
| P2-16 | `approval_overlay.rs` OVERLAY_LOCKS | 表只增不减 | 量级 = 每 tab 一把锁（几十字节），进程生命周期内天然有界；注释已声明「活到进程结束」。清理需 `Arc::strong_count` 判定，复杂度不值 |
| P2-17 | `approval_overlay.rs` safe_tab_id | 多对一映射：`a b` 与 `a/b` 同落 `a_b.yml`，一方 stop 会删掉另一方运行中的 `--config` | [存疑] 触发需外部拼接的 tab_id；前端只产 `wb-<随机串>`，workflow actor 前缀 `workflow-actor:` 含 `:`。审查子代理建议的 `^[A-Za-z0-9_-]+$` 入口校验会把 workflow actor **全拒掉**，不可采纳。后续若引入外部 tab 来源，应在入口做「sanitize 后冲突检测」而非格式白名单 |
| P2-18 | `set_approval_overlay` | 无 overlay 的会话（启动未选档位）热切档返回错误而非自动补挂 | [存疑] 是否问题取决于前端是否对此类会话禁用切档入口，属产品决策；现报错文案已说明约束。omp watcher 只监视启动时加载过的文件，自动补挂本就不生效 |
| P2-19 | `CapabilityPanel.vue` usage | 「已用」扫描在流式期间每帧全量重算（长会话 O(N)/帧） | 快照型读数、面板 opt-in 且 v-if 懒挂载；防抖属可选优化，未做 |
| P2-20 | `CapabilityPanel.vue` usage | 正文里出现的 `/skill:` 提法（user 提问/assistant 复述）被计为调用，计数虚高 | 统计口径需产品决策（收窄数据源 vs 文案改「出现 N 次」）；未动 |
| P2-21 | `ToolGroupRow.vue` 组 key | 组 key 取 `run[0].id`，首成员转失败被逐出组时 key 变化 → 组重挂、用户展开态丢失 | 全静态锚在「成员追加 + 首成员移除」两种变化下都无法同时稳定；触发前提（读类工具运行中转失败）罕见，未做状态提升 |
| P2-22 | `mock.ts` 普通剧本 | （与 P2-13 同一批时序问题） | 已随 P2-13 一并修复，单列存档 |
| P2-23 | `zcode_proxy.rs` 测试 | （非改动面）`serve_responds_over_real_socket` 在本机必挂：reqwest 0.12 起默认探测 Windows 系统代理（WinINET），系统代理开启时 `127.0.0.1` 被发去代理外拨 → dns error | ✅ 顺手已修：4 个测试客户端统一 `local_client()`（`Client::builder().no_proxy()`）；修复后 cargo test 329/329 全过 |

## 回归信号

- `cargo test --manifest-path src-tauri/Cargo.toml` → **329 passed**（含修复后的真实 socket 探针；`cargo fmt --check`、`cargo clippy --all-targets` 干净）
- `pnpm test:typecheck`（vue-tsc）→ 干净
- `pnpm vitest run` → 全量通过（含本轮新增回归用例；见下方整改清单）

## 新增回归用例

`tests/omp-audit-regressions.test.ts` 追加第三轮一节（11 用例）：
toolResult message_end 不翻面（3）· tool_execution_start 跨消息查重（1）· hasLiveWork 幽灵不否决（1）· todo 前缀分类（1）· select 键盘提交焦点项（2）· 前缀汉化保尾巴（1）· installLogger 原型链 console（1）· ——另两组（isError 显式权威 / running 收口）并入首组。

## 遗留（与审计无关，提请关注）

- `scripts/tmp-*.mjs` 12 个一次性脚本仍以 added 状态留在工作区（V1481 已列入清理）。
- `RELEASE_NOTES_STAGING.md` 待发布条目继续累积；下次打包完整性检查的 baseline 仍为 v1.48.0。
