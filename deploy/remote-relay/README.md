# ompDesktop 远程中转服务

让手机远程查看/操作电脑上正在跑的 omp 会话。桌面端**只外拨、永不开端口**，
本服务是中间那根管子。

## 它做什么 / 不做什么

- **做**：托管手机端页面；校验设备密钥；按房间把 `data` 帧在桌面端与手机之间转发；
  按注册码分组存放共享模型配置与会话包的**密文**；管理面板里做网页版本的热切换
  （暂存 → 上线 → 回滚，不重启、不断会话）。
- **不做**：**不解析任何会话内容**。`data.payload` 是 AES-256-GCM 密文，relay
  只转发密文与连接元数据。手机生成内容密钥，用桌面 RSA 公钥封装后经 relay
  转交，relay 不接触内容密钥明文。
- **仍有的信任边界**：relay 托管手机页面，会话列表、标题、路径与控制帧仍是
  明文；恶意 relay 可替换页面脚本或拒绝服务。因此仍只部署在自己控制的机器上。

房间密钥放在 URL 的 fragment 里（`/r/<roomId>#<key>`），浏览器不会把它随页面请求
发到服务器，因此不进本服务的日志，也不进反代的访问日志。手机端页面脚本读出密钥后，
会在 WebSocket 握手里把它发给本服务做鉴权——所以密钥在本服务进程的内存里。

## 部署

```bash
npm install
```

### 网页版本管理（推荐）

relay 用 `current/` + `staging/` + `previous/` 三段式目录托管网页，切换在管理
面板完成，**不重启进程、不断开在线会话**。首次部署先建好 `current/`：

```bash
pnpm build:mobile                                    # 仓库根目录
mkdir -p deploy/remote-relay/current
cp -r dist-mobile/* deploy/remote-relay/current/
```

之后升级只用在面板点「检查更新 → 暂存 → 上线」，旧版自动进 `previous/` 供回滚。

> 上线前会校验同版本 release 的 `SHA256SUMS` 与 `SHA256SUMS.sig`（公钥在
> `update-pubkey.txt`，与桌面端同一把）：签名无效、哈希不符或没有清单的包一律拒绝。
> 发布机没配签名私钥的版本无法经面板上线，只能手工部署。

> 旧布局（页面直接放 `public/`）仍然可用：没有 `current/` 时按原样托管，
> 但版本管理接口不可用。迁移就是把 `public/*` 挪进 `public/current/`。

生成设备密钥并启动：

```bash
export DEVICE_SECRET="$(node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))")"
export PUBLIC_URL="https://remote.你的域名"   # 必须是手机能打开的地址
npm start
```

