# ompDesktop 项目说明（Agent 上下文）

## 外部参考

- **omp 底层能力文档（中文，权威参考）**：https://aieguu.github.io/omp-docs-cn/guide/overview
  - 约 50 页功能文档：会话/会话树/压缩/记忆、模式（plan/goal/vibe/loop/fast/prewalk）、能力（LSP/调试/审查/提交/安全扫描/浏览器/计算机控制）、定制（上下文文件/技能/模板/TTSR/hook/插件市场）、接口（RPC/SDK/ACP）与参考（CLI/env/secrets/审批/会话格式）。
  - 用途：评估「omp 还有什么能力可以吸收进 GUI」时先查此站；RPC 页的方法/事件清单是对接蓝本。
  - 注意：文档描述最新版 omp，落地前须对照内嵌版本实测（本项目 RPC 帧契约以 `src/services/omp/transcript.ts` 宽容解析为准）。
- **ZCode 桌面版（反编译参考）**：`%PROGRAMFILES%\ZCode\resources\`
  - `app.asar`：Electron 主包（渲染层 UI 源码在内，可用 `npx asar extract` 解包查看）
  - `app.asar.unpacked/node_modules`：原生模块（node-pty、ssh2）
  - `glm/packages/*`：官方插件（browser-use、document-skills、skill-creator、zcode-guide 等）
  - `config/`：默认配置与 provider 定义
  - 用途：对话消息流 / 工具调用行 / 底部输入区的视觉与交互参考（对齐 ZCode transcript 风格）。

## 项目要点

- Tauri v2 + Vue 3 + Element Plus（MyUI 封装，npm 包 `myui`）桌面壳，内嵌 `omp --mode rpc`（v18.x，随 omp 更新通道漂移；实测 18.2.11 支持 get_tree/branch/get_subagents/get_login_providers 等）。
- RPC 帧形态与官方文档有差异，见 `src/services/omp/transcript.ts` 的宽容解析（`str/num/bool/sub/list`）。
- i18n：`src/languages/modules/zh.ts` / `en.ts`，词条需双语同步（有 parity 测试）。
- 设计 token：`src/styles/tokens.scss`（`--bg-* / --text-* / --accent / --success...`），SCSS 常量在 `_variables.scss`（`$space-* / $fs-* / $radius-*` 全局注入）。
- **MyUI 样式必须在 `src/main.ts` 显式 `import 'myui/styles'`**：包 JS 不内联引 CSS，漏引时 `.my-icon` / `.my-result-state` 等样式全丢，SVG 图标会被拉伸成巨大图形（空态 Box 图标变巨幅色块）。
- 打包发布：Gitee 单平台流水线，触发词与完整步骤见下方「打包」节；版本号唯一来源是 `src-tauri/Cargo.toml`。
- Cargo 缓存：`CARGO_HOME=G:/Rust/cargo_cache`；target-dir 由 `G:/Rust/cargo_cache/config.toml` 指向 `G:/Rust/cargo_target`，发布脚本通过 `cargo metadata` 自动跟随。
- 自进化链路（会话扫描 → 候选 → 人工确认 → 写 AGENTS.md）：见 `docs/agent-evolution.md`。

## 通知与弹窗规范（全局规则，新增提示前先对照）

按内容类型选择呈现位置，**同一类信息只能有一种呈现位置**：

1. **更新类 → 左下角常驻卡片**（`src/components/AppUpdateNotice/index.vue`，纵向堆叠容器）。
   适用：应用自更新、omp CLI 更新、页面构建刷新等一切「有新版本」类提示。
   不允许出右上角通知；卡片话术统一：标题「发现新版本 {version}」、正文「当前 {current}，…」、按钮「忽略 / 更新 / 立即安装并重启」。
2. **需要用户关注的异步事件 → 右上角通知**（MyUI `notify` / ElNotification）。
   适用：后台子智能体完成、extension_ui_request 提醒等与版本无关的事件提醒。
3. **操作即时反馈 → toast**（MyUI `toast`，短时自动消失）。
   适用：保存成功、复制成功、校验失败等用户刚触发动作的结果。
   话术：成功 = 结果陈述（「已保存」「已导入 {n} 个模型」）；失败 =「动作失败：原因」（原因跟在冒号后，不再重复动作名）。
4. **需要用户决策 / 提供输入 → 居中对话框**（`confirmDialog` / `promptDialog` / MyDialog）。
   适用：删除确认、业务类型重选、表单输入等阻断性交互。

检查清单：新增任何提示前，先归类内容类型再选位置；发现存量提示不符合本规则的，随手按规则迁移。

## 回复正文的输出量（防止几百行刷屏）

工具输出（`read` / `grep` / `bash` / 整段文件）**不要原样粘进回复正文**。正文没有落盘兜底：几百行会把这条回答整体顶出视野，用户要滚二十屏才看到结论（实测单条正文可达 2 万余字符）。界面侧那个「超 3000 字符默认折叠」只是止损，根子在粘贴习惯。

规矩：

- 超过约 **50 行 / 3000 字符**一律截断，正文只留「结论 + 关键几行 + 规模（多少行、多少文件）」。
- 指明完整结果在哪：工具卡（点开可展开），或 `TranscriptRawOutput` 自动落盘的文件路径。工具输出超 24 行 / 4000 字节本来就会落盘，工具卡里已有路径可点。
- 定位信息（`文件:行号`）给足，但不给整段上下文——要细节用户会自己点开或再问。
- 反例：整文件源码、大段日志、批量搜索命中列表。正例：表格化的统计结论。



## Windows 工具约定（硬约束，防文件损坏）

分层规则与全部已知 CMD 陷阱写在**应用级 AGENTS.md**（`~/.zcode/AGENTS.md` 的「Shell 与命令执行」节），此处只留本项目最要紧的几条：

- Shell 是 **CMD**（`COMSPEC + /d /s /c`）：无 `head/tail/grep/sed`；文本检索用 `findstr` 或 `powershell -NoProfile -Command`（**只读**分析输出可以）。
- **单行简单命令照跑；多行 / 带中文 / 带转义 / 带重定向的命令一律 Write 成 `.mjs` 再 `node` 跑**，别内联拼接（内联必被 CMD 二次解析，`|` 会被当管道、`;` 不是分隔符）。
- `node -e "..."` 内联同样不可靠，**失败是静默的**（返回 0 却零输出）——预期有输出却为空就当失败，改写 `.mjs`。
- **禁止用 PowerShell 管道重写任何文件**（`Get-Content | Set-Content/Out-File` 等）：本机 PowerShell 5.1 按 GBK 误读 UTF-8 无 BOM 文件，回写后中文双重编码乱码 + 注入 BOM + GBK 尾字节吞换行（把下一行并进注释）。已发生两次事故：`src-tauri/Cargo.toml`（依赖行被注释掉、构建失败）与 `package.json`（description 乱码）。
- 改文件只用 **Edit/Write 工具**；确需脚本化批量替换用 `.mjs` 脚本（UTF-8 安全）或 Edit 的 `replace_all`。
- 万一文件已被 PowerShell 写坏：`git show HEAD:<file>` 取原文，结合已知未提交增量用 **Write 全量重建**（不能直接 `git checkout`，会丢未提交改动），重建后 Read 核对中文段落。
- 跑完一轮诊断主动 `git status` 核对，把自己产生的 0 字节垃圾文件清掉（用 node 脚本 `fs.unlinkSync`，别用 `rmdir` 撞花括号）。

## 打包 / 帮我打包（持久发布授权）

当用户发送 **`打包`** 或 **`帮我打包`**（或任何核心意图为"发布一个版本"的消息）时，自主执行整条发布流水线，唯一强制暂停点是更新日志写完后的确认门（步骤 3.5）。用户已通过该指令持久预授权：版本号自动升降、构建、git commit/push、Gitee 发布——但要求在构建/推送前审核**版本号 + 更新内容**。每步开始时先报幕（保持透明），到确认门停下。

### 前置条件（用户一次性准备）

- **Gitee** 私人令牌（`projects`/release 权限）：
  - 环境变量 `$GITEE_TOKEN`，或
  - 仓库根 `.gitee-token.json` 文件（字段 `access_token`；旧约定 `.gitee-token` 文本文件仍兼容）——
    **绝不提交，绝不读取/打印/转述其值，绝不写进对话或 commit 信息**。
- **GitHub** 访问令牌（镜像推送/API 用）：
  - 环境变量 `$GITHUB_TOKEN`，或仓库根 `.github-token.json`（字段 `access_token`，`scopes` 见文件内字段），处理约定同上。
- Git 远端：
  - `origin` = `gitee.com/argustang/omp-desktop`（Gitee Release 发布平台）；
  - `github` = `github.com/DearTang/omp-desktop`（私有镜像仓库，推送 main 保持同步）。
- 两个令牌文件位置即上表，勿在别处新建副本；缺失时**停在该步**问用户，不要继续注定失败的推送。

到发布步骤发现 token 缺失时，**停在该步**，告诉用户如何创建并放置——不要继续执行注定失败的发布，更不要虚构 token。

### 流水线（按序执行）

1. **决定版本号**（自动）。主信号 = `RELEASE_NOTES_STAGING.md`「待发布条目」的类型（含 ✨新增 → **minor**；仅 🛠️/🐛/🔒 → **patch**）。读 `src-tauri/Cargo.toml` 当前 `version`。动手前先说出所选版本 + 一句话理由。
2. **改版本号** — 只改 `src-tauri/Cargo.toml` 的 `version = "..."`（单一来源），然后运行 `pnpm version:sync`（同步 package.json 与 tauri.conf.json；该脚本也可单独运行校验三处一致）。
3. **生成更新日志** — **`RELEASE_NOTES_STAGING.md` 是第一来源**：把「待发布条目」汇总为 `CHANGELOG.md` 新增的版本小节，按 Keep a Changelog 分组（✨→`### Added`、🛠️→`### Changed`、🐛→`### Fixed`、🔒→`### Security`）。
   **格式硬约束**：`CHANGELOG.md` 由「关于」对话框解析（`src/utils/changelog.ts`），标题行必须精确为 `## 版本号 - 日期`（版本**不带 v 前缀**、空格-连字符-空格分隔，如 `## 0.14.0 - 2026-09-19`），小节 `### 标题`，条目以 `- ` 开头；文件原有头部保持不动。
   完整性检查：`git diff --stat <baseline>..HEAD`（baseline = 暂存文件的 `baseline:` 行）——若存在变更文件未被任何暂存条目覆盖，补条目（兜住漏记的改动）。把新小节写入临时 notes 文件供发布脚本使用。
3.5. **⚠️ 确认门 — 到此暂停。** 展示：(a) 所选版本号 + 理由，(b) 新 CHANGELOG 小节全文。**用户确认前不构建 / 不提交 / 不推送 / 不发布。** 用户要改就改完重新展示。确认后步骤 4–8 自动执行。
4. **构建安装包** — 仓库根 `pnpm tauri:build`（仅生成 NSIS；自带前端构建，保证 `__APP_VERSION__` 烤进产物的是新版本号）。首次构建仍可能较久，放后台跑。产物：`G:/Rust/cargo_target/release/bundle/nsis/*-setup.exe`（**发布 NSIS 安装器**；实际路径以 `cargo metadata` 为准）。
5. **提交 + 推送** — stage `src-tauri/Cargo.toml`、`package.json`、`src-tauri/tauri.conf.json`、`CHANGELOG.md`、`RELEASE_NOTES_STAGING.md`（及功能代码），commit `release: vX.Y.Z`，push 到 `origin main`，并打 tag `vX.Y.Z` 一并推送。不提交 `.gitee-token`。宿主分类器可能拦截默认分支推送 → 请用户授权或让其自行执行 push。
6. **发布 Release** — `node scripts/publish-gitee-release.mjs <version> <notes文件>`（自动附上最新 NSIS 安装包，脚本内置网络重试）。报告 release URL。某步失败如实报告。
7. **清空暂存区** — `RELEASE_NOTES_STAGING.md`：清空「待发布条目」（保留标题与 baseline 结构），`baseline:` 更新为刚发布的版本。commit + push（`chore: clear release staging after vX.Y.Z`）。
8. **文档同步** — README 没有更新日志节，不镜像 changelog；确认 README 功能特性描述与新版本一致即可。

### 日常积累（每次改动的收尾步骤）

完成一个功能 / 修复 / 优化后（与跑测试同属"改完了"的一部分），向 `RELEASE_NOTES_STAGING.md`「待发布条目」追加一行 `- <emoji> <一句话描述>`（✨新增 / 🛠️优化 / 🐛修复 / 🔒安全）。纯讨论 / 纯问答无代码变更 → 不追加。

### 注意事项 / 安全

- 该 tag 的 release 在 Gitee 已存在 → 创建会报错，如实报告即可；**不要删除后重建**。
- 本规则**仅**在显式「打包」流程内授权 git commit + push + 公开发布，不外延到其他任务。
- 永远不读取、不打印、不转述 token 值；脚本自行从环境变量/文件读取。
