# ompDesktop 全仓代码审查报告

- **日期**：2026-09-20
- **方式**：OpenCodeReview v1.12.7 delegation 模式——`ocr scan --preview` 圈定全仓范围（274 个可审文件，排除二进制/图标/锁文件/数据），`ocr delegate rule` 按文件类型解析规则（TS/JS、JSON、Rust、default/Vue 四组），由宿主 AI 按 15 个模块并行深审全文后交叉复核。
- **回归信号**：审查期间后台运行 `pnpm test`（vitest run），**exit 0 全部通过**。
- **统计**：P0 × 3 · P1 × 53 · P2 × 110（已去重跨模块重复上报 2 条，剔除误报 1 条，见附录）。
- 审查基于当前工作区（含未提交改动）；`tests/` 按工具默认排除。

---

## 一、P0（3 条，建议立即修复）

### P0-1 MCP 探活超时机制被击穿，挂死服务器导致整个应用 UI 永久冻结
`src-tauri/src/capabilities.rs:1115`

```rust
let outcome = rx.recv_timeout(timeout);
let _ = writer.join();
let _ = reader.join();      // ← reader 阻塞在 reader.lines() 上
...
let _ = child.kill();       // ← 永远执行不到
```

超时到期后先 `join()` 读线程再杀进程。reader 线程阻塞在子进程 stdout 的 `lines()` 上——被探测的 MCP 服务器既不输出也不退出时，`recv_timeout` 正常超时返回，但 `reader.join()` 永久阻塞，`child.kill()` 永不执行。该命令又是同步 `#[tauri::command]`（Tauri 同步命令跑主线程），结果是**整个应用 UI 永久冻结**，只能杀进程。

**修复**：把 `child.kill()` 移到 `join()` 之前（进程死后管道关闭，reader 自然返回）；更稳妥是 kill 后对 join 设时限或放弃 join。

### P0-2 Windows 下 `cmd /C` 传参未防元字符，构成命令注入（RCE 面）
`src-tauri/src/omp_bin.rs:14`（影响所有经 `spawn_omp` 的调用：plugins.rs:213、agent.rs、omp_config.rs 等）

```rust
let mut cmd = Command::new("cmd");
cmd.arg("/C").arg("omp");
for arg in args { cmd.arg(arg); }
```

Windows 下 omp 是 npm shim（.cmd），必须经 `cmd /C` 启动。Rust 的 `Command::arg` 只对空格/引号加引号，**`&`、`|`、`>`、`^`、`%` 等 cmd 元字符原样落到命令行**并被 cmd 解释。`validate_arg`（plugins.rs:165）只拦空值、超长、`-` 开头。后果：(a) 功能 bug——市场 URL 带 `?x=1&y=2` 会在 `&` 处被截断执行；(b) 安全漏洞——恶意市场目录里的插件名（如 `foo&calc`）被用户点击安装即执行任意命令。

**修复**：在 `omp_bin.rs` 层统一处理——启动时解析 `omp` 真实入口（`where omp` 找出 .cmd 后按其内容执行真实 JS 入口）绕开 cmd；或对经 cmd 的参数做 `^` 转义 + 引号包裹；`validate_arg` 同步加白名单（`[A-Za-z0-9@/._:+-]`）。

### P0-3 `withAlpha` 只识别 `#rrggbb`，auto 主题的「背景不透明度」设置完全失效
`src/config/terminalThemes.ts:131`

```ts
const match = /^#([0-9a-f]{6})$/i.exec(hex)
if (!match || alpha >= 1) return hex   // 非 hex 原样返回，alpha 静默丢弃
```

设计 token 全部是 `oklch()`（`--bg-base`、`--accent`），正则匹配失败即原样返回。商店默认 `terminalTheme: 'auto'`，因此：设置面板的终端背景不透明度滑杆（30–100%）在默认主题下拖动**毫无效果**；`selectionBackground`（本意 28% 透明选区）退化为全不透明亮色块，选中文本可能不可读。

**修复**：`withAlpha` 改用通用解析（临时 DOM `getComputedStyle` 归一化，或补 `rgb()/oklch()` 分支）；或 auto 分支改用 tokens.scss 同步维护的专用 hex 变量。

---

## 二、P1（53 条，按模块）

