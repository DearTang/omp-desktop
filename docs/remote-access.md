# 远程访问（手机 / 浏览器 → 桌面端）

## 远程开发（桌面 → 服务器）

远程开发与下文手机远控是两条独立链路：手机远控让浏览器操作**本桌面**；
远程开发让**本桌面通过 SSH 操作服务器**。服务器上的项目、模型、审批规则与
会话文件仍归服务器所有，本机只保存主机连接与界面偏好。

- **主机与项目两级管理**：主机（地址、端口、用户、密钥）在「设置 → 远程主机」维护；
  远程项目在工作台的项目菜单里用「新建远程项目」登记（选主机、填服务器目录、选应用
  类型 omp 或 Hermes），之后与项目一起出现在菜单的「远程项目」组，用应用类型图标与
  「（远程）」前缀标识。项目菜单与「新建任务」路由是远程欢迎态的唯一来源——主机、目录、
  应用类型随项目带出，不再有「运行位置」「会话引擎」下拉，主机表单也没有默认工作区。
  - 项目键固定为 `remote:<主机id>:<服务器绝对路径>`，与远端会话列表回传的 cwd 同形
    （登记时经 `remote_path_resolve` 用 `pwd -P` 解析），登记项与它的会话才落在同一个
    侧栏分组。
  - 侧栏远程分组的右键菜单可「移除远程项目」：只删本机登记，不动服务器；移除主机时
    级联清理它的远程项目登记。
- 会话在本机启动 `ssh`，远端执行 `omp --mode rpc-ui`；stdin/stdout 仍是同一套
  NDJSON RPC，不新增 relay 协议。
- 主机只接受 SSH 密钥或 agent，不保存密码，也不保存私钥内容；`StrictHostKeyChecking=yes`，
  所有远端参数逐个按 POSIX shell 转义。
- **首次连接的指纹核对在应用内完成**：探测失败且错误是 `Host key verification failed`
  时，用 `ssh-keyscan` 取服务器公钥、`ssh-keygen -lf` 算 SHA256 并展示；用户点
  「信任并保存」后，只把与确认值一致、且现取到的原始公钥行追加到本机
  `~/.ssh/known_hosts`。已登记的指纹发生变化时一律拒绝（可能是中间人），不覆盖旧记录，
  需要人工核对后删除旧条目。不再要求用户打开终端手敲 ssh。
- **凭据边界**：主机配置（地址、端口、用户名、私钥**路径**、profile）存
  `app_data/remote-hosts.json`，按凭据文件口径收紧权限（Unix 0600）。任何命令返回值、
  日志与远端端都不包含密码、私钥内容或口令；远程命令白名单把 `remote_host_*` 与
  `hermes_*` 全部 deny，手机端读不到这些配置。MyShell 的连接库是加密数据库，应用不读取
  它；导入只支持 `~/.ssh/config`（或用户在 MyShell 侧导出的标准配置）。
- 文件树、`@` 搜索、预览、编辑与只读 Git 都经 `remoteFileScope` 选择文件域，
  **绝不回落到同名本机路径**。编辑用 SHA-256 版本令牌，冲突时必须重新加载或
  明确确认强制覆盖；读取与写入都校验 canonical 路径仍在工作区内。写入依赖远端
  Python3，用目录句柄逐级 `O_NOFOLLOW` 打开并在同目录原子替换；路径组件是符号
  链接或缺少 Python3 时拒绝保存。
  - 远端 Git 的路径口径与本机一致：前端按**仓库根相对路径**请求 diff，后端先
    `git rev-parse --show-toplevel` 切到仓库根再解析——workspace 是仓库子目录
    （如 `packages/app`）时也能命中文件。
  - 远端 status 用 `--untracked-files=all`：默认口径把未跟踪目录折叠成一条
    `?? dir/`，点开是空 diff。