`PUBLIC_URL` 一定要配。反代在前面时请求的 `Host` 头是内网名，
直接用会生成手机打不开的链接。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `DEVICE_SECRET` | 无 | 初始注册码。留空 = 关闭注册（已在册的设备照常可用，新设备进不来）。日常新增注册码请用管理面板，迁完这台机器后可以从 `.env` 删掉 |
| `ENROLL_KEYS_FILE` | `./enroll-keys.json` | 注册码表，需要 600 权限 |
| `DEVICES_FILE` | `./devices.json` | 设备表，需要 600 权限 |
| `MODELS_CONFIG_FILE` | `./models-config.json` | 共享模型配置桶表，需要 600 权限（里面是密文，见「共享模型配置」） |
| `SESSION_STORE_DIR` | `./session-packs` | 会话包存储目录（每包一个密文文件 + 每桶一份索引 JSON，见「会话同步」） |
| `SESSION_PACK_TTL_DAYS` | `90` | 会话包保留期（天）。`0` = 不清理，过期清理挂在既有清扫点上 |
| `SESSION_PUSH_PER_MIN` | `600` | 每台设备每分钟可推送的会话分片数。一个 64 MiB 包约 86 片 |
| `ADMIN_PASSWORD_FILE` | 无 | 管理面板口令哈希（scrypt 盐+派生）。留空 = 面板完全关闭。**用文件而不是 `ADMIN_PASSWORD_HASH` 环境变量**：哈希里的 `$` 会被 `sh` 当变量展开（`/bin/sh` 在多数发行版是 dash，双引号也挡不住），展开后哈希成残值，表现为「怎么输口令都是 bad_password」而日志里毫无异常 |
| `ADMIN_ALLOW_CIDR` | `192.168.0.0/16` | 面板来源网段白名单，逗号分隔 CIDR。判定发生在**任何鉴权之前**：不在白名单的请求连 404 都拿不到 |
| `ADMIN_DENY_CIDR` | 空 | 面板来源**黑名单**，逗号分隔 CIDR，**判定优先于白名单**。给反代出口用的：反代（lucky / frp）后面的公网访客在 relay 看来来源恒为反代那台机器的内网 IP，若它落在白名单里，面板等于对外敞开。把该 IP 填进来即可让公网侧一律 404，内网直连不受影响 |
| `TRUST_PROXY` | 关闭 | **前面挂了反代时才设 `1`**。开启后采信反代注入的 `X-Real-IP`/`X-Forwarded-For`（真实客户端 IP 只存在于这两个头里）。默认关闭：这两个头是客户端可控的，开着等于让访客自己填网段白名单。`1` 仅对回环/RFC1918 来源生效；反代本身在公网时用 `any` |
| `LOG_FILE` | `./relay.log` | 管理面板日志页读的就是这个文件。`run.sh` 已把 stdout 重定向过去；用 systemd 时改成 journald 的路径即可 |
| `DEVICE_KEY_TTL_DAYS` | `30` | 设备密钥有效期，到期后桌面端自动重新注册 |
| `PUBLIC_URL` | 请求的 Host 头 | 二维码里链接的域名，手机必须能打开 |
| `PORT` | `8787` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `PUBLIC_DIR` | `./public` | 网页版本根目录。其下 `current/`（在线）、`staging/`（待上线）、`previous/`（回滚用）；没有 `current/` 时按旧布局直接托管该目录 |
| `WEB_RELEASE_URL` | 无 | 网页包下载地址模板，须含 `{version}` 占位符，如 `https://gitee.com/argustang/omp-desktop/releases/download/v{version}/remote-web-{version}.tar.gz`。留空 = 面板的「检查更新」不可用。**只接受配置里的地址，不接受请求体里的 URL**（否则面板成了 SSRF 跳板） |
| `ROOM_TTL_MS` | 8 小时 | 房间的**绝对**存活上限（到点一律销毁，手机挂着也一样） |
| `MAX_ROOMS` | `16` | 最大并发房间数 |
| `ROOM_CREATE_PER_MIN` | `10` | 每条连接每分钟建房次数 |
| `CONNECT_PER_MIN` | `60` | 每 IP 每分钟建连次数 |
| `CODE_ATTEMPT_PER_MIN` | `20` | 每 IP 每分钟验证码尝试次数（跨房间累计） |
| `MODELS_PUSH_PER_MIN` | `20` | 每台**设备**每分钟推送共享模型配置的次数（按设备 id 而非 IP：多台桌面端常在同一出口 NAT 后） |
| `MAX_CODE_ATTEMPTS` | `3` | 单个房间的验证码容错次数 |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` / `silent` |

## 凭据分层
两把钥匙，职责不同：

**注册码**（部署者持有，存在 `enroll-keys.json` 里）
把一台新设备加进表里用一次。relay 只存 scrypt 哈希（人输的低熵值需要慢 KDF）。
一把码配一个持有者（`label`）和一个台数上限（`maxDevices`），
所以「张三的电脑」和「李四的电脑」能用不同的码、可以单独吊销其中一把。
新增 / 停用 / 改上限都在管理面板上做；所有设备登记完之后可以从 `.env` 删掉
`DEVICE_SECRET`，变成**关闭注册**。

桌面端带上 `enroll_id`（面板生成码时一起给你）时，relay **只校验那一把**；
不带（旧版本客户端）则逐个比对所有启用中的码。前者快，后者兼容。
两条路径都受该码 `maxDevices` 的约束：落盘前按实际匹配到的那把码重数一次台数，
并发注册与老客户端都突破不了上限。

**设备密钥**（relay 签发，每台独有）
首次连接时用注册码换一枚 32 字节随机密钥，relay 存 sha256
（256 位随机值熵已饱和，慢 KDF 只会拖慢握手，没有额外收益）。
之后每次连接只发它，**注册码永远不再上网线**。30 天过期。

这么分是因为共用一把密钥有三个说不通的地方：所有桌面端互通用、
一把泄露全部沦陷、永不过期且无法吊销单台。

```
桌面端 → hello{device_id, key}          →  hello_ok{enrolled, key_expires_at}   ✓ 快路径
桌面端 → hello{device_id, enroll}       →  hello_ok{device_key, …}             ✓ 首次注册
桌面端 → hello{device_id, key}          →  error{key_expired}                   → 改用 enroll 重注册
```

吊销某台设备：面板上 `DELETE /admin/api/devices/<deviceId>`——删表**并当场
关闭它的 WebSocket 与名下房间**。只删表的话，已建立的连接还活着，那台机器能
继续用到 socket 自己断，吊销就成了「下次生效」；而手机丢失场景要的是立刻失效。
也可以直接删 `devices.json` 里对应条目（或整个文件 = 全员重注册），但那样要等
重启才生效。

只踢某一间房的手机（保留桌面端连接与其它房间）：面板
`DELETE /admin/api/rooms/<roomId>`。比刷新二维码（换 roomId 又换密钥，
桌面端那侧也要重来）精确得多。`GET /admin/api/rooms` 看当前有哪些房、
各自有没有手机挂着。

## 共享模型配置

多台电脑共用同一套供应商与模型配置（含 API Key）时的中枢。

```
电脑 A ──models_push{payload=密文}──▶ relay 存桶 ──models_updated──▶ 电脑 B
电脑 B ──models_pull───────────────▶ relay 回同一份密文 ──▶ 本地解密合并
```

**它不解析任何配置内容**——与 `data` 帧「永不解析会话内容」是同一条边界。
`payload` 是桌面端加密后的一段 base64，本服务原样存、原样回，既不知道里面
有几个供应商，也拿不到任何 API Key。配置的结构只存在于桌面端。

**按注册码分桶**。桶 key 取设备记录里的 `enrollId`（哪把码把这台设备带进来的），
由服务端从设备表取，**不采信客户端上报**。同一把码下的设备互相共享，
不同码之间完全不可见。老设备（迁移前注册、记录里没有 `enrollId`）落进
`device:<id>` 私有桶，只有自己看得到，桌面端会提示重新登记。

隔离单位不选房间号：房间会因刷新换钥、关闭远程、到期而消失，
拿它当持久配置的键，关一次远程配置就全丢了。

**版本号与冲突**。每桶一个单调递增 `revision`。推送带 `base_revision`
（推送方上次看到的值），不匹配时返回 `models_conflict` 并带回当前
`revision` / 时间 / 推送方，**不覆盖**；桌面端弹确认框，用户按过确认才带
`force` 重推。两台机器同时推时，先推的成功、后推的必须显式确认。
不存历史版本——被 force 覆盖的旧配置无法找回，只能从某台机器的本地
`models.yml` 重新推一份。

**推送限流**按设备 id 计（`MODELS_PUSH_PER_MIN`，默认 20/分钟），
不按 IP：多台桌面端常在同一出口 NAT 后面，按 IP 会把正常的
「两台机器先后推送」误判成刷。

**删除权在管理面板**，桌面端不提供删远端的能力：同一把码下任何一台电脑
都能抹掉全组配置，破坏半径太大。面板接口
`GET /admin/api/model-buckets`（只列元数据，不回传密文）与
`DELETE /admin/api/model-buckets/<bucket>`，删除走审计日志。

**旧版兼容**：这些帧对未升级的桌面端与 relay 都是未知帧，两端都静默忽略，
因此升级顺序随意，不会出现「一边发了另一边报错」。

## 会话同步

把一台机器上的会话交给另一台机器：桌面端用 `omp session pack` 打成自包含
归档（含会话正文、artifacts、图片 blob），加密后分片推到这里；另一台机器
拉取后用 `omp session unpack --cwd <本地目录>` 落地，直接可 resume。

**路径怎么对上**：归档里的 `cwd` 是推送方的绝对路径（Windows `F:\x` /
Linux `/home/x`），两端一定不同。落地时由 `omp session unpack` 重写会话头
的 cwd、搬运附件、并往会话里追加一条「工作目录已变更」的说明——这是引擎
自己的语义，本服务不参与。项目身份（用于列表分组）优先取 git remote 规整
值（`host/owner/repo`），非 git 项目退化为目录名。

**存储形态**：`SESSION_STORE_DIR` 下每包一个密文文件
（`<bucket>__<sessionId>.bin`）+ 每桶一份索引 JSON（只有列表用的明文元数据：
标题、项目名、字节数、sha256）。会话正文永远是密文，本服务不解析。

**帧**：`session_list`（应答 `session_index`）、`session_push`（分片上传，
最后一片到齐时组装落盘并回 `session_pushed`）、`session_fetch`（应答若干
`session_chunk` + 一个 `session_done`）、`session_delete`（应答
`session_deleted`）。

**分片**：单帧上限 8 MiB，而实测单会话归档可达十几 MiB。桌面端按 1 MiB
密文字节切片，`total` / `index` 都在帧里，两端不必协商片大小。同一个
`session_id` 重复推送时，分片签名（`total|payload_bytes|sha256`）变了就丢弃
上一轮在途分片——否则新旧片会被拼成一个既不是旧版也不是新版的损坏包。

**上限**：单包 64 MiB、单桶 2048 个包 / 2 GiB、分片推送
`SESSION_PUSH_PER_MIN`（默认 600/分钟，按设备 id）。超限直接拒绝，不截断：
半截的包落地后是残缺会话。

**加密**：会话包由桌面端加密（scrypt + AES-256-GCM，与共享模型配置同一套
原语但**口令独立**）。拿到服务器硬盘也读不到对话内容；口令丢了桶里的包
永久解不开，只能重推。

**删除权在管理面板**（`GET /admin/api/session-packs`、
`DELETE /admin/api/session-packs/<bucket>/<sessionId>`），与模型桶同一条口径。

## 管理面板

`http://<本机内网 IP>:<端口>/admin`。开启方式：把口令哈希写进文件，再指过去。

