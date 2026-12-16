# 打包 / 帮我打包（发布流水线）

> 触发词：**`打包`** / **`帮我打包`**（或任何核心意图为「发布一个版本」的消息）。
> 本文件只在发布时读；日常改动只需向 `RELEASE_NOTES_STAGING.md` 追加一行。

## 执行体在 skill 里

流水线的机械部分由 skill `myTools-packageTauri` 的脚本执行
（`~/.omp/agent/skills/myTools-packageTauri/scripts/package-tauri.mjs`）。
skill 负责探测项目、续跑、构建重试；**agent 负责判断与决策**：写暂存区条目、
读懂失败原因、决定重试还是改代码。

`~/.omp/agent/hooks/pre/omp-pack.ts` 曾是入口壳：把自然语言「打包」改写成命令，
再把执行转交给 skill 脚本。**该文件目前未安装在本机**，`/omp-pack` 因此不可用；
直接跑下面的命令等价。壳里不再有流水线实现。

```bash
node "$SKILL_DIR/scripts/package-tauri.mjs" status --json   # 看状态
node "$SKILL_DIR/scripts/package-tauri.mjs" plan             # 预演
node "$SKILL_DIR/scripts/package-tauri.mjs" all              # 完整流水线
```

`/omp-pack`（等价 `/omp-pack --force`）走完整流程；`/omp-pack --dry-run` 只预演。

## 测试包（只构建，不发布）

要一个带 `-test` 版本号的安装包、但不动仓库、也不发到 Gitee 时：

```bash
node "$SKILL_DIR/scripts/package-tauri.mjs" all --test
```

版本号 = 当前版本号 + `-test`（如 `2.2.1` → `2.2.1-test`），经 `tauri --config`
覆盖注入构建进程，**不写回** `Cargo.toml` / `package.json` / `tauri.conf.json` /
`CHANGELOG.md` / 暂存区。不提交、不推送、不打 tag、不发 Release。

构建脚本用 `tauri:build:test`（`src-tauri/tauri.test.conf.json`：产品名
`OMP Desktop Test`、identifier `com.argustang.ompdesktop.test`、安装目录独立，
测试包能与正式版并存）。产物在 `G:/Rust/cargo_target/release/bundle/nsis/`，
文件名带 `-test`。

## 授权范围

用户通过该指令**持久预授权**整条流水线：版本号自动升降、构建、git commit/push、
Gitee 发布。每步开始时先报幕（保持透明）。脚本的每一步都先判「是不是已经做过了」，
做过就跳过，所以失败后原地重跑同一条命令即可接上，不会二次升号、不会重复插小节。

## 前置条件（用户一次性准备）

- **Gitee** 私人令牌（`projects`/release 权限）：
  - 环境变量 `$GITEE_TOKEN`，或
  - 仓库根 `.gitee-token.json`（字段 `access_token`；旧约定 `.gitee-token` 文本文件仍兼容）。
- **GitHub** 访问令牌（镜像推送 / Release / API 用）：
  - 环境变量 `$GITHUB_TOKEN`（或 `$GH_TOKEN`），或仓库根 `.github-token.json`
    （纯文本令牌，或 `access_token` 字段），旧约定 `.github-token` 文本文件仍兼容。
  - 权限：经典令牌需要 `repo` + `workflow`（`workflow` 只在要推送
    `.github/workflows/` 时必需）；细粒度令牌需要 `Contents: read and write`
    与 `Workflows: write`。
- 远端：`origin` = `gitee.com/argustang/omp-desktop`（发布主平台）；
  `github` = `github.com/DearTang/omp-desktop`（公开镜像，Actions 不计私有额度）。

镜像推送**按令牌门禁**：仓库同时有 `github` 远端、且脚本能取到 GitHub 令牌
（`$GITHUB_TOKEN` / `$GH_TOKEN` / 仓库根 `.github-token.json`）时，`push` 与 `clear`
两步顺带把 `main` 与当版 tag 推到镜像；取不到令牌则跳过并打印原因，不报错。
令牌只用于拼认证头经环境变量交给 git 子进程，不进 argv、不写 `.git/config`、不打印。
镜像推送失败**不阻断**发布（Gitee 是主通道），输出以 `【镜像未同步】` 标出，
修好后重跑 `push` 补齐。