- 每个远端工作区一把租约锁，记录设备、标签与 PID；另一台桌面占用时拒绝启动。
  只有用户明确确认且原 PID 已不活跃时才允许接管。断线中断当前回合，历史保留，
  重连必须手动触发。
  - 锁被占用时**先退避重试**（100→700ms，最多 8 次）：重开会话时旧会话的远端
    清理是异步的，旧锁往往几百毫秒后才消失——立刻报「另一台 ompDesktop 正在
    使用」是假阳性（持有者就是刚关掉的自己）。残留锁（持锁进程已死）不重试，
    只能由用户确认后接管。
  - 取租约走 SSH，**不占用全局启动锁**：否则一个远端网络抖动会连带堵死本机
    所有会话的启动。锁本体由远端 lease guard 串行化，不依赖本机这把锁。
  - 重开远端会话前先等旧进程真的停掉（`stopAndWait`）：旧租约还在时新会话
    取锁会失败。
- 远端会话不读取本机记忆、人格、护栏扩展或项目 MCP 配置；审批以服务器为准。
  内嵌终端、项目统计、工作流与本地会话归档/复制/同步不作用于远端路径。
- Hermes 走独立反向隧道：每次连接重新取得单次 WebSocket ticket，由 Rust
  持有 ticket 并连接远端 loopback gateway，浏览器只连本机随机路径的回环代理。
  ticket 不写盘、不进日志，也不出现在 URL 中。Hermes 审批与澄清通过
  `approval.respond` / `clarify.respond` 回答。
- QQ 与桌面订阅同一 Hermes 会话。QQ 用户正文不通过事件广播，桌面在检测到外部
  输入或回合结束后重新读取服务器转录；事件帧按 `session_id` 过滤，工具调用按
  `tool_id` 关联。Hermes 断线后保留历史，重连重新取 ticket。

应用控制接口（`app_*` 工具）只挂载在桌面端普通会话：定时任务会话、工作流内部会话、
跨项目派生会话、SSH 远端会话和经远程控制发起的会话都不挂载；其内部命令在远程策略里
统一定档为 deny，状态文件与动作桥只服务桌面进程。

远端访问的形态：**桌面端是唯一的执行者**，浏览器只是它的另一个显示器。
浏览器里点「保存模型配置」，真正写盘的是桌面端；浏览器里发消息，真正跑 omp
进程的也是桌面端。

## 拓扑

```text
 浏览器 / 手机 ──wss──> relay（自建，纯管道）──wss──> 桌面端 Rust
      ▲                                                  │
      └──────────── 页面产物（dist-mobile/）◄── relay 托管 ┘
```

- 桌面端**只外拨**，不监听端口（本机在 NAT 后，inbound 不可用）；
- relay 只按房间转发字节，**不解析会话 payload**；
- 链接形态：`https://<host>/r/<roomId>#<key>`，密钥在 fragment 里，因此不进
  relay 与反代的访问日志、Referer；
- **会话内容加密**：`data` 帧的正文与命令载荷是 AES-256-GCM 密文。手机端随机
  生成内容密钥，用桌面端 RSA-2048 公钥以 OAEP-SHA256 封装后经 relay 转交，
  桌面私钥只落本机凭据目录；relay 不接触内容密钥明文，也不解析密文；
- **relay 仍能篡改客户端与元数据**：手机页面由 relay 托管，会话列表、标题、
  路径与控制帧仍是明文。恶意 relay 可替换页面脚本或拒绝服务，因此仍只应部署在
  自己控制的机器上；内容加密不等于对托管页面本身的信任豁免；
- 「刷新二维码」按当前档位续期（`room_refresh` 带 `view_only`）：切到只读再
  刷新，新链接才是只读的。协议 v3 强制要求内容公钥，旧版 relay 会直接拒绝，
  不会回退明文；
- 二次确认：6 位验证码，输错 3 次锁死房间。

### 出站连接走应用代理

relay WebSocket 由 Rust 自己建 TCP（`tokio-tungstenite` 的 `connect_async*`
会直连），所以「设置 → 网络代理」配的代理必须在这里显式套上，否则企业网里
远程控制永远连不上：`proxy::connect_tunnel` 先按代理配置铺一条到
`relay 主机:端口` 的字节流，WebSocket 与 TLS 握手在这条流上完成。

| 代理协议 | 隧道方式 |
|---|---|
| `socks5` / `socks5h` | 直接 SOCKS5 握手，域名交给代理解析 |
| `http` | `CONNECT host:port` 隧道（带账号时附 `Proxy-Authorization`） |
| `https` | 先与代理本体 TLS，再发 `CONNECT`（根证书用 webpki 内置集合，自签 CA 的代理会校验失败） |

