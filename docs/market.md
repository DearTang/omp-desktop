# 技能与 MCP 市场

设置页的「技能」「MCP」面板各有「已安装 / 市场」两个视图：市场里搜索、审计、安装。
本文写清数据源、合规边界、安装审计链路与已知限制，改这条链路前先读它。

## 1. 定位

- 市场是**索引 + 安装器**：应用只从源站拉取条目到用户本机，不转存、不镜像任何技能内容。
- 安装前必须过本地审计；平台自己的安全报告只作为参考信号展示，不替代本地规则。
- 插件市场（`PluginsPanel`）是另一套机制（omp marketplace 目录 + npm 包），与本文无关。

## 2. 数据源

延迟为 2026-12 国内直连实测。

| 源 | 用途 | 接入方式 | 信任信号 | 条款要点 |
|---|---|---|---|---|
| 魔搭技能中心 | 技能（默认源） | 公开 OpenAPI，匿名：`GET modelscope.cn/openapi/v1/skills`、详情、`/api/v1/skills/{id}/repo/files`、`/skills/{id}/archive/zip/{commit}` | 逐文件 SHA-256；可按 commit 下载；许可证字段可为空 | 官方文档鼓励第三方集成；禁止干扰服务运行 |
| skillhub.cn | 技能 | 网页接口，匿名按需调用（端点取自其前端脚本，非公开文档）；可选自带 API 密钥：`GET api.skillhub.cn/api/skills`、`/api/v1/skills/{slug}`、`/files`、`/open/skills/{slug}/versions/{v}/signature`、`/api/v1/download` | 平台 Ed25519 签名 + 公开的内容指纹规则；科恩、云鼎两份安全报告 | 须注册账号；未经书面许可不得爬取、批量导出；平台声明审核不构成安全保证 |
| 官方 MCP 注册表 | MCP（主源） | `/v0.1/servers?search=`，免登录 | 版本必须精确；命名空间可验证；数据 CC0 | 须标注数据来源，不得暗示背书 |
| 魔搭 MCP 广场 | MCP（国内补充） | `PUT modelscope.cn/openapi/v1/mcp/servers`、`GET /openapi/v1/mcp/servers/{id}`，匿名 | `is_verified`、许可证字段 | 同魔搭技能中心 |

不接的源与原因：

- **skills.sh**：官方接口只认 Vercel 项目的 OIDC 令牌，不能内置；robots 禁止 `/api/`。
- **GitHub 技能标签**：搜索接口未认证每分钟 10 次且按 IP 共享，文件名搜索必须认证，条款禁止共享令牌。
- **mcpmarket.com**：条款要求订阅令牌且禁止再分发访问权；Vercel 防火墙拒绝非浏览器客户端；付费即可带「Official」徽章。
- **skillhub MCP 广场**：只有 27 个且无安装配置。
- **Glama、Smithery、mcp.so 等**：需密钥、强制署名或无接口。

## 3. 合规边界

- 只响应用户触发的搜索与单条安装请求，前端搜索去抖；不做全量拉取、不缓存目录。
- 界面标注「数据来自 ModelScope / SkillHub / Official MCP Registry」。
- 两个技能源都常缺许可证：安装确认框如实显示「未声明」，不替用户判断。
- skillhub 的公钥编进二进制（`SKILLHUB_PLATFORM_KEYS`），不依赖平台接口下发；平台换钥必须发新版应用。
- skillhub API 密钥用 DPAPI 加密落盘（`secret_store`），不进 localStorage。

## 4. 技能安装链路

代码在 `src-tauri/src/market.rs`。

1. `market_skill_preview(source, id)`：拉详情、文件清单，下载 zip 到
   `<app_data>/market-staging/<id>/`，解压到 `files/`，对账，跑规则层，返回预览。
2. 解压防护：拒绝 `..`、绝对路径、盘符、符号链接；文件数 ≤ 1000，单文件 ≤ 8 MB，
   解压总量 ≤ 50 MB；技能目录之外的多余条目不落盘并记 high。zip 内必须恰有一个
   含 `SKILL.md` 的目录（根或一级）。
3. 对账：逐文件 SHA-256 与源站清单比对；skillhub 另验平台签名并复算 `content_hash`
   （规则：排除 `_meta.json`、`__MACOSX`、`.DS_Store`、`._*`、`Thumbs.db`，路径字典序，
   逐行 `路径:sha256\n` 再取 SHA-256）。任一项不一致记 high。