GitHub Release 由 `scripts/publish-github-release.mjs` 负责（同样按令牌门禁）：
Gitee 发布成功、且仓库有 `github` 远端与该脚本时，流水线顺带建同名 tag 的
GitHub Release，附件与 Gitee 对齐（安装包、`remote-web-<版本>.tar.gz`、
`SHA256SUMS`、`SHA256SUMS.sig`）。本地预检与 Gitee 侧同源（版本号精确匹配安装器、
两端 `buildId` 一致、网页包版本一致），签名复用同一把更新私钥。失败**不阻断**
（输出 `【GitHub Release 未发布】`），修好后重跑 `publish` 补齐；脚本幂等：
release 已存在则复用，附件同名同体积跳过、同名不同体积先删再传。

令牌值**绝不**读取、打印、转述或写进 commit；脚本自己从环境变量/文件读。
缺失时**停在该步**问用户如何创建并放置，不要虚构，也不要继续注定失败的推送。

## 发布前真机验收门

发布前运行 `pnpm test:manual`，在交付说明中列出可测、版本限制未测、失败或阻塞数量。
清单默认不阻断发布，但必须显式报告；不得把“尚未测试”写成“测试通过”。

用户点击提示词管理的「真机测试」后，agent 读取 `docs/15-manual-qa.md`，运行
`pnpm test:manual -- --json`，只测试登记版本严格小于实际运行版本的条目；仅 `X.Y.Z-test` 包
可测登记版本为 `X.Y.Z` 的项，更高版本仍不可测，登记版本本身带 `-test` 不享受同版本放行。
运行版本以 `runtime.cargoVersion` 核对源码，记录版本必须与 `runtime.version` 完整一致，不能省略 `-test` 后缀。
通过项归档、失败或阻塞项保留，核心回归项在后续版本复测；详细规则见该文档。
清空 `RELEASE_NOTES_STAGING.md` 不影响 `docs/manual-qa.json` 与 Markdown 清单。

## 流水线（按序）

0. **同步远端** — 先 `git fetch origin --prune --tags`，再检查 `HEAD..origin/main`。
   远端领先就停下：此时发版会产出一个缺别人提交的安装包。脚本**不自动** pull/rebase，
   发布时工作区常有未提交改动，自动合并会直接毁掉它们，需人工
   `git pull --rebase` 后再重跑。
1. **决定版本号**（自动）。主信号 = `RELEASE_NOTES_STAGING.md`「待发布条目」类型：
   含 ✨新增 → **minor**；仅 🛠️/🐛/🔒 → **patch**。当前版本读 `src-tauri/Cargo.toml`。
   - **续跑判定**：暂存区的 `baseline:` 与当前版本号不一致 → 版本号已写过但没走完，
     目标沿用当前版本，不再升号。
   - **发布状态判定**：release 提交、本地 tag、**远端 tag** 三样齐备才算这一版真的
     发出去了。发完的版本再来新条目就是新版本，按条目升号；只有 tag 在本地而远端
     没有（半发布）时，才沿用当前版本把推送补完。只看本地 tag 会把每个新批次都误判
     成续跑，版本号永远升不上去（v1.74.0 踩过）。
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
4. **构建双端前端与安装包** — 发布前必须执行 `pnpm build:web`，一次生成共享
   `BUILD_ID` 的 `dist/` 与 `dist-mobile/`，任一端失败即停止发布。随后按所在平台构建：
   Windows 跑 `pnpm tauri:build`（NSIS；自带前端构建），产物在
   `G:/Rust/cargo_target/release/bundle/nsis/*-setup.exe`；Linux 跑
   `pnpm tauri:build:linux`（deb，自带前端构建），产物在
   `target/release/bundle/deb/*.deb`（实际路径以 `cargo metadata` 为准）。
   Linux 上没有 makensis，构建不出 NSIS——两端产物按渠道区分，见第 6 步。
   动态工作流执行后端位于 `src-tauri/resources/plugins/pi-dynamic-workflows/`，由
   `build.rs` 嵌入二进制，无需单独复制资源或执行 npm install。升级插件时同步更新
   该目录及其运行时依赖（`typebox`、`acorn`），流程见 `docs/dynamic-workflows.md`。
   - **构建是否可跳过**：只有安装器比工作区里最新的一次源码改动还新，才复用已有产物。
     不能拿 `dist/version.json` 比 mtime——它和安装器同一次构建写出，比了恒成立，
     等于永远跳过构建。复用安装器前仍须单独执行 `pnpm build:web`，确保远程端不是旧产物；
     发布脚本会校验两端 `semver` 与 `buildId` 一致。
   - **失败自动重试**：判定为瞬时故障（文件被占用、杀软锁、网络抖动）重试至多 3 次；
     编译错误这类真失败一次就停。Windows 上「拒绝访问 (os error 5)」多为杀软锁住
     NSIS 工具链，删掉 `%LOCALAPPDATA%\tauri\nsis-3.13` 后重跑即可。