- **回环目标永不过代理**（`localhost` / `127.x` / `::1`）：本地自测 relay 不能
  被代理劫走，口径与 `http.rs` 的 NO_PROXY 一致；
- 手机端页面跑在手机浏览器里，走浏览器自己的代理设置，不受这里影响；
- 改完代理不必重启：当前连接断了之后按退避（最长 30 秒）重连时即生效；
- 连接失败的错误文案会带上「经 {协议} 代理 {host}:{port}」，便于区分是代理
  还是 relay 的问题。

### 房间生命周期与墓碑

relay 的房间有**绝对**有效期（默认 8 小时，桌面端可选 1/7/15/30 天），
到期无条件销毁——「手机一直挂着就永不过期」那不叫有效期。桌面端断线时房间
**保留**（只摘设备指针），它重连的 `room_create` 按 deviceId 找回原房间，
roomId 与 key 都不变，手机手里的链接因此不会因一次心跳超时就作废。

但房间被销毁后（到期 / 验证码锁定 / 容量回收）再重建，房间号是会变的：
桌面端 `findRoomByDevice` 找不到已销毁的房间，于是建一间新的。**桌面端自愈
了，手机却攥着旧房间号**——这正是 2026-11 修掉的故障：用户看到「本地连接
还在，远程却失效，必须重新生成连接」。

修法是 relay 侧的墓碑表：`room_create` 的**新建分支**落地时才记
「旧 roomId → 新 roomId」。手机带旧房间号来 hello 时，relay 先查墓碑，
命中且**手里的密钥等于新房间的密钥**才回 `room_moved`（带新房号），
手机换号用原密钥立即重连。

墓碑只在桌面端真的重建后才成立，所以「用户主动关闭远程」的语义完整保留：
那时没有重建、没有墓碑，手机照旧收到 `room_not_found` 并被提示重新扫码。
密钥校验也不因墓碑放松——攻击者伪造房间号拿不到重定向。

## 两类帧

| 通道 | 承载 | 说明 |
|---|---|---|
| `data` 帧（普通 tab） | omp NDJSON 的 AEAD 密文 | 桌面加密、手机解密；relay 原样转发，解析只发生在两端 |
| `data` 帧（保留 tab `__cmd__`） | 命令代理密文 | 同样走 AEAD；Rust 先验签解密，再按真实房间档位执行三档策略 |

保留 tab `__cmd__` 里的载荷是自己的一套小协议（`cmd_request` /
`cmd_response` / `event_subscribe` / `event_push`）。

## 命令代理（泛化）

远程端的 `invokeCommand` 经命令桥发上 `__cmd__` 通道，桌面端 Rust 解密后
**先按 `remote/cmd_policy.rs` 的三档白名单判定**。拒绝直接回 `cmd_response`，
允许才附上 Rust 写定的 `remoteAuthorized` / `remoteLevel` / `remoteViewOnly`
并 emit 给渲染层；渲染层只执行带授权标记的请求，结果经 `remote_cmd_send`
打回手机。TypeScript 策略表保留作展示与契约对照，执行权威在 Rust。

### 三档白名单

| 档 | 含义 | 例子 |
|---|---|---|
| `read` | 只读 | `list_sessions` / `git_status` / `get_usage_stats` |
| `write` | 写与动作（需控制权限） | `agent_start` / `save_omp_config` / `git_commit` |
| `deny` | 永不放行 | `read_image_file` / `export_models_config` / `update_omp` / `git_push` / `remote_*` / `app_restart` |

规则在 `src/services/omp/remote-cmd-policy.ts`。**写类命令必须显式登记**
（`WRITE_EXPLICIT` 表）：默认档是沉默的——新增命令不写任何东西就会自动变成
「拿到控制权限即可远程触发」，而没人知道它存在。`tests/remote-cmd-coverage.test.ts`
扫描 Rust 的 `generate_handler!` 注册表，未登记的命令当场失败。

只读命令有前缀规则兜底（`get_` / `list_` / `read_` / `check_` / `lookup_` /
`probe_` / `query_`），不需要逐个登记。`read_models_config` 显式归 write：
它回显明文 apiKey，只读房间不该看到密钥。

### 幂等：断线重发不会双执行