```bash
# 生成哈希并落文件。不要写成 ADMIN_PASSWORD_HASH=<hash> 环境变量，
# 见环境变量表里那一条的说明（$ 会被 sh 展开掉）。
node -e "const{hashKey}=require('./enroll-keys.mjs');const{writeFileSync}=require('fs');
  writeFileSync('admin-hash',hashKey(process.argv[1])+'\n',{mode:0o600})" '你的口令'
echo 'ADMIN_PASSWORD_FILE=admin-hash' >> .env
echo 'ADMIN_ALLOW_CIDR=192.168.0.0/16' >> .env
```

面板能做：生成 / 停用 / 改上限 / 吊销注册码、看每把码带进来几台设备、
吊销设备（当场断连接）、列出与关闭房间、列出与删除共享模型配置桶、
按事件名过滤看日志。
**注册码明文只在生成那一次返回**，之后任何接口都列不出来。

安全边界，按判定顺序：

1. **来源黑名单**（`ADMIN_DENY_CIDR`）—— 反代出口地址。反代后面的公网访客
   在 relay 看来来源恒为反代那台机器的内网 IP，若它恰好在白名单里，网段
   白名单对公网流量就形同虚设；命中黑名单直接 404，优先级高于白名单
2. **来源网段**（`ADMIN_ALLOW_CIDR`）—— 不在白名单的连 404 都拿不到，
   探测者看不出这里有个面板