### Rust · 核心命令面（capabilities / models / info / apps）
1. `capabilities.rs:1030` — `probe_mcp_server` 为同步命令，正常路径也阻塞主线程最长 20 秒（同文件其他命令都用了 `spawn_blocking`）→ 改 `async fn` + `spawn_blocking`。
2. `capabilities.rs:617` — `yaml_string` 把多键参数当**嵌套路径**解析（`try_fold` 链式 `.get`），frontmatter 的 `argumentHint` 三种写法全部取不到，恒为空串 → 改「任一命中」语义。
3. `capabilities.rs:1126` — JSON-RPC 错误响应（有 `id` 无 `result`）被判为探活成功，握手失败显示「探活成功」→ 只认 `result`。
4. `capabilities.rs:386` — `find_agent_file` 不校验 `name`，`delete_subagent` 存在路径穿越，可删除 agents 目录外任意 `.md` 文件 → 复用 `validate_entry_name` + canonicalize 限定父目录。
5. `models.rs:475` — `wait_with_timeout` 进程退出后才读管道，输出超管道缓冲（约 64KB）即死锁并被误报「超时」→ spawn 后立即起读线程排空。

### Rust · 进程与会话（agent / pty / omp_config / omp_env / sessions）
6. `agent.rs:254` — `agent_send` 持全局注册表锁跨阻塞管道写（stdin 写满时锁不放 + 同步命令跑主线程）→ 全部标签的会话命令连坐卡死、UI 冻结 → clone 出 `Arc<Mutex<ChildStdin>>` 再写、改 async。
7. `omp_env.rs:349` — 更新超时只杀 `cmd.exe`，npm/node 孙进程成孤儿**继续安装**，「已终止」文案失实；两个读管道线程永久阻塞 → `taskkill /F /T /PID` 树杀。
8. `agent.rs:223` — omp 自然退出后注册表条目永不清理（`Child` 句柄 + Mutex 泄漏；对僵尸 tab 发消息报误导性错误）→ watcher 退出即 remove。
9. `omp_config.rs:443` — 同型管道死锁：`omp config list` 输出大时 20s 超时误报。
10. `omp_config.rs:616` — `list_omp_config_entries` 同步命令主线程等子进程最长 20 秒 → `spawn_blocking`。
11. `agent.rs:115` — `agent_start` check-then-act 竞态：检查与插入之间隔着完整 spawn（秒级窗口），并发同 tab_id 后者覆盖前者成不可管理孤儿会话 → 占位插入再回滚。
12. `omp_config.rs:161` — 配置写回非原子（`fs::write` 截断写），崩溃/断电窗口内 `config.yml` 直接损坏且无备份 → 临时文件 + `rename` 原子替换。

### Rust · 更新与插件（app_update / plugins）
13. `app_update.rs:37` — 更新下载放行明文 `http://` 且全链路无哈希/签名校验（中间人可投毒安装器）→ 仅 https + 发布附 sha256 强制校验。
14. `app_update.rs:144` — `install_app_update` 接受任意现存 `.exe` 路径并静默执行（WebView 传入 `cmd.exe` 亦可）→ 不收路径参数，后端自取固定下载文件。
15. `plugins.rs:240` — 插件命令超时只杀 cmd 包装进程，omp/node 孙进程孤儿化继续写盘占端口 → 树杀或 Job Object。

### 前端 · RPC 通信层
16. `src/api/omp/bridge.ts:55` — `ensureChannelListener` TOCTOU：并发订阅同通道各自注册原生监听器，此后**每个事件分发两次**（消息重复推送、增量文本拼接两遍）→ 把「进行中的注册」缓存为 Promise。
17. `src/services/omp/rpc-client.ts:217` — `send()` 里 `{ id, type, ...payload }` 的 payload 展开覆盖信封 `id`，`respondUi`/`flushSilentRequests` 的响应永远无法与 pending 配对，**必然挂满 180s 超时**并泄漏定时器 → 帧内 id 与 pending 键同源。
18. `rpc-client.ts:100` — omp 进程退出后未 reject 全部 pending，在途命令挂 30–180 秒 → `omp-exit` 处理器立即清算。

### 前端 · 服务层
19. `src/services/omp/markdown.ts:65` — 渲染器动态加载失败后 rejected promise 被**永久缓存**，此后所有消息渲染失败 + 每条消息一次 unhandledrejection → 失败重置缓存允许重试，或降级纯文本渲染。
20. `src/services/omp/auto-switch.ts:77` — 无任何变更也误报「已自动切换」toast + 伪切换日志（`appStart` 规则每次启动必弹）→ 用 `primaryChanged` 布尔。
21. `src/services/logger.ts:62` — 并发 `write()` 同时进入积压排水循环，日志条目重复写入或未写即被 shift 丢弃 → `draining` Promise 互斥。