`reqId` 只在本轮连接内唯一，而断线后调用方会**重发同一条命令**
（`store.ts` 的 `onState` 里 `failAllPendingCmd` 之后界面按失败收尾，用户或
自动逻辑再点一次）。桌面端看到的是两条无关请求——`git_commit` 提交两次、
`agent_start` 起两个 omp 进程。

所以键不由 `reqId` 承担：手机端每次调用随帧发一个 `idemKey`（调用方不给时
退化成「命令 + 参数」的稳定序列化，用户重复点同一个按钮同样命中），桌面端
按「手机身份 + 幂等键」建一张 5 分钟 TTL 的收据表，命中直接回放、不再执行。
手机身份由 relay 在 `hello_ok` 里分配，手机端存 sessionStorage 并在重连时
回传——换身份等于换台设备，断线重发会落进空桶而再次真实执行。

只读档默认不建键（纯查询重放会读到旧值），但 `LONG_CMDS` 表里的长命令例外：
它们不可逆地消耗额度，重复发起就是重复付费。

### 长命令：先回执，后推结果

`omp_commit_generate`（走 LLM，几十秒）、`test_provider_connection` 等命令
同步等待有两个后果：手机切后台被系统杀掉 socket 后界面报失败，而桌面端还在
跑（重试 = 第二次真实执行）；以及 60 秒超时先报一个假超时。

这些命令走 `LONG_CMDS` 表：桌面端立即回 `{pending:true}` 表示「意图已受理」，
跑完把结果经 `event_push` 推到 `remote://cmd:<reqId>` 通道。同幂等键的重复
请求挂到在途那个 Promise 上，不发起第二次执行。

## 事件

- `omp-frame` / `omp-exit`：Rust 已逐帧走 data 通道，远程端把 data 帧
  **反向适配**成桌面事件形状（`{tabId, frame}` / `{tabId, code}`），
  桌面组件的 store 因此完全无感。经事件再推一遍等于同一帧传两次，故不在
  事件订阅白名单里；
- 其余通道（`omp-log` / `remote://status` / `pty-output` …）走 `event_push`。

## 前端形态

远程端跑的是**桌面端同一份代码**：`src/mobile/main.ts` 挂桌面的 router、
layouts、workbench 与设置中心，只多一层鉴权门（链接解析 / 验证码 / 连接横幅）。
通过后桌面 `App.vue` 整体挂载。

因此「远程端 = 桌面端」不是复制界面，而是同一份实现：

- `canInvokeCommands()` 判定「命令层有没有去处」（Tauri 或已装命令桥），
  设置面板的加载/保存/动作类入口用它，不再把远程端误判成浏览器预览；
- `isTauriRuntime()` 保留给**物理绑定桌面**的能力：窗口控制、原生文件
  对话框、浮球 / 桌宠 / 自动启动 / 拖放。

小屏（≤820px）沿用桌面壳层自带的窄视口逻辑：侧栏收成抽屉 + 遮罩。

## 构建与部署

```bash
pnpm build:mobile        # → dist-mobile/（含 version.json，relay 靠它识别版本）
```

部署到 relay 有两条路：

1. **面板热切换**（推荐）：发布脚本把网页产物打成 `remote-web-<version>.tar.gz`
   上传为 Gitee release 附件，relay 面板「检查更新 → 暂存 → 上线」拉取并切换；
2. **手工**：`cp -r dist-mobile/* <PUBLIC_DIR>/current/` 后重启面板不生效——
   静态服务读的是内存里的目录指针，手工替换文件后**刷新页面即可**（同 hash 的
   chunk 有 `immutable` 缓存，换版本必须换构建）。

relay 侧不需要改协议：命令代理与会话帧都走既有 `data` 通道，公告走保留 tab。

## 网页版本管理

远程端网页（`dist-mobile`）与桌面端是两份独立产物、独立发布节奏：桌面端随
安装包升级，网页要单独部署到 relay。`deploy/remote-relay` 因此带了一套
**三段式目录 + 面板热切换**：

```text
<PUBLIC_DIR>/
  current/    在线目录，静态服务只读它
  staging/    待上线（activate 后清空）
  previous/   上一版（回滚用，也兜住「还在下载旧 chunk」的请求）
  active.json 当前版本指针
```

### 面板接口