3. **面板是否启用** —— 没配口令哈希就当不存在
4. **会话** —— 登录后发 HttpOnly + SameSite=Strict 的 cookie，24 小时过期；
   每 IP 每 15 分钟 5 次登录尝试，超了 429

所有动作（登录成功与否、生成、停用、吊销、限流）都进审计日志，
`admin_audit` 事件带 `action` / `target` / `ok` / 来源 IP。

### OmniDo 插件镜像（双份同步）

同一套 `/admin/api/*` 管理能力在 OmniDo 平台有一份插件镜像：
`omnido-plugins/plugins/remote-relay/`（插件 id `remote-relay`，端口 9012）。
它以「relay 地址（`relay_url` 配置）+ 管理口令（`admin_password` 密钥）」登录同一组管理接口，
能力与面板一一对应；运行前提是本插件主机的来源 IP 也在 `ADMIN_ALLOW_CIDR` 白名单内。

**后续改动管理接口时两份一起改**：relay 侧新增或调整 `/admin/api/*`
（请求/响应结构、错误码、管理动作）时，除本目录 `admin.html` 外必须同步更新
`omnido-plugins/plugins/remote-relay/` 的 `manifest.json`、`src/actions.rs`（必要时
`src/relay.rs`），并按 OmniDo 插件规范递增 `manifest.json` 版本、更新 `CHANGELOG.md`
并重新生成 `registry.json`。反之，插件侧新增的管理能力若需要 relay 侧支持，也按同一流程落到这里。