### 前端 · 状态与路由
22. `src/routers/index.ts:57` — 动态路由注册后的重定向只保留 `path`，`query`/`hash` 丢失：`#/settings?section=basic` 刷新后参数失效（可稳定复现）→ 保留 `to.query, to.hash`。
23. `src/stores/modules/omp-settings.ts:118` — API Key 明文持久化进 localStorage（`zhipuApiKey` 与 `providers[].apiKey`，persist 无 pick）→ 排除敏感字段或接入系统凭据库。
24. `src/stores/modules/app-update.ts:158` — `startProgressListener` 在 try 保护之外，失败则状态机**永久卡死 downloading** 且重入守卫导致无法重试（两个子代理独立发现）→ 移入 try。

### 工作台
25. `src/views/workbench/index.vue:619` — 欢迎态发送在成功前清空草稿，失败即丢失用户首条消息，且错误被误报为「启动失败」→ 成功后再清。
26. `src/views/workbench/components/ComposerBar.vue:413` — `submitInterrupt` 先删队列/清草稿再发送，失败内容不可恢复；且无 sending 防护，Ctrl+Enter 重复触发并发下发。
27. `ComposerBar.vue:291` — 队列出队三处「先移除后发送」（291/308/322），发送失败该消息永久丢失 → 失败插回队首。
28. `src/views/workbench/components/UiRequestDialog.vue:19` — watch 缺 `immediate: true`，挂载时队列头已是 notify/open_url 请求时**永不应答并卡死整个 UI 请求队列**（阻塞后续 select/confirm）。
29. `src/views/workbench/components/TerminalView.vue:52` — async onMounted 与卸载竞态：动态 import 期间卸载则 unmount 全部空跑，恢复后 xterm/监听/PTY 进程全泄漏（孤儿终端进程）→ disposed 标志逐段检查。
30. `src/views/workbench/components/MessageMarkdown.vue:37` — AI 输出链接无 `target=_blank`/`rel`，点击在 Tauri webview 内同窗导航（应用被替换、会话丢失）→ sanitize 后补 hook 或 click 委托走 `openExternalUrl`。
31. `MessageMarkdown.vue:13` — 防抖 timer 未在卸载时清理，卸载后仍触发 markdown 全量渲染。
32. `src/views/workbench/components/RecycleBinDrawer.vue:50` — `purgeExpired`/彻底删除三处调用无错误处理，失败 unhandled rejection 且按钮无反馈。

### 设置中心
33. `src/views/settings/components/ModelsPanel.vue:808` — 「设为默认」`el-radio` 缺 `value` prop（已对照 EP 2.14.5 源码），选中态**永远不显示**。
34. `ModelsPanel.vue:217` — 表格编辑的 contextWindow/maxTokens 写进 localStorage 档案而非 `draft.models`：新建供应商时写入孤儿键（保存后立刻回显 0），已有供应商时 UI 与 models.yml 长期不一致（omp 读到旧值）。
35. `ModelsPanel.vue:508` — 目录静默刷新（30 分钟 TTL）整体覆盖用户手工编辑的模型档案，无声数据丢失 → 只回填缺失/默认值字段。
36. `src/views/settings/components/OmpConfigPanel.vue:185` — raw 编辑器持旧快照：浏览器保存后（文件=v2），基于 v1 的 raw 再保存会**回滚并丢弃浏览器改动** → 浏览器保存后刷新 rawDraft。
37. `src/views/settings/components/PluginsPanel.vue:540` — 对话框 Enter 提交无 busy 防重入，可并发 spawn 多条安装命令（写超时 300s 窗口，npm 并发写同目录可损坏）→ 入口判 busy。
38. `PluginsPanel.vue:518` — 市场 homepage 未校验 scheme 直接渲染为可点击链接，绕过项目自身的 `open_url` 白名单 → 校验 http(s) 并改走 `openExternalUrl`。
39. `src/views/settings/components/SubagentsPanel.vue:45` — project 作用域子代理显示编辑/删除按钮，但后端只写/只删用户目录：编辑静默失效（被 project 原版遮蔽）、删除必报错 → `fileBacked` 收窄为 `source === 'user'`。
40. `src/views/settings/components/AutoSwitchPanel.vue:103` — schedule 规则保存不校验：weekdays 可清空、time 可为 null，规则静默永不触发 → 保存前校验。
41. `src/views/settings/components/McpPanel.vue:108` — 项目作用域同名服务器遮蔽新建项：toast「保存成功」但刷新后列表不可见 → 保存前查同名提示。

