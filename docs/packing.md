# 打包 / 帮我打包（发布流水线）

> 触发词：**`打包`** / **`帮我打包`**（或任何核心意图为「发布一个版本」的消息）。
> 本文件只在发布时读；日常改动只需向 `RELEASE_NOTES_STAGING.md` 追加一行。

## 执行体在 skill 里

流水线的机械部分由 skill `myTools-packageTauri` 的脚本执行
（`~/.omp/agent/skills/myTools-packageTauri/scripts/package-tauri.mjs`）。
skill 负责探测项目、续跑、构建重试；**agent 负责判断与决策**：写暂存区条目、
读懂失败原因、决定重试还是改代码。

`~/.omp/agent/hooks/pre/omp-pack.ts` 只是入口壳：把自然语言「打包」改写成命令，
并把执行转交给 skill 脚本。壳里不再有流水线实现。

```bash
node "$SKILL_DIR/scripts/package-tauri.mjs" status --json   # 看状态
node "$SKILL_DIR/scripts/package-tauri.mjs" plan             # 预演
node "$SKILL_DIR/scripts/package-tauri.mjs" all              # 完整流水线
```

`/omp-pack`（等价 `/omp-pack --force`）走完整流程；`/omp-pack --dry-run` 只预演。

## 授权范围

用户通过该指令**持久预授权**整条流水线：版本号自动升降、构建、git commit/push、
Gitee 发布。每步开始时先报幕（保持透明）。脚本的每一步都先判「是不是已经做过了」，
做过就跳过，所以失败后原地重跑同一条命令即可接上，不会二次升号、不会重复插小节。

## 前置条件（用户一次性准备）

- **Gitee** 私人令牌（`projects`/release 权限）：
  - 环境变量 `$GITEE_TOKEN`，或
  - 仓库根 `.gitee-token.json`（字段 `access_token`；旧约定 `.gitee-token` 文本文件仍兼容）。
- **GitHub** 访问令牌（镜像推送/API 用）：
  - 环境变量 `$GITHUB_TOKEN`，或仓库根 `.github-token.json`（字段 `access_token`）。
- 远端：`origin` = `gitee.com/argustang/omp-desktop`（发布平台）；
  `github` = `github.com/DearTang/omp-desktop`（私有镜像）。

令牌值**绝不**读取、打印、转述或写进 commit；脚本自己从环境变量/文件读。
缺失时**停在该步**问用户如何创建并放置，不要虚构，也不要继续注定失败的推送。

## 流水线（按序）

1. **决定版本号**（自动）。主信号 = `RELEASE_NOTES_STAGING.md`「待发布条目」类型：
   含 ✨新增 → **minor**；仅 🛠️/🐛/🔒 → **patch**。当前版本读 `src-tauri/Cargo.toml`。
   - **续跑判定**：暂存区的 `baseline:` 记录上次发布到哪个版本。`baseline` 与当前版本
     不一致 → 上次没做完，目标沿用当前版本，不再升号。
2. **改版本号** — 只改 `src-tauri/Cargo.toml` 的 `version`（单一来源），
   然后 `pnpm version:sync`（同步 `package.json` 与 `src-tauri/tauri.conf.json`）。
3. **生成更新日志** — `RELEASE_NOTES_STAGING.md` 是第一来源：汇总成 `CHANGELOG.md`
   新小节，分组映射 ✨→`### Added`、🛠️→`### Changed`、🐛→`### Fixed`、🔒→`### Security`。
   - **格式硬约束**（由 `src/utils/changelog.ts` 解析）：标题行精确为
     `## 版本号 - 日期`（不带 v 前缀）；小节 `### 标题`；条目以 `- ` 开头；
     文件原有头部不动。
   - 小节已存在时只补缺失条目，不插第二个同名小节（解析器取第一个匹配）。
   - 完整性检查：`git diff --stat <baseline>..HEAD`（baseline 取暂存文件的
     `baseline:` 行）——有变更文件未被条目覆盖就补。