## 从旧版升级（原来只有一把全局注册码）

码表是空的，不迁移的话老设备还能连（兼容路径），但**新设备注册不了**。

```bash
node tools/migrate-enroll-keys.mjs          # 预演：只打印将要做什么
node tools/migrate-enroll-keys.mjs --apply  # 真做
```

它把 `.env` 里那把 `DEVICE_SECRET` 的哈希搬进码表，并把已在册设备全部
回填到这把码名下（不回填的话它们不计入任何一把码的台数，上限对存量设备形同虚设）。
覆盖前自动备份，重复跑是幂等的。不需要重新生成哈希，所以迁移过程中
`DEVICE_SECRET` 明文仍然只在部署者手上。

## 容量与限流

| 项 | 超限时的行为 |
|---|---|
| 房间数 > `MAX_ROOMS` | 先回收**最老的、没有手机接入**的房间；全都有人在用才拒绝（`too_many_rooms`）——硬踢一间正在被人用的比让新用户开不了更糟 |
| 建房频率 | `rate_limited`，只拒建房，连接保留 |
| 建连频率 | `rate_limited` 并断开 |
| 验证码尝试 | `rate_limited` 并断开。房间内的 3 次锁定可以靠「等一次正确输入清零」绕过，**按 IP 累计**才有真正的上界 |

拒绝时也照样记账：否则攻击者可以无限重试而不消耗任何配额。

## 日志

单行 JSON，输出到 stdout —— `run.sh` 重定向到 `LOG_FILE`（默认 `./relay.log`），
管理面板的日志页读的就是这份。查最近的鉴权失败：

```bash
jq 'select(.event=="handshake_rejected")' relay.log
jq 'select(.event=="auth_failure_burst")' relay.log
```

用 systemd 时 stdout 进 journald，面板那边把 `LOG_FILE` 指到 journald 落地文件即可
（`StandardOutput=append:/…/relay.log` 是最省事的一种）。

字段：`ts` / `level` / `event` / `peer` / `device` / `room` / `code` / `reason` / `count` / `limit` / `attempts`。
事件名走固定词表（见 `log.mjs` 的 `EVENT`），`security: true` 的那些是安全事件，
正常情况下很少出现，出现得多就说明有人在试探。

