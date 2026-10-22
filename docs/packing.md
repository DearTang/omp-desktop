# 打包 / 帮我打包（发布流水线）

> 触发词：**`打包`** / **`帮我打包`**（或任何核心意图为「发布一个版本」的消息）。
> 本文件只在发布时读；日常改动只需向 `RELEASE_NOTES_STAGING.md` 追加一行。

## 授权范围

用户通过该指令**持久预授权**整条流水线：版本号自动升降、构建、git commit/push、
Gitee 发布。唯一强制暂停点是步骤 3.5 的确认门——构建/推送前必须让用户审核
**版本号 + 更新内容**。每步开始时先报幕（保持透明），到确认门停下。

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
   动手前先说出所选版本 + 一句话理由。
2. **改版本号** — 只改 `src-tauri/Cargo.toml` 的 `version`（单一来源），
   然后 `pnpm version:sync`（同步 `package.json` 与 `src-tauri/tauri.conf.json`）。
3. **生成更新日志** — `RELEASE_NOTES_STAGING.md` 是第一来源：汇总成 `CHANGELOG.md`
   新小节，分组映射 ✨→`### Added`、🛠️→`### Changed`、🐛→`### Fixed`、🔒→`### Security`。
   - **格式硬约束**（由 `src/utils/changelog.ts` 解析）：标题行精确为
     `## 版本号 - 日期`（不带 v 前缀）；小节 `### 标题`；条目以 `- ` 开头；
     文件原有头部不动。
   - 完整性检查：`git diff --stat <baseline>..HEAD`（baseline 取暂存文件的
     `baseline:` 行）——有变更文件未被条目覆盖就补。
4. **⚠️ 确认门 — 到此暂停。** 展示 (a) 版本号 + 理由，(b) 新 CHANGELOG 小节全文。
   用户确认前不构建 / 不提交 / 不推送 / 不发布；要改就改完重新展示。
5. **构建安装包** — `pnpm tauri:build`（仅 NSIS；自带前端构建，`__APP_VERSION__`
   随之烤进产物）。耗时较长，放后台跑。产物在 `G:/Rust/cargo_target/release/bundle/nsis/*-setup.exe`
   （实际路径以 `cargo metadata` 为准）。
6. **提交 + 推送** — stage `src-tauri/Cargo.toml`、`package.json`、
   `src-tauri/tauri.conf.json`、`CHANGELOG.md`、`RELEASE_NOTES_STAGING.md`（及功能代码），
   commit `release: vX.Y.Z`，push `origin main`，打 tag `vX.Y.Z` 一并推送。
   宿主分类器可能拦截默认分支推送 → 请用户授权或让用户自己 push。
7. **发布 Release** — `node scripts/publish-gitee-release.mjs <version> <notes文件>`
   （自动附上最新 NSIS 安装包，内置网络重试）。报告 release URL；失败如实报告。
8. **清空暂存区** — `RELEASE_NOTES_STAGING.md`：清空「待发布条目」（保留标题与
   baseline 结构），`baseline:` 更新为刚发布的版本。commit + push
   （`chore: clear release staging after vX.Y.Z`）。
9. **文档同步** — README 没有更新日志节，不镜像 changelog；确认功能特性描述仍准确。

## 日常积累

完成一个功能 / 修复 / 优化后（与跑测试同属「改完了」的一部分），向
`RELEASE_NOTES_STAGING.md`「待发布条目」追加 `- <emoji> <一句话描述>`
（✨新增 / 🛠️优化 / 🐛修复 / 🔒安全）。纯讨论 / 无代码变更不追加。

## 注意

- 该 tag 的 release 已存在 → 创建会报错，如实报告即可，**不要删除后重建**。
- 本授权**仅**在显式「打包」流程内生效，不外延到其他任务。