### 桌宠与外壳
42. `src/services/omp/pet-cache.ts:23` — blob URL 创建后永不 revoke，每次切换/重载宠物累积泄漏精灵图（常驻窗口无上界）。
43. `src/layouts/WorkbenchSidebar.vue:607` — `AboutDialog` 重复挂载（569 行 v-if 版 + 607 行常驻版），打开「关于」渲染两个弹窗 → 删 607 行残留。
44. `src/App.vue:22` — overlay 取消按钮误用 `common.exit` 词条，所有确认/输入对话框的取消键显示「**退出**」→ 改 `common.cancel`。

### 基础设施与构建
45. `src-tauri/capabilities/default.json:5` — `windows` 数组漏 `float-panel`：该窗口全部事件订阅被 ACL 拒绝（配额不实时刷新、球离开自动收起失效）。
46. `src/styles/float.css:11` — class 名与 main.ts 注入不一致（`omp-floatball` vs `omp-float-ball`），文件自带的尺寸锁与鼠标穿透层**从未生效**。
47. `src/styles/pet.css:8` — 全局选择器（`html, body, #app` 的 overflow/flex 居中）未按注释约定加 `.omp-desktop-pet` 作用域，污染所有窗口。
48. `pet.css:18` — hit-test 背景被 reset.scss 的 `!important` 压制，从未生效（漏加 `!important`）。
49. `scripts/publish-gitee-release.mjs:119` — 资产自动选取只看 mtime 不校验版本：忘重新构建会把**旧版安装包挂上新 release**（发布事故级）→ 校验文件名含版本号。
50. `src-tauri/tauri.conf.json:24` — CSP 为 `null`，安全层完全关闭；应用渲染模型输出与外部内容，配合 assetProtocol `$HOME/**` 风险放大 → 至少配置基础 CSP。
51. `package.json:11` — `typecheck` 对 solution-style 根配置（`files: []` + references）运行 `vue-tsc --noEmit`，**零文件受检**，`pnpm check` 的类型闸门空转 → 改 `vue-tsc -b`。

### 共享组件与 composables
52. `src/composables/lib/useDateShortcuts.ts:8` — 引用不存在的模块 `../../components/MyUI/locale`（该目录只剩 index/overlay/overlay-labels），且全仓无人引用此 composable——迁移遗留死文件兼编译隐患（因 #51 才未暴露）。
53. `src/composables/useTableDrag.ts:37` — 表体列同步的 `insertBefore` 对「向右拖」参照格错位（先移除使参照左移一位），拖列后表头表体错列 → 按方向分支取 `nextSibling`。

---

## 三、P2（110 条，精简清单）