**日志永不记录会话内容**（`data` 帧的 payload）——这是安全属性不是缺口，
所以拿它做流量分析没问题，想还原对话则做不到。


## 前面挂个反代

TLS 建议交给 nginx / Caddy，本服务只管 WS。

**挂了反代就要设 `TRUST_PROXY=1`**（在 `.env` 或 systemd 的 `Environment=` 里）。
不设的话服务认不出真实客户端 IP：所有请求的来源都是 `127.0.0.1`，面板的
网段白名单与按 IP 的限流都会失真（要么谁都进不去，要么全都算在同一个 IP 上）。

`1` 只对**内网/回环来源**采信代理头（回环与 RFC1918）；反代本身在公网的
罕见部署才用 `TRUST_PROXY=any`。这样即使 8787 被公网直连，携带伪造
`X-Real-IP` 也绕不过网段白名单。

**反代必须覆盖（而不是透传）下面两个头**。访客自带的 `X-Real-IP` 一旦被透传，
就等于让访客自己填网段白名单——加一个 `X-Real-IP: 192.168.0.1` 就能从外网
进到面板的登录流程，登录限流也能靠轮换该头绕过去。代码侧只取
`X-Forwarded-For` 的**最后一跳**（最近一台代理写入的那段），但这不能替代
反代覆盖 `X-Real-IP`。

**反代不注入真实 IP 时（lucky / frp 默认不透传），必须配 `ADMIN_DENY_CIDR`**。
这种情况下 relay 看到的来源恒为反代那台机器的内网 IP：若该 IP 恰好在
`ADMIN_ALLOW_CIDR` 里，公网访客就能打开面板登录页。判断方法很简单——
在 relay 日志里看 `admin_audit` 的 `peer`：外网访客记为哪个 IP，就把哪个 IP
填进黑名单。本机实测过一次：lucky 装在 `192.168.3.232`，白名单写着
`192.168.3.0/24`，公网 `/admin` 直接 200。

```nginx
location /ws {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Upgrade    $http_upgrade;   # 缺这两行 WS 握手会失败
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;                    # 默认 60s 会把空闲的连接掐掉
    # 下面两行必须**覆盖**（不能透传客户端自带的同名头）
    proxy_set_header X-Real-IP         $remote_addr;
    proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
}
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $host;
    # 同上：覆盖而非透传
    proxy_set_header X-Real-IP         $remote_addr;
    proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
}
```

反代不透传真实 IP 时，`.env` 里补一行（写反代那台机器的内网地址）：

```bash
echo 'ADMIN_DENY_CIDR=192.168.3.232/32' >> .env
```

## systemd

```ini
[Unit]
Description=ompDesktop remote relay
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/ompdesktop-relay
Environment=PUBLIC_URL=https://remote.example.com
# 管理面板口令哈希走文件（hash 里的 $ 会被 systemd 的 Environment= 展开掉）
Environment=ADMIN_PASSWORD_FILE=admin-hash
# 日志落文件，面板的日志页读它
StandardOutput=append:/opt/ompdesktop-relay/relay.log
StandardError=append:/opt/ompdesktop-relay/relay.log
ExecStart=/usr/bin/node relay.mjs
Restart=always

[Install]
WantedBy=multi-user.target
```

## 行为约束

- **一个房间同时只接一个手机页**。新页面会顶掉旧页面（旧页面收到 close code 4003），
  避免两端同时往一个会话发消息。
- **刷新二维码 = 换密钥**。旧地址立即失效，已连的手机当场断开。
- **桌面端断线即销毁房间**。不留「看起来在跑、实际没人接」的僵尸房间。
- **房间到点一律销毁**，不管有没有手机挂着。有效期的上界不能由对端是否在线决定。
- 只读房间允许密文命令请求上行，由桌面 Rust 按三档策略判档；会话写入与模式/
  模型变更仍由 relay 和 Rust 双重拒绝。协议 v3 与旧端不兼容，必须同步升级
  桌面端、relay 与手机页面。