| 接口 | 作用 |
|---|---|
| `GET /admin/api/web-version` | 当前 / 暂存 / 上一版快照 |
| `POST /admin/api/web-version/check` | 按 `WEB_RELEASE_URL` 查新版（只回地址，不下载） |
| `POST /admin/api/web-version/stage` | 下载并解包到 `staging/`，校验包名与 `version.json` |
| `POST /admin/api/web-version/activate` | 上线，并向在线手机广播「已更新」 |
| `POST /admin/api/web-version/rollback` | 回滚到上一版 |

全部走既有网段白名单 + 口令 + 审计。**下载地址只来自配置**
（`WEB_RELEASE_URL`，须含 `{version}`），不接受请求体里的 URL——否则面板
成了 SSRF 跳板。

### 为什么不用「覆盖 public/」的老办法

1. 无版本记录，出问题不知道线上是哪一版；
2. 不可回滚，覆盖即丢失旧版；
3. 替换期间正在下载旧 chunk 的请求会 404（`assets/*.js` 是 `immutable` 一年，
   旧页面刷新时还会请求旧 hash 的文件）。现在旧版留在 `previous/`，不 404。

### 切换对在线用户的影响

**不重启进程、不断开 WebSocket**，正在进行的会话继续跑。切换后 relay 向所有
在线手机推一条 `__notice__` 帧（`{t:'server_notice', kind:'web-updated',
version}`），远程端在顶部显示「服务端已更新到 x，刷新后生效」+ 刷新按钮，
**不自动刷新**——用户可能正在跑一个几十分钟的 agent 回合。

版本错配（新网页配旧桌面）由「版本一致性」一节的握手硬闸拒绝并明确提示。

### 发布链路

桌面端发版时 `scripts/publish-gitee-release.mjs` 会额外把网页产物打成
`remote-web-<version>.tar.gz` 上传为 release 附件（包内必须带 `version.json`，
且 semver 与发布版本一致，否则拒绝上传）。relay 面板从同一个 release 拉它。

## 两端同步开发的约束

远程端跑的是桌面的**同一份** `src/`。桌面端新增功能时，远程端默认就拿到了
界面——但**平台能力不会自动跟着来**。三条约定：

### 1. 命令类能力：走命令代理，不要直接调 Tauri

远程端的 `invokeCommand` 已经代理到桌面端执行（白名单见
`remote-cmd-policy.ts`）。桌面端新增一个命令后，要做两件事：

1. 在白名单里给它定档（`read` / `write` / `deny`）。**未知命令默认 write**——
   新命令先要控制权限，不会默认放行；
2. 远程端要用的命令，得是**幂等且无副作用**的：代理是「远程端发起、桌面端执行」，
   桌面端并不知道是谁发起的（渲染层执行时只看到一次本地调用）。

### 2. 平台能力：静态 import 是禁区

`@tauri-apps/*` 的**静态** import 会把 Tauri API 打进 Web 产物，而它在浏览器里
没有后端——`invoke` / `convertFileSrc` 都是 undefined，一调就 TypeError，而且
**不报错**（顶多图空白、面板空转）。

规矩：共享代码里 `@tauri-apps/*` 只能出现在懒加载分支（`await import(...)`）
或命令代理（`invokeCommand`）里。这条由 `tests/remote-web-compat.test.ts` 静态
扫描守住，新增违规会当场失败。

### 3. 能力判定：分清「平台」与「命令层」

- `isTauriRuntime()`：**是不是桌面 shell**——窗口控制、原生文件对话框、
  浮球 / 桌宠 / 自动启动 / 拖放这类物理绑定桌面的能力用它；
- `canInvokeCommands()`：**命令层有没有去处**——设置面板的加载 / 保存 / 动作类
  入口用它。用错的后果是远程端被误判成浏览器预览，整片面板降级成「预览模式」。

### 什么时候该问一句

桌面端新增功能时问自己：**这件事在远程端会怎样？**

- 只读数据 → 代理读命令 + 白名单 read 档；
- 写配置 → 代理写命令 + 白名单 write 档；
- 碰本机窗口 / 文件系统 / 硬件 → 远程端给降级提示或隐藏入口（用
  `isTauriRuntime` 门），并在最终说明里记一笔。

## 已知边界