### Rust（25）
- `info.rs:28` — `omp --version` 无超时（挂死则设置页永久转圈）
- `capabilities.rs:1017` — `set_mcp_enabled` 重复读盘 + TOCTOU（两次读之间并发保存会被旧 node 覆盖）
- `capabilities.rs:1165` — `save_skill` 未拒绝 `..`，可把 SKILL.md 写到 skills 目录外
- `models.rs:174` — `as_u64` 解析失败静默归 0，保存时该键被删（手写 `128k` 丢数据）
- `apps.rs:43` — Unix 下 `spawn_detached` 不回收子进程产生僵尸（Windows 无影响）
- `capabilities.rs:116` 等 — `agent_dir`/`home_dir` 三处重复实现且语义分歧 → 抽公共模块
- `pty.rs:79` — `pty_start` 同 agent_start 的 check-then-act 竞态（窗口较小）
- `pty.rs:205` — `pty_input` 持注册表锁跨阻塞 PTY 写（粘贴大段文本 + 前台程序不读时连坐）
- `omp_config.rs:462` — 超时 kill 不 wait 不树杀（`omp_env.rs:163` 同型）
- `agent.rs:289` — `agent_stop` 对可能已退出 PID 直接 `taskkill /F /T`，PID 复用误杀风险（存疑）
- `omp_env.rs:331` — 更新输出 `read_to_string` 遇 GBK 整段丢失（应 `from_utf8_lossy`）
- `system.rs:198` — 非 Windows 分支缺 `ManagerExt` 导入，跨平台编译必失败（潜伏）
- `sessions.rs:303` — `delete_sessions` 把「请求过但未删成功」的文件也从索引清除
- `agent.rs:181` — `excluded_tools` 全部勾掉时不下发 `--tools`，全禁用反转变全启用
- `agent.rs:191` — 日志原样输出 proxy URL（可能带内嵌凭据）
- `agent.rs:61` — `omp-log` emit 不裁剪，前端 stderrText 无限累积
- `app_update.rs:82` — 下载非原子（无 .part 临时文件、无大小上限、并发双写损坏）
- `tray.rs:68` — `build_menu` 六处 `expect` 在配额刷新热路径，失败即崩应用
- `lib.rs:53` + `tray.rs:41` — `broadcast_quota` 每轮触发两次托盘重建
- `float.rs:61` — 面板贴球右侧回落分支物理/逻辑像素混算（缩放≠100% 时重叠约 25px）
- `quota.rs:31` — `http_client()` 构建失败 `unwrap_or_default()` 静默丢失 15s 超时
- `plugins.rs:251` — reader 线程 join 无超时，孙进程持管道时命令永久挂起（存疑）
- `usage.rs:392` — `first_date` 被空日期桶污染为 `""`
- `float.rs:83` / `pet.rs:88` — 悬浮球/桌宠开关 check-then-create 竞态
- `usage.rs:338` — 全局缓存 Mutex 在整个磁盘扫描期间持有（并发请求完全串行）

### 前端服务与 RPC（14）
- `rpc-client.ts:217` — `sendAgentInput` 写失败时 pending 滞留至超时
- `transcript.ts:610` — 三层嵌套三元（规则明令禁止）
- `api/omp/types.ts:12,529` — `RpcResponseFrame`/`OmpMessagesPage` 死类型
- `api/omp/commands.ts:41` — `cliFlags` 死参数（Rust 侧永远收不到值，功能未接线）
- `transcript.ts:179` — `setApproval` 被列入静默自动确认清单，若承载审批语义则跳过用户确认（存疑，需对照 omp 协议）
- `api/omp/mock.ts:567` — `pty_resize` 与 `pty_stop` 共用 fallthrough，dev 预览下 resize 后终端停止回显
- `turn-stats.ts:51` — usage 为 NaN 时穿透过滤污染整轮汇总（上游已过滤，防御性）
- `context-fill.ts:20` — 自算占比分支在现有调用方下不可达（死分支 + 注释漂移）
- `auto-switch.ts:143` — `stopAutoSwitchEngine` 死导出；`session-registry.ts:57` — `unbindTaskSession` 死导出
- `auto-switch.ts:89` — quotaDrain 触发循环两处逐字符重复
- `context-guard.ts:89` — `handoffSession` 缺 `compactSession` 那样的重入护栏（存疑）
- `terminal-font.ts:37` — 字体探测对「候选即默认 monospace」误判未安装（Consolas）
- `markdown.ts:60` — 模型输出中的远程图片被无条件自动加载（隐私面，存疑）
- `logger.ts`（见 P1-21 关联）— 并发排水循环的重复/丢失