4. 审计 = 现有规则层（`skill_security::audit_source_dir_impl`，K1–K8 + P1–P4）
   + 市场专用规则（`skill_rules` 里的新原语，只被市场路径调用，存量插件安检结论不变）：
   - M-K9 隐藏字符：零宽字符、双向控制符（文件开头 BOM 除外）→ high；
   - M-K10 指示绕过审批 / 安检 / 沙箱，或改写 `AGENTS.md`、`disabledExtensions` 等 omp 自身配置 → high（否定句降 medium）；
   - M-K11 可执行、字节码、嵌套归档文件（`.exe .dll .so .dylib .pyc .class .zip .tar .gz .7z .rar` 等）→ high。
5. 门禁：skillhub 平台报告为 `suspicious` / `malicious` 的条目不提供安装；
   本地 verdict 为 `risky` 时需显式「仍然安装」，安装后写 `disabledExtensions` 并进黑名单。
6. `market_skill_deep_scan(staging_id, model)`：可选的 AI 审查，复用一次性 omp 扫描会话；
   合并后 verdict 由 findings 重算，规则层结论不会被模型降级。
7. `market_skill_install(staging_id, scope, cwd, accept_risky, force)`：安装前重跑规则层，
   落盘到 `~/.omp/agent/skills/<name>/` 或 `<cwd>/.omp/skills/<name>/`，同名默认拒绝，
   `force` 时先走技能备份；安检记录写入 `skill-security.json`（`plugin_id` 以 `market:` 开头）。

技能名取 `SKILL.md` frontmatter 的 `name`，否则取目录名，并过 `validate_skill_name`。

## 5. MCP 安装链路

1. `market_mcp_search(source, query, page)`：官方源按名称搜索（至少 3 个字符）；
   魔搭源分页列表 + 搜索。
2. `market_mcp_preview(source, id)`：拉详情并归一化为 draft
   （`transport / command / args / url / env / headers`），跑审计规则，返回 `auditHash`。
3. 归一化：
   - 官方：只支持 npm（npx）与 pypi（uvx）包和远程端点；oci / mcpb / nuget 标为不可安装。
   - 魔搭：`server_config[].mcpServers` 的第一个；未锁版本的 npm / pypi 包自动钉到最新版
     （先查 npmmirror，失败再查官方源），钉不上记 high。
   - 需要密钥的输入以 `${NAME}` 占位写入，用户可在安装时填写。
4. 审计规则（`audit_mcp_draft`，severity high / medium / low）：
   - M1 high：env 或 headers 的值以 `!` 开头——omp 会把它当 shell 命令执行；
   - M2 high：值含 `$(…)`、反引号、换行、NUL；
   - M3 high：远程 URL 非 https（环回地址降 medium）；
   - M4 high：包未锁版本；
   - M5 high：启动命令不在白名单，或参数含 shell 元字符 / 下载进管道的命令词；
   - M6 high：包参数是 URL、git 地址、本地路径或 `@latest`；
   - M7 medium：远程 URL 指向内网或环回地址；
   - M8 medium：官方条目状态非 active、包源非官方源；
   - M9 low：远程端点域名与发布者标识不一致，且需要密钥。
5. `market_mcp_install(...)`：后端重新归一化与审计，`auditHash` 不一致则拒绝；
   有 high 时必须 `accept_risky`；经 `save_mcp_server_impl` 写入 mcp.json（支持 `headers`）。

## 6. 命令与远程分档

| 命令 | 档位 | 说明 |
|---|---|---|
| `market_skill_search` / `market_mcp_search` | read | 只读检索 |
| `market_skill_preview` / `market_mcp_preview` | read | 预览；技能预览会在 app data 的暂存区写文件，不落技能目录 |
| `market_skill_deep_scan` | write | 起一次性 omp 扫描会话，消耗模型额度 |
| `market_skill_install` / `market_mcp_install` | write | 落盘 |
| `market_sources_get` | read | 来源启停状态与密钥是否已配置 |
| `market_sources_set` | write | 启停来源、写入 SkillHub 密钥 |

所有命令只接受 `source + id`，不接受外部传入的 URL 或本地路径。

## 7. 已知限制

- skillhub 接口没有公开承诺，可能变动或被限制；适配层隔离，失败时市场降级为仅魔搭。
- 魔搭的 OpenAPI 规范全局声明需要令牌，匿名可读只是目前的行为。
- 官方注册表仍是预览版，可能重置数据或改接口。
- 确定性规则挡不住精心构造的语义攻击；AI 审查也可能被目标内容说服，残余风险靠人工确认。
- 不支持 MCPB / OCI 包类型；不做 MCP 工具定义变更检测；不做技能自动更新检查。