远程端与桌面端共用代码，但有几处**物理上**到不了桌面端，只能降级：

| 能力 | 远程端表现 | 原因 |
|---|---|---|
| 拖拽本地文件进输入框 | 浏览器版只支持图片（base64） | 浏览器拿不到本机文件路径 |
| 会话图片（omp blob 引用） | 经 `read_omp_blob` 取字节渲染 | asset 协议只在 Tauri webview 成立 |
| 悬浮球 / 桌宠 / 自动启动 / 托盘 | 入口禁用或隐藏 | 本机窗口与系统集成 |
| 原生文件对话框（选图、导出到本机） | 隐藏或改为浏览器下载 | 浏览器无本机文件系统 |
| 交互式 PTY 终端 | 可用（PTY 流走事件代理） | 但输入权限等同控制档 |
| 会话同步 / 模型同步（relay 桶） | 禁用（`remote_*` 命令在 DENY） | 那是桌面端的同步开关，远程改它会互相打架 |
| 后台守护引擎（自进化 / 定时任务 / 专家市场） | 只在桌面端跑一份 | 两边各跑一份会重复写盘 |

## 版本一致性（两端握手）

远程端与桌面端跑的是**同一份代码的两份产物**，但发布节奏不同：桌面端随
安装包升级，网页端要单独部署到 relay。错配时的现象是「远程端界面卡住、
每个按钮都超时」，而不是明确报错——所以两端在连接后先握手一次。

### 握手流程

```text
远程端 ── {t:'cmd_handshake', client:'web', version:'1.76.0'} ──> 桌面端
       <── {t:'cmd_hello', hello:{version, capabilities}} ────
```

- **旧桌面端不认识 `cmd_handshake`**（`__cmd__` tab 在它看来是未知会话，
  直接丢弃）→ 远程端 8 秒超时 → 判定「对面太旧」；
- 用**能力集**而不是版本号判定：版本号可能相同但协议已变（开发版、
  灰度版），能力集才是实际可用性的依据；
- 桌面端把远程端自报的版本写进 `RemoteSnapshot.clientVersion`，设置面板
  据此提示「两端版本不一致」；远程端断开时清空（否则面板显示的是上一个
  客户端的版本）。

### 两端各自的处理

| 方向 | 处理 | 理由 |
|---|---|---|
| 远程端 ← 桌面端太旧 | **拒绝连接**，显示「桌面端版本过旧，请升级」 | 挂着界面只会让每个按钮超时；明确报错比慢慢超时好 |
| 桌面端 ← 远程端太旧 | **提示不阻断**（MyAlert warning） | 桌面端这边只能告诉用户该升级了，是否继续由他决定 |

### 相关文件

| 文件 | 作用 |
|---|---|
| `src-tauri/src/remote/protocol.rs` | 线上协议（房间、数据帧、模型/会话包同步） |
| `src-tauri/src/remote/mod.rs` | relay 连接、房间状态、命令帧拦截与转发 |
| `src/services/omp/remote-host.ts` | 桌面端命令执行器（白名单 + 执行 + 回传） |
| `src/services/omp/remote-cmd-policy.ts` | 命令三档白名单 |
| `src/mobile/cmd-bridge.ts` | 远程端命令/事件桥（含版本握手） |
| `src/mobile/views/VersionMismatchView.vue` | 桌面端过旧时的拒绝界面 |
| `src/mobile/main.ts` | 远程端入口（鉴权门 + 桌面应用） |
| `src/api/omp/web-bridge.ts` | 浏览器运行时的命令替身与事件源插槽 |
| `tests/remote-web-compat.test.ts` | 两端同步开发的静态门禁 |
| `tests/remote-cmd-coverage.test.ts` | 白名单覆盖率门禁（新增命令必须定档） |
| `tests/omp-remote-cmd-policy.test.ts` | 白名单三档的分级断言 |

## 图片与会话资源

远程端没有本机文件系统，会话里的图片（omp 的 blob 引用）需要桌面端把字节
读出来：Rust 侧 `read_omp_blob` 只认 hex 文件名且必须落在
`~/.omp/agent/blobs/` 内（canonicalize 后二次校验），远程端拿 base64 拼
data URL。桌面端仍走 asset 协议（`convertFileSrc`）同步可得。

## 会话同步（镜像）