5. **提交 + 推送** — release 提交只装 `src-tauri/Cargo.toml`、`package.json`、
   `src-tauri/tauri.conf.json`、`src-tauri/Cargo.lock`、`CHANGELOG.md`、
   `RELEASE_NOTES_STAGING.md` 及对应版本的 release notes 文件（历史版本已统一归档于
   `docs/release-notes/v<版本号>.md`，`scripts/extract-release-notes.mjs` 默认输出到该目录；
   全局 `myTools-packageTauri` 技能若未同步修改，发版时仍会在根目录生成 `.release-notes-<版本号>.md`，
   发完后可随手 `git mv` 归入 `docs/release-notes/`）；**功能代码必须先行单独提交**，
   否则脚本硬拦并列出未提交文件——构建读工作区、tag 只装清单，两者不一致会产出
   「安装包有、仓库没有」的错位版本。commit `release: vX.Y.Z`，push `origin main`，
   打 tag `vX.Y.Z` 一并推送。推送前脚本会再 fetch 一次，远端领先则停下。
   宿主分类器可能拦截默认分支推送 → 请用户授权或让用户自己 push。
   有 `github` 远端与令牌时，同一步顺带同步镜像（见上文「前置条件」）。
6. **发布 Release** — 前置要求发布机配置
   `OMNIDO_SOURCEMAP_URL`（如 `https://<域名>/api/gateway/analytics/collect/sourcemaps`）与
  `OMNIDO_SOURCEMAP_TOKEN`（在 OmniDo「analytics → 应用管理 → SourceMap 上传令牌」自动生成并展示，可点「重新生成上传令牌」轮换；Windows 下脚本优先读进程环境，缺失时回退读取 `HKCU\Environment` 用户级变量，`setx` 写入后旧终端无需重开）；发布脚本会
   先上传该 `buildId` 的 desktop/mobile SourceMap 并在上传失败时阻断 Release。测试包
   `pnpm tauri:build:test` 同样通过统一构建入口产出并上传 SourceMap。
   随后执行 `node scripts/publish-gitee-release.mjs <version> <notes文件>`
   （自动附上本机构建的发布产物，内置网络重试）。报告 release URL；失败如实报告。
   随后按令牌门禁跑 `node scripts/publish-github-release.mjs <version> <notes文件>`
   发同名 GitHub Release（同一批附件与签名清单）；失败不阻断，重跑 `publish` 补齐。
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
     （release 已存在时脚本会复用它并追加附件，不会重建 tag）。补传时脚本会
     取回并验签既有 `SHA256SUMS`，把另一平台的条目合并后重新签名并替换清单；
     因此发布 token 需要能删除同名附件。
7. **清空暂存区** — `RELEASE_NOTES_STAGING.md`：清空「待发布条目」（保留标题与
   baseline 结构），`baseline:` 更新为刚发布的版本。commit + push
   （`chore: clear release staging after vX.Y.Z`）。
   GitHub Actions 门禁在 `.github/workflows/`（与 Gitee Go 的 `.workflow/` 同口径：
   push/PR 跑类型检查 + 四个门禁文件 + 双端构建 + 产物预算，Windows runner 跑 Rust
   单测，每周日四片跑全量前端测试）。
   上一次清空若 commit 成功但 push 失败，重跑 `clear` 会补推那笔提交（暂存区已空
   也照推），不会永久卡在本地。