### 状态 / 路由 / 配置 / 工具（19）
- `api/index.ts` — 整个 axios 实例与两套拦截器是死代码（Web 模板残留）
- `staticRouter.ts:166` — `/cases/unified-ui` 死映射（目标文件不存在）
- `routers/index.ts:29` — `toLocaleLowerCase()` 误用（应为 `toLowerCase()`）
- `staticRouter.ts:117` — `/desktop-pet` 小窗不在免登录白名单（与 float-ball/panel 不一致）
- `auth.ts:107` — `localStorage.removeItem('myui-keepAlive')` 无效死代码
- `stores/interface/index.ts:25` — `AuthState` 接口与实际 state 漂移 3 个字段
- `omp-projects.ts:199,240` — `listSessions(1000)` 魔数，超量会话静默漏删/漏归档
- `app-update.ts:124` — `check()` 把 ready 态打回 prompt，已下载安装包被「遗忘」
- `routers/index.ts:67` — `to.name` 可为 undefined 仍强转 string
- `utils/usage.ts:73` — `parseDayKey` 依赖 Date 溢出回卷，非法日期不返回 null
- `utils/version.ts:175` — `stopVersionCheck` 死代码且与 `checkVersion` 有竞态
- `utils/kline-option.ts:39` — `volumes` 死变量
- `utils/echarts-geo.ts:3` — 头注释失实 + PieChart 重复注册（误导后续瘦身会弄坏用量环图）
- `utils/kline.ts:176` — `alignToKLine` 参数类型无效交集，逼出调用方 5 处双重断言
- `utils/format.ts:46` — `formatCost` 不判 NaN，输出 "NaNmin"
- `utils/index.ts:1` — `sha256` 零调用死代码且注释名不副实
- `utils/usage.ts:223` — `pivot` 三层嵌套三元
- `utils/usage.ts:179` — `providerLabel` 前缀匹配按顺序取首命中易误标（存疑）
- `utils/kline-option.ts:148` — 子图分隔线 `x2: 2000` 固定像素，超宽窗口画不到右缘（存疑）

### 工作台 UI（11）
- `workbench/index.vue:131` — `summarizeTools` 每工具帧全量重算，同帧最多 3 次重复聚合 → 提共享 computed
- `ComposerBar.vue:701` — 静态 inline style 与类样式宽度冲突（170 vs 160）
- `composer-extras.ts:62` — 硬编码中文错误文案直接透出（英文界面显示中文）
- `workbench/index.vue:583` — `openHistoryTask` 死代码（连带无用类型导入）
- `composer-extras.ts:112` — `attach()` 缺错误处理，对话框失败成 unhandled rejection
- `workbench/index.vue:175` — `greeting` 依赖非响应式时间跨时段不刷新（存疑）
- `TranscriptPane.vue:213` — `renameSession` RPC 失败被吞仍 toast「已保存」
- `TranscriptPane.vue:27` — 切会话时 pinned/面板开关等实例状态残留（父组件未加 `:key`）
- `ToolCard.vue:131` — `formatMs` 四舍五入可产生 "1m60s"
- `UiRequestDialog.vue:25` — 7 处 `void respondUi` 无 catch
- `TerminalDock.vue:59` — 拖拽调高的 window 监听器无卸载兜底清理

### 设置中心（15）
- `settings/index.vue:540` 起 — 15 处 `activeKey == 'xxx'` 宽松相等（与 334 行 `===` 风格割裂）
- `settings/index.vue:200` — `detecting`/`previewMode` 死变量
- `OmpConfigPanel.vue:171` — 表单保存后不刷新嵌入浏览器（显示陈旧值）
- `OmpConfigBrowser.vue:168` — redacted 条目「清空重置」按钮实际无效（`''` 与原值相等永不进补丁）
- `OmpConfigPanel.vue:146` — 表单/raw/浏览器三条写路径无互斥，交错保存互相覆盖
- `PluginsPanel.vue:484` — 市场下拉竞发无时序保护，可能显示错误市场的列表
- `ModelsPanel.vue:495` — 供应商密钥经 store 整体落 localStorage（关联 P1-23）
- `OmpConfigBrowser.vue:96` — 错误细节硬编码英文（"not an array"）
- `settings/index.vue:436` — 代理地址无格式校验
- `McpPanel.vue:104` — env 行格式非法被静默丢弃（用户以为 API Key 已保存）
- `McpPanel.vue:112` — args 按空白切分，无法表达含空格参数（Windows 路径常见）
- `SkillsPanel.vue:73` — 同名 project 技能遮蔽新建项（同 P1-41 机理）
- `HooksPanel.vue:58` — 新建钩子默认内容硬编码中文
- `CommandsPanel.vue:65` — 同名覆盖已有命令/钩子/工具无确认（不可撤销）
- `PromptsPanel.vue:38` — 空白话术条目可添加并持久化

### 桌宠 / 悬浮窗 / 外壳（8）
- `desktop-pet/index.vue:149` — `startDragging()` 缺 `.catch`（unhandled rejection）
- `desktop-pet/index.vue:180` — onMounted 中 `await listenChannel` 无保护，监听失败中断整个初始化
- `desktop-pet/index.vue:110` — `loadPet` 无并发防护，旧重试循环可能覆盖新选择（存疑）
- `float-panel/index.vue:127` — 面板整面硬编码中文（供应商/套餐/已固定/重置）
- `float-ball/index.vue:143` — title 硬编码中文（desktop-pet:205 同类）
- `float-panel/index.vue:150` — 模板直调 Tauri 命令无错误处理（desktop-pet:175 同类）
- `AppShell.vue` 家族 — 整套后台布局（约 15 文件）无任何路由引用成死代码（含未清理的拖拽监听）
- `WorkbenchSidebar.vue:412` — 快捷角标硬编码 `Ctrl+N/K`，Mac 实际是 Cmd