远程端开的会话，桌面端**实时可见**：侧栏多一条绿点会话，点开即看到与手机端
相同的消息流、状态与模型，也能直接操作（发消息 / 切模式 / 停止）。

### 机制

```text
手机 invokeCommand('agent_start', {tabId, cwd, resume})
  → __cmd__ 命令代理 → 桌面 remote-host 执行
  → mirrorRemoteSession()：同 tabId 建 OmpSession(mirrored:true)
     只绑帧监听，不 spawn、不发 negotiate
  → emit remote://session-started → 桌面工作台 push openTasks
```

- **零新增流量、零协议改动**：Rust 本来就把 omp 每帧 `emit_to("main",
  "omp-frame", …)`，桌面此前缺的只是「谁来听」。帧按 tabId 路由，两端天然一致。
- **防双 spawn**：镜像会话进了注册表，桌面侧栏点它走 `openTasks` 命中复用，
  不会再 `--resume` 同一会话文件起第二个 omp 进程（两个进程写同一文件会互踩）。
  手机点桌面已开的会话同样直接挂载（`openTab` 判 `runtime` 非空即 hydrate）。
- **条目不抢焦点**：桌面用户可能正在别的会话干活，只补侧栏条目，不切路由。

### 自动行为归发起端

镜像会话跳过一切**主动下发**的自动动作，由手机/浏览器端负责——两端各挂一份
同一套引擎就是双发：

| 行为 | 桌面镜像 | 发起端（手机/浏览器） |
|---|---|---|
| 自动重试（回合失败） | 不挂 | 生效 |
| 越界兜底压缩 / 切模型压缩 | 跳过 | 生效 |
| 回合结束补拉 get_state / get_session_stats | 跳过 | 生效 |
| todo 变化补拉、config_update 补拉模型 | 跳过 | 生效 |
| ask 自动应答、静默 UI 应答 | 跳过 | 生效 |
| 自动模型切换（配额/定时规则） | 跳过 | 生效 |
| 空闲退出、存活上限回收 | 保活豁免 | 生效 |
| 完成提醒（声音 + 任务栏闪烁） | **生效** | 生效 |
| 运行记录（侧栏红点 / 异常恢复） | **生效** | 生效 |

后两项保留在桌面：那是桌面用户「知道手机那边跑完了 / 跑失败了」的唯一来源。
桌面用户显式发起的动作照常——两端共享同一个 omp 进程的 stdin（omp 逐行排队，
不会乱；切模式/切模型以后写者赢，这是「可操作」的预期代价）。

### 边界

- **配额**：镜像数与本地会话同额度（`liveSessionLimit`，默认 4）。超限时手机
  照常可用（进程是它的），桌面不同步，仅记 warn。
- **历史会话恢复**：手机点未运行的会话走 `session_open` → 桌面路由 resume，
  与镜像正交；resume 会 fork 出新文件 id，桌面的 taskId 随之迁移（与
  `adoptSessionFileId` 同一批 rekey 动作）。
- **相关文件**：`src/services/omp/remote-mirror.ts`（工厂）、
  `OmpSession.attach()` / `mirrored`（rpc-client）、`remote-host.ts` 的
  `agent_start` 拦截、`workbench/index.vue` 的 `remote://session-started` 监听。

## 侧栏状态同步（两端看到同一张表）

远程端跑的是 relay 域名下的**另一份页面**：它有自己的 `localStorage`，而桌面侧栏
的顺序、归档、置顶、改名、运行态全部读桌面那份账本。不同步的后果不是报错，是
**两边看到两张不同的表**（2026-11-03 线上故障：桌面 43 条 / 远程 186 条，两个
项目组上下颠倒，运行中的会话在手机上全是灰点）。

### 同步什么

桌面端每轮（2 秒）把两样东西随 `index` 帧推下来：

1. **每条会话的 `pinned` 与 `runState`**：`runState` 是桌面 `visibleRunState` 的
   结果（running / failed / done / stopped），含「看过的失败不再挂红」与持久化
   运行记录回落。远程端没有桌面那份注册表与运行记录，只有桌面算得好。
2. **`SidebarSnapshot`（侧栏账本）**：`activeWorkspace`（当前工作区置顶）、
   `projectOrder`（项目拖拽序）、`pinnedSessionIds`、`archivedSessionIds`、
   `archivedProjectPaths`、`sessionNames`、`handledFailures`（失败水位线）。

