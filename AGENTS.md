# ompDesktop 项目说明（Agent 上下文）

## 外部参考

- **omp 底层能力文档（中文，权威）**：https://aieguu.github.io/omp-docs-cn/guide/overview
  — 约 50 页：会话/压缩/记忆、模式、能力（LSP/调试/审查/提交/安全扫描/浏览器）、
  定制（上下文文件/技能/hook/插件）、接口（RPC/SDK/ACP）与 CLI/审批参考。
  评估「omp 还有什么能力能吸收进 GUI」时先查此站；落地前对照内嵌版本实测。
- **ZCode 桌面版（反编译参考）**：`%PROGRAMFILES%\ZCode\resources\`
  — `app.asar`（渲染层 UI 源码，`npx asar extract` 可解包）、
  `app.asar.unpacked/node_modules`（原生模块）、`glm/packages/*`（官方插件）、`config/`。
  用途：对话流 / 工具调用行 / 输入区的视觉与交互参考。

## 项目要点

- Tauri v2 + Vue 3 + Element Plus（MyUI 封装，npm 包 `myui`）桌面壳，内嵌
  `omp --mode rpc`（v18.x，随更新通道漂移）。
- RPC 帧形态与官方文档有差异：契约以 `src/services/omp/transcript.ts` 的宽容解析
  （`str/num/bool/sub/list`）为准。
- i18n：`src/languages/modules/{zh,en}.ts` 双语同步（有 parity 测试）。
- 设计 token：`src/styles/tokens.scss`（`--bg-* / --text-* / --accent`）；
  SCSS 常量在 `_variables.scss`（`$space-* / $fs-* / $radius-*` 全局注入）。
- **MyUI 样式必须在 `src/main.ts` 显式 `import 'myui/styles'`**：包 JS 不内联引 CSS，
  漏引时 `.my-icon` / `.my-result-state` 全丢，SVG 图标被拉伸成巨大色块。
- 版本号唯一来源 `src-tauri/Cargo.toml`；Cargo 缓存 `CARGO_HOME=G:/Rust/cargo_cache`，
  target-dir 由 `G:/Rust/cargo_cache/config.toml` 指向 `G:/Rust/cargo_target`。
- **建议 omp 版本（桌面端适配的 omp 下限）**：后台值在仓库根目录
  `omp-recommended.json`（`{"recommendedOmpVersion":"18.14.0"}`），改完 push 到 Gitee
  `main` 即对全体已装机用户生效，不必发版；拉取与兜底在
  `src/services/omp/recommended-version.ts`（取不到 / 格式非法 → 回落
  `src/config/ompInstall.ts` 的 `OMP_RECOMMENDED_VERSION` 内置默认值）。
  界面在 `AboutUpdateSection.vue`：当前 omp 低于建议版本时顶部显示黄底提示条。
- 自进化链路（会话扫描 → 候选 → 人工确认 → 写 `AGENTS.evolved.md`）：`docs/agent-evolution.md`。
- **Git 读取纪律**：随桌面端安装到 `~/.omp/agent/skills/omp_dt_git_read_discipline/`
  （内置技能统一 `omp_dt_` 前缀，缺失才写、不覆盖用户修改）。取状态先 `git status --porcelain=v2 --branch`，
  看改动先 `--stat` 再按文件，未跟踪文件用
  `git diff --no-index -- /dev/null <path>`（退出码 1 是正常差异）。
- **开发前设计质疑闸门 / 设计红线单一权威**：`docs/12-design-review.md`
  （命中触发清单必须先停下问，不得直接实现）。
- **测试与脚本禁止写死开发机绝对路径**：真实读写用 `CARGO_MANIFEST_DIR` /
  `os.homedir()` / `temp_dir()` 推导，纯夹具用中性路径；规则与门禁见
  `docs/06-conventions.md` 的「测试与诊断脚本的路径纪律」、`tests/path-portability.test.ts`。
- **远程端（手机/浏览器）跑的是桌面的同一份 `src/`**——改桌面端等于同时改远程端，
  但**平台能力不会自动跟着来**。三条硬约束（详见 `docs/remote-access.md`）：
  1. 共享代码里 `@tauri-apps/*` **只能懒加载**（静态 import 会让远程端拿到
     undefined 的 `invoke`/`convertFileSrc`，静默失效）——门禁
     `tests/remote-web-compat.test.ts`；
  2. 新增 tauri 命令必须在 `src/services/omp/remote-cmd-policy.ts` 显式定档
     （read / write / deny），否则门禁 `tests/remote-cmd-coverage.test.ts` 失败；
  3. 判定「命令层有没有去处」用 `canInvokeCommands()`，判定「是不是桌面 shell」
     用 `isTauriRuntime()`——用错会让远程端整片面板降级成「预览模式」；
  4. 改 `cmd-bridge.ts` 的 `__cmd__` 帧协议时同步改两端（Rust 侧
     `remote::REMOTE_CMD_TAB` 拦截 + `remote-host.ts` 消费），并保持
     **旧桌面端不认新帧 = 静默丢弃**的降级语义（版本握手靠它判定「对面太旧」）。
- 改了共享代码（`src/views` / `src/layouts` / `src/stores` / `src/services` …）后
  **两端都要构建**：`pnpm build` 与 `pnpm build:mobile`（远程端产物在
  `dist-mobile/`，部署到 relay 托管的就是它）。发布时
  `scripts/publish-gitee-release.mjs` 会自动把网页产物打成
  `remote-web-<version>.tar.gz` 上传为 release 附件，relay 面板从同一个
  release 拉取并热切换（见 `deploy/remote-relay/README.md` 的版本管理）。
- **发布 / 打包**：见 `docs/packing.md`（触发词、令牌位置、完整步骤）。执行体在 skill
  `myTools-packageTauri`（`~/.omp/agent/skills/`）：机械步骤由脚本跑、可续跑、构建失败
  自动重试；agent 只负责写暂存区条目与判断失败原因。`/omp-pack` 走完整流程。


<!-- omp-pack:staging-rule -->
## 待发布条目日常积累

完成一个功能 / 修复 / 优化后（与跑测试同属「改完了」的一部分），向
`RELEASE_NOTES_STAGING.md`「待发布条目」追加 `- <emoji> <一句话描述>`
（✨新增 / 🛠️优化 / 🐛修复 / 🔒安全）。纯讨论 / 无代码变更不追加。
打包流程见 `docs/packing.md`；`/omp-pack` 可触发。

## 应用控制接口（模型直接操作应用）

- 模型通过 `app_capabilities` / `app_call` 与 12 个高频 `app_*` 工具操作桌面应用，
  实现位于 `src-tauri/src/app_actions.rs` / `app_domain.rs` / `app_state.rs` / `app_bridge.rs`，
  规范与覆盖矩阵见 `docs/app-control.md` 与 `docs/app-control-matrix.md`。
- **新增界面可操作功能必须同批提供对应动作**，或在 `docs/app-control.md` 的
  「不开放清单」登记理由；界面与动作层调用同一实现，不允许界面成为唯一实现。
- 动作是唯一授权点：参数校验、风险/敏感分级、桌面确认、密钥原生输入、脱敏审计都在
  `app_actions`；应用控制内部命令在远程策略里一律 deny，且只挂桌面普通会话。
- 定时任务 / 项目元数据 / 流程库编目的文件真相在
  `~/.omp/agent/.ompdesktop/state/`，前端 store 不再持久化 localStorage（浏览器预览除外）。

## 真机测试清单

- 自动化覆盖不到的真实桌面链路，完成改动时必须登记到 `docs/manual-qa.json`，再运行
  `pnpm test:manual:sync` 更新 `docs/15-manual-qa.md`。每条记录功能、待测试点、带时区记录时间、
  登记版本与验证历史；同功能和同测试点归并，不重复登记。
- 用户点击提示词管理的「真机测试」后才发起。先读 Markdown，再运行
  `pnpm test:manual -- --json`；以实际运行版本为准，正式版只测登记版本严格小于当前版本的项。
  运行版本与源码的 Cargo 版本不一致时停止；仅 `X.Y.Z-test` 包可测登记版本为 `X.Y.Z` 的项，更高版本仍不可测，
  登记版本本身带 `-test` 不享受同版本放行。记录版本必须与运行版本完整一致，不能省略 `-test` 后缀。
- 只有实际观察并保存证据才能记 `passed`；通过项归档，失败/阻塞项保留。核心回归项在新版本
  通过 `record` 重新激活，普通项不自动复测。清单不替代测试，不得凭代码或旧日志标为通过。
- 发布前运行 `pnpm test:manual` 并报告待测数量；具体规则见 `docs/15-manual-qa.md`。

## 界面改动的验收（改前端前先读）

改 `src/views` / `src/components` / `src/layouts` / `src/styles` 后，先在**浏览器预览**里看：
`pnpm dev:wb`（工作台）或 `pnpm dev`（组件演示页），真实组件跑 `src/api/omp/mock.ts` 的假数据，
启动约 2s、改完 HMR 约 0.3s。**不得用打测试包代替看界面**——打包只证明「装得上」。

只有改 `src-tauri`、`@tauri-apps/*` 调用、PTY、文件读写、安装器/托盘/自启动配置时，
才升级到 `pnpm tauri dev` 或 `pnpm tauri:build:test`。完整选档规则见
`docs/13-ui-iteration-workflow.md`。

## 动态工作流（DAG ↔ 脚本）

- 用户在**工作流中心**（侧栏顶排）可视化编辑并运行；模型直接编排用 `workflow` 工具，
  先加载内置技能 `omp_dt_dynamic_workflows`，脚本契约见插件的 `workflow-authoring`。
  DAG 定义是 JSON，不能直接执行，只有面板会把它编译成脚本。
- 执行链路、目录布局、排障与限制 → `docs/dynamic-workflows.md`。
- 内置技能统一 `omp_dt_` 前缀（`src-tauri/src/builtin_skills.rs`，缺失才写），
  设置 → 技能页有「内置」标注与覆盖/重装说明。

## 导航

- 流程库（可复用任务）：侧栏「流程库」入口，数据与运行链路见 `docs/flow-library.md`
  （技能/命令为真相，流程库只编目；重复提问与工作流进「待确认」，不自动写盘）。
- 动态工作流（DAG 面板 ↔ 脚本引擎）→ `docs/dynamic-workflows.md`（链路、目录、排障）。
- 排查「应用为什么占这么多内存」→ `scripts/perf-tree.ps1`（进程树按子树汇总；
  分类口径与单测在 `src-tauri/src/perf.rs`）。
- 界面弹「内存不足」、窗口白屏 → WebView2 renderer 被 Chromium 判 OOM 杀了：
  取证看 `%LOCALAPPDATA%/com.argustang.ompdesktop/EBWebView/Crashpad/reports/*.dmp`
  （定案字样 `v8_oom.cc:49 V8 javascript OOM` + `v8-oom-memory-allocator-size`；
  转储是二进制，用 `strings` 扫关键词即可）。
- 目录结构 / API 层 / 页面骨架 / 组件规范 → `docs/README.md` 索引。
- 改界面怎么快速看效果 → `docs/13-ui-iteration-workflow.md`（三档：浏览器预览 / tauri dev / 测试包）。

## 通知与弹窗规范（新增提示前先对照）

按内容类型选位置，**同一类信息只能有一种呈现位置**：

1. **更新类 → 左下角常驻卡片**（`src/components/AppUpdateNotice/index.vue`）。
   适用应用自更新、omp CLI 更新、页面构建刷新。不允许出右上角通知；话术统一：
   标题「发现新版本 {version}」、正文「当前 {current}，…」、按钮「忽略 / 更新 / 立即安装并重启」。
2. **需用户关注的异步事件 → 右上角通知**（MyUI `notify`）。
   适用后台子智能体完成、定时任务完成等与版本无关的一次性事件。
   **会话级提醒**（授权、选择 ask/form、计划待确认、回合完成/失败）与桌面操作提示
   统一走 `src/services/omp/session-notice.ts`，按主窗口可见性分流到同一右上角：
   - 主窗口可见 → 应用内右上角 `notify`（阻塞类 `duration: 0` 常驻，完成/失败 8 秒，
     操作提示 3.5 秒）；
   - 主窗口不可见 → 桌面右上角独立窗：操作提示保持点击穿透 3.5 秒（`desktop-activity`），
     会话卡片窗可点击跳转（`desktop-notice`，最多 3 条 + 折叠，常驻至处理）；
     两窗都跟随主窗口所在显示器（含虚拟桌面原点；主窗口最小化时沿用最近记录的显示器）；
   - 同会话同类只留一条；用户正在看的会话且窗口可见时由居中弹窗 / 消息流接管，不再出卡片；
     完成/失败受「完成提醒」开关约束，阻塞类不受开关约束；不持久化。
3. **操作即时反馈 → toast**（MyUI `toast`）。
   成功 = 结果陈述（「已保存」「已导入 {n} 个模型」）；失败 =「动作失败：原因」
   （原因跟在冒号后，不再重复动作名）。
4. **需用户决策 / 输入 → 居中对话框**（`confirmDialog` / `promptDialog` / MyDialog）。

新增任何提示前先归类内容类型再选位置；发现存量提示不符合本规则的，随手迁移。

## 回复正文的输出量（防刷屏）

工具输出（`read` / `grep` / `bash` / 整段文件）**不要原样粘进回复正文**。正文没有
落盘兜底，几百行会把回答整体顶出视野（实测单条正文可达 2 万余字符）；界面侧
「超 3000 字符默认折叠」只是止损。

- 超过约 **50 行 / 3000 字符**一律截断：正文只留「结论 + 关键几行 + 规模（多少行、多少文件）」。
- 指明完整结果在哪：工具卡可展开，或 `TranscriptRawOutput` 落盘路径（输出超 24 行 /
  4000 字节会自动落盘）。
- 定位信息（`文件:行号`）给足，但不贴整段上下文。
- 反例：整文件源码、大段日志、批量命中列表。正例：表格化统计结论。

## Shell 与命令约定（Windows 硬约束）

本机 agent 的 Bash 工具是 **Git Bash**（omp 已用 `shellPath` 指向它），所以
`head/tail/grep/sed/find` 可用；走不通的是**把 CMD/PowerShell 习惯塞进 bash**：

- **路径一律用正斜杠**：`powershell -File C:/.../x.ps1`。`C:\Users\...` 里的反斜杠
  会被 bash 当转义吃掉（实测变成 `C:Usersargus...`）。
- **不要内联 `powershell -Command "..."`**：`$p = ...` 里的 `$p` 先被 bash 展开成空，
  报「无法识别 =Join-Path」。多语句逻辑 Write 成 `.ps1` / `.mjs` 再跑。
- **`.ps1` 文件用纯 ASCII 写**：PowerShell 5.1 按 GBK 读 UTF-8 无 BOM 文件，
  中文注释的字节会吞掉换行，报「意外的标记 ')'」。
- 多行 / 带中文 / 带转义 / 带重定向的命令同样 Write 成 `.mjs` 再 `node` 跑；
  `node -e` 内联失败是**静默的**（返回 0 却零输出）——预期有输出却为空就当失败。
- **禁止用 PowerShell 管道重写文件**（`Get-Content | Set-Content/Out-File`）：
  PS 5.1 按 GBK 误读 UTF-8 无 BOM 文件，回写后中文双重编码乱码 + 注入 BOM + 吞换行。
  已出两次事故（`Cargo.toml` 依赖行被注释、`package.json` description 乱码）。
  改文件只用 Edit/Write 工具；批量替换用 `.mjs` 或 Edit 的 `replace_all`。
- 文件被写坏时：`git show HEAD:<file>` 取原文 + 已知未提交增量，用 **Write 全量重建**
  （不能 `git checkout`，会丢未提交改动），重建后 Read 核对中文段落。
- 跑完诊断主动 `git status` 核对，用 node 脚本清掉自己产生的垃圾文件。

@.omp/AGENTS.evolved.md