4. **构建安装包** — 按所在平台构建：Windows 跑 `pnpm tauri:build`（NSIS；自带前端
   构建，`__APP_VERSION__` 随之烤进产物），产物在
   `G:/Rust/cargo_target/release/bundle/nsis/*-setup.exe`；Linux 跑
   `pnpm tauri:build:linux`（deb，自带前端构建），产物在
   `target/release/bundle/deb/*.deb`（实际路径以 `cargo metadata` 为准）。
   Linux 上没有 makensis，构建不出 NSIS——两端产物按渠道区分，见第 6 步。
   - **失败自动重试**：判定为瞬时故障（文件被占用、杀软锁、网络抖动）重试至多 3 次；
     编译错误这类真失败一次就停。Windows 上「拒绝访问 (os error 5)」多为杀软锁住
     NSIS 工具链，删掉 `%LOCALAPPDATA%\tauri\nsis-3.13` 后重跑即可。
5. **提交 + 推送** — stage `src-tauri/Cargo.toml`、`package.json`、
   `src-tauri/tauri.conf.json`、`CHANGELOG.md`、`RELEASE_NOTES_STAGING.md`（及功能代码），
   commit `release: vX.Y.Z`，push `origin main`，打 tag `vX.Y.Z` 一并推送。
   宿主分类器可能拦截默认分支推送 → 请用户授权或让用户自己 push。
6. **发布 Release** — `node scripts/publish-gitee-release.mjs <version> <notes文件>`
   （自动附上本机构建的发布产物，内置网络重试）。报告 release URL；失败如实报告。
   - **渠道区分**：脚本按扩展名识别产物——`*-setup.exe`（Windows NSIS）或 `*.deb`
     （Linux），省略路径时在 `bundle/nsis` 与 `bundle/deb` 两个目录里按版本号精确
     匹配，本机构建了哪端就走哪端；两端都有候选时要求显式传入路径。
   - 另一平台的产物可后续补传：给同一个 release 追加附件即可（Gitee 附件不支持
     覆盖，「同名且体积一致」会被脚本判定为已上传而跳过）。
   - **两端产物必须挂到同一个 release**：应用更新检查读的是「最新 tag 的
     release 块」，客户端只认**本平台**的附件（Windows 取 `*-setup.exe`、
     Linux 取 `*.deb`）。只发了一端时，另一端会看到「有更新 vX.Y.Z」却找不到
     可安装的包（提示「该版本没有提供安装包」）。补传另一端的产物即可修好：
     `node scripts/publish-gitee-release.mjs <版本> <notes文件> <产物路径>`
     （release 已存在时脚本会复用它并追加附件，不会重建 tag）。
7. **清空暂存区** — `RELEASE_NOTES_STAGING.md`：清空「待发布条目」（保留标题与
   baseline 结构），`baseline:` 更新为刚发布的版本。commit + push
   （`chore: clear release staging after vX.Y.Z`）。
8. **文档同步** — README 没有更新日志节，不镜像 changelog；确认功能特性描述仍准确。

## 日常积累

完成一个功能 / 修复 / 优化后（与跑测试同属「改完了」的一部分），向
`RELEASE_NOTES_STAGING.md`「待发布条目」追加 `- <emoji> <一句话描述>`
（✨新增 / 🛠️优化 / 🐛修复 / 🔒安全）。纯讨论 / 无代码变更不追加。

暂存区为空时，脚本**不代写条目**，只列出 baseline 之后的变更文件与各自的头部注释，
交给当前会话的 agent 按上表格式补写。原因：机器按路径猜 emoji 会猜错，猜错会让版本号
从 patch 虚升 minor，错误内容还会经 CHANGELOG 推到 Gitee，不可逆。

## 注意

- 该 tag 的 release 已存在 → 创建会报错，如实报告即可，**不要删除后重建**。
- 本授权**仅**在显式「打包」流程内生效，不外延到其他任务。