### 用量 / 宠物（8）
- `petdex.ts:26` — fetch 无超时/中止；空清单被当成功缓存；条目字段不校验
- `PetBrowser.vue:96` — `spritesheetUrl` 无 scheme/来源校验即用作背景图与下载源
- `PetBrowser.vue:79` — 清单未加载时 `importPet` 必然失败且提示误导
- `UsagePanel.vue:81` — 清空自定义日期区间后过滤仍沿用旧区间（UI 与实际不一致）
- `UsageDonut.vue:30` — tooltip formatter 未转义 name，存在 HTML 注入面（存疑 self-XSS）
- `pet-bridge.ts:27` — 1s 定时器无停止入口，桌宠禁用后仍常驻运行
- `UsageHeatmap.vue:101` — `today` 固化，跨零点后新一天误标「未来」（存疑）
- `PetBrowser.vue:88` — `openSite` 预览模式 no-op、失败静默吞掉

### 构建 / 样式 / 杂项（10）
- `tauri.conf.json:27` — assetProtocol `$HOME/**` 过宽（可读 `.ssh`、凭据等全部用户文件，后三项冗余）
- `element-theme.scss:17` — EP 主色色阶 hue 硬编码 180，主题色切换时色阶不跟随
- `tsconfig.node.json:23` — include 漏 vitest.config.ts，从未被类型检查
- `scripts/version-sync.mjs:27` — version 正则未锚定 `[package]` 段，依赖布局巧合
- `directives/modules/auth.ts:17` — 直接 `removeChild` 脱离 Vue 管理，重渲染 patch 异常风险；无 `updated` 钩子
- `scripts/tmp-grep-flags.mjs` — 自述「用完即删」的临时脚本滞留仓库
- `design/icons/sample-official.ps1:3` — 硬编码一次性会话缓存绝对路径，不可复用
- `grid-utils.ts:36` — span 与 xs 并用时生成两个冲突 class，xs 覆盖失效（潜在）
- `ECharts/index.vue:141` — `defineExpose({ chartInstance })` 是 null 快照恒不可用（当前无消费方）
- `languages/type.ts:166` — `I18nMessageSchema` 与实际词条漂移且无消费方（无 `satisfies` 强制）

---

## 四、修复优先级建议

1. **第一批（安全 + 冻结）**：P0-1、P0-2、P1-13、P1-14（app_update http/任意路径执行）、P1-50（CSP）、P1-45、P1-6/P1-1（主线程冻结族）。
2. **第二批（数据丢失）**：P1-12（配置原子写）、P1-34/35（模型档案丢失）、P1-36（raw 回滚）、P1-25/26/27（消息丢失）、P1-49（发布资产版本校验）。
3. **第三批（高频功能 bug）**：P0-3、P1-43/44（UI 文案/双弹窗）、P1-16/17/18（RPC 层）、P1-22（深链）、P1-28（UI 请求队列卡死）、P1-33。
4. **第四批**：其余 P1 与按模块清理 P2（死代码清理可合并为一次专项）。

## 附录：复核与误报记录

- 3 条 P0 与全部「高影响」P1 已由主审逐行核对源码（capabilities.rs 1115-1126、omp_bin.rs 全文、terminalThemes.ts 129-167、App.vue 22、WorkbenchSidebar.vue 569/607、main.ts 57、tsconfig.json、capabilities/default.json）。
- **误报剔除 1 条**：有子代理报告「en.ts 缺 11 个 omp.* 词条」——经 findstr 全量核验，11 个键在 en.ts 中全部存在，且 i18n parity 测试通过，判定误报。
- **去重 2 条**：`pet-cache.ts` blob 泄漏与 `app-update.ts:158` 被两个模块的子代理重复上报，各计一次。
- 测试信号：审查期间 `pnpm test` exit 0——上述问题均为测试未覆盖的路径（IPC 并发、错误分支、Rust 侧生命周期）。