- 共享模型配置的 `models_*` 帧由 relay 存密文并管版本号，**不解析内容**；
  这与 `data` 帧「永不解析」是同一条边界，两处都不得破例。

## 二次确认验证码

桌面端在 `room_create` 里带 `code` 时，手机打开链接**只能拿到一个输入框**，
拿不到任何会话信息，必须回 `auth` 帧报对 6 位数字才接入：

```
手机 → hello{role:'phone', room, key}      →  need_code{attemptsLeft:3}
手机 → auth{code:'246813'}                  →  hello_ok{access, tabs}   ✓
手机 → auth{code:'000000'}                  →  bad_code{attemptsLeft:2}
手机 → auth ×3                              →  error{code:'locked'}     ✗
```

连续错 `MAX_CODE_ATTEMPTS`（3）次时，本服务会：

1. 给桌面端发 `security_lockout{reason, attempts}`；
2. 给手机发 `error{code:'locked'}`；
3. **销毁房间**——已经连着的手机也一并断开。

不配 `code` 时保持原来的一步接入，向后兼容。

**这挡的是什么**：链接泄露。二维码被拍走、浏览器历史被同步、聊天软件转发了地址——
知道链接不等于能进，还得能报出手机上显示的那 6 位。

**这挡不住什么**：**网络中间人**。当前部署是明文 HTTP/WS，所有帧（含验证码和会话内容）
在链路上裸奔，只有上 HTTPS 才解决。6 位数字本身熵也很低（10^6 ≈ 20 bit），
靠 3 次锁定把在线爆破成本抬到不可接受，而不是靠它本身。

**已知代价**：3 次锁定是**可被恶意触发的拒绝服务**——拿到链接的人输错 3 次就能
把你的远程打死。桌面端收到通知后会自动关掉远程并落盘，你重新打开即可。
这是有意接受的取舍：受害者是自己（重开一下），而挡住的是「链接被看到了」。

## 健康检查

`GET /healthz` → `{"ok":true}`

无鉴权的公开端点只回存活状态。房间数、设备数、当前能否注册这些运营信息
在管理面板里看（面板受网段白名单 + 口令保护）——挂在公开端点上等于告诉
攻击者「现在能不能拿新设备密钥」。

## 部署后自查

传输文件、换域名、改完 `relay.mjs` 之后跑一遍。协议层全走真实 socket，
能把「传错目录 / 忘了重建前端 / 帧字段对不上」这些肉眼看不出来的错钉住：

```bash
# 服务器上起一个带验证码的假桌面端，拿到 room / key
ROOM_CODE=837194 node tools/fake-desktop.mjs
# → ROOM_URL=http://<relay-host>:8787/r/<room>#<key>

# 在能访问该地址的机器上（仓库根目录或本目录都行）
node tools/probe.mjs --url http://<relay-host>:8787 \
                     --room <room> --key <key> --code 837194
```

会检查：部署的 `index.html` 与本地 `dist-mobile` 是同一份构建、入口脚本可访问、
配了验证码时先要验证码、错误计数、正确放行、连错三次锁定、锁定后房间销毁。
**跑完房间会被销毁**（锁定是终态），这是预期的。

不传 `--code` 则跳过验证码相关断言，只做静态资源与连通性检查。

## 手工验证工具

| 工具 | 作用 |
|---|---|
| `tools/fake-desktop.mjs` | 假的桌面端：握手、开房、应答 RPC、推流式内容。不用起 Tauri 应用就能在真浏览器里验证手机页。`ROOM_CODE` 环境变量给它设 6 位验证码 |
| `tools/probe.mjs` | 部署后协议自查，见上 |
| `tools/migrate-enroll-keys.mjs` | 把旧的全局 `DEVICE_SECRET` 迁进注册码表，并回填存量设备的归属。默认预演，加 `--apply` 才动手 |

`node --test relay.test.mjs` 是常驻的协议集成测试（真起进程、真收发帧），
日常改 relay 跑它就够了；上面几个是部署/演示时手工用的。