8. **文档同步** — README 没有更新日志节，不镜像 changelog；确认功能特性描述仍准确。

## 发布签名与完整性

### 更新包：`SHA256SUMS` + ed25519

客户端更新链路（`src-tauri/src/app_update.rs`）在落盘后做两关校验：**清单签名有效**
且**安装包哈希与清单一致**。信任锚是编进二进制的公钥 `src-tauri/update_pubkey.txt`；
私钥只在发布机，不在仓库、不进 CI 日志。

1. 首次准备（只做一次）：

   ```bash
   node scripts/gen-update-key.mjs
   # 把打印出的 base64 写进 src-tauri/update_pubkey.txt，然后提交
   ```

   私钥默认落 `~/.omp-update-key.pem`（0600）。换机器时拷这一份，不要重新生成——
   老客户端只认已内置的那把公钥。

2. 发版时发布脚本自动处理：上传完安装包与网页包后生成
   `SHA256SUMS`（含所有已上传资产）与 `SHA256SUMS.sig`，再上传到同一个 release。
   私钥来源优先级：`$OMP_UPDATE_SIGNING_KEY`（PEM 内容）→
   `$OMP_UPDATE_SIGNING_KEY_FILE`（路径）→ `~/.omp-update-key.pem`。

3. 没有私钥时脚本**不中断发布**，只打印警告：本次 release 缺清单，已装客户端会拒绝
   自动更新（手动下载安装包不受影响）。出现这条警告说明发版不完整，应补齐后重发清单。

4. 校验失败的行为是 fail-closed：删除已下载的临时文件、不返回安装器路径，界面显示
   「更新包哈希与清单不符 / 签名无效」。debug 构建在清单抓取 404 时降级跳过（便于本地
   对旧 release 调试），release 构建没有这个降级。

5. 轮换公钥需要两步同时发：新版客户端内置新公钥 + 发布机换新私钥。只换私钥会让所有
   旧客户端永久拒绝更新。

### Windows 安装包：Authenticode

仓库默认构建**不签名**（没有证书）。有证书时用附加配置合并：

```bash
pnpm tauri build --bundles nsis \
  --config src-tauri/tauri.signing.conf.json
```

把 `src-tauri/tauri.signing.conf.json` 里的 `certificateThumbprint` 换成证书指纹
（`certutil -store My` 或证书管理器里查看）。时间戳服务保证证书过期后签名仍有效。

无证书时不要创建这个配置的变体：Tauri 会因找不到证书直接失败，而不是给出「未签名」
的包。签名是发布机的一次性环境准备，不属于日常打包步骤。

## 日常积累

完成一个功能 / 修复 / 优化后（与跑测试同属「改完了」的一部分），向
`RELEASE_NOTES_STAGING.md`「待发布条目」追加 `- <emoji> <一句话描述>`
（✨新增 / 🛠️优化 / 🐛修复 / 🔒安全）。纯讨论 / 无代码变更不追加。

暂存区为空时，脚本**不代写条目**，只列出 baseline 之后的变更文件与各自的头部注释，
交给当前会话的 agent 按上表格式补写。原因：机器按路径猜 emoji 会猜错，猜错会让版本号
从 patch 虚升 minor，错误内容还会经 CHANGELOG 推到 Gitee，不可逆。

## 注意

- **desktop-only 仅限 Rust 紧急修复**：不改前端、不涉及远程 Web 端时，可跳过双端前端构建，
  但必须由用户明确确认这是 Rust 紧急修复；任何前端、样式、依赖或路由改动都不适用。
  确需跳过时给发布脚本追加 `--desktop-only`，否则缺少 `dist-mobile` 会直接失败。
- 该 tag 的 release 已存在 → 创建会报错，如实报告即可，**不要删除后重建**。
- 本授权**仅**在显式「打包」流程内生效，不外延到其他任务。