远程端 `applyIndex` 收到后写进**桌面侧栏组件已经在读的那几个 store**
（`omp-projects` / `omp-settings`）与注册表回落源，所以侧栏的排序、归档过滤、
置顶、改名逻辑一行都没改，两边自然同源。

### 不同步什么

- **侧栏视图模式**（按项目 / 时间 / 标签）、**分组折叠态**、侧栏宽度：
  本地瞬时偏好，被对面覆盖会让用户「自己的设置莫名变了」。
- **标签视图顺序**（`tagOrder` / `tagProjectOrder`）：与项目视图同一套机制，
  需要时按 `projectOrder` 的先例扩字段即可。

### 兼容

`RemoteTab.pinned` / `runState` 与 `Index.sidebar` 都是**可选字段**
（Rust 侧 `#[serde(default)]` + `skip_serializing_if`）：旧桌面端不发，远程端
按本地默认渲染（即不同步，不是崩溃）；旧远程端收到新帧按缺省忽略。relay 是纯
管道，只认 `tabs`，零改动。协议版本不需要升。

### 相关文件

| 文件 | 作用 |
|---|---|
| `src-tauri/src/remote/protocol.rs` | `RemoteTab.pinned/run_state`、`SidebarSnapshot`、`Index.sidebar` |
| `src/services/omp/remote-index.ts` | `buildSidebarSnapshot` + 轮询里 tabs / 账本一并判重推送 |
| `src/services/omp/session-registry.ts` | `injectRemoteRunStates` + `isTaskAlive` / `displayRunState` 回落 |
| `src/services/omp/session-run-log.ts` | `handledFailuresOf` / `injectHandledFailures` |
| `src/mobile/store.ts` | `applySidebar`：把桌面账本写进远程端 store |
| `src/stores/modules/omp-projects.ts` | `setPinnedSessions` / `setArchivedSessionsById` / `setArchivedProjects` / `setSessionNames` |
| `tests/remote-sidebar-sync.test.ts` | 钉住注入后的顺序 / 归档 / 置顶 / 运行态与桌面一致 |

## 链接 fragment 的处理（为什么扫码后直接进工作台）

远程端复用桌面壳后，路由是 hash 模式（`createWebHashHistory`）。而链接里的
房间密钥恰恰放在 fragment 里（`/r/<room>#<key>`）——vue-router 的
`createCurrentLocation` 会把它当成自己的路由路径，并补一个前导 `/`（路由路径
必须以 `/` 开头）。于是初始路由落在 `/<key>`，静态路由表里没有这一条，直接
落到 `errorRouter` 的 catch-all `/:pathMatch(.*)*`：用户看到桌面壳的 404 页，
而连接其实是通的（2026-11-03 线上故障）。

修法在 `src/mobile/link-fragment.ts`：模块求值时（它必须是 `main.ts` 的第一个
import，抢在路由模块之前）判断 fragment 形状是否是房间密钥（22 位 base64url，
`randomBytes(16).toString('base64url')` 的形状），是就 `replaceState` 抹掉。

- **只认密钥形状**：路由自己的 fragment（`#/workbench`）形状不符，一律不动，
  深链不受影响；
- **密钥不丢**：`initialLinkFragment` 已截下原始值，`parseLink()` 也把它写进
  sessionStorage（刷新免重扫），抹的只是地址栏；
- **附带收益**：密钥不再留在浏览器历史、书签与截图里——这本来就是「密钥只该
  在拿到链接的人手上」的一环。

## 网页产物里的 favicon

手机端构建 `publicDir: false`（仓库根的 public/ 有 1MB 级演示视频与地图 JSON，
不能整份进公网产物），品牌资产由 `vite.mobile.config.ts` 的 `appMarkPlugin`
单独发出：它读仓库唯一的 `public/favicon.svg`，原样 emit 到产物根。

不发的后果不是「没图标」：relay 的 SPA 兜底会把 index.html 当图片返回
（`Content-Type: text/html`），侧栏顶排的应用标识与浏览器标签图标同时裂开。
新增引用 `/` 绝对路径资源时，要么确认它在产物里，要么同样走插件发出。
