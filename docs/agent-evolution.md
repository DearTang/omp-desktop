# Agent 自学习规则链路 · 开发指引（原「自进化建议」）

本文是「自学习规则（让 agent 从历史踩坑记录里分流诊断并沉淀规则）」的唯一实施依据。
界面更名为「自学习规则」（英文 `Auto-learned rules`），内部命令名与 `AGENTS.evolved.md`
保持兼容不变。后续改动以本文为准，代码与本文冲突时先改本文再改代码。

## 1. 目标与边界

把「一次踩坑」变成「以后不再踩」，落点必须是**可审阅的 Markdown 规则文件**，
不是模型生成的散文摘要。

四层能力，按「先用 omp 原生、再自研」排列：

| 层 | 负责 | 实现 |
|---|---|---|
| 0 · omp 原生记忆 | 模糊项目知识自动沉淀 | `memory.backend = local` + `autolearn.enabled`（用户自行在设置里开） |
| 1 · TTSR 流规则 | 固定命令模式的运行时拦截（平时 0 token） | `~/.omp/agent/rules/learned-*.md` / `<repo>/.omp/rules/learned-*.md`（面板「升级为流规则」经历史回测确认后写入） |
| 2 · 会话扫描 | 采集「重复失败的命令」 | `src-tauri/src/evolution.rs` |
| 3 · 蒸馏 + 审阅 | 生成候选规则、人工确认 | `src/services/omp/evolution.ts` + `EvolutionPanel.vue` |
| 4 · 写入 + 成效 | 落 AGENTS.evolved.md，按版本统计应用前后失败 | `evolution_apply` + `context_files::save_context_file` + `evolution_list_suggestions` |

### 明确不做

- 改模型权重 / SFT。
- agent 改自身代码（SICA / DGM 路线）：没有可靠基准做验证门。
- 语义嵌入去重：不引入嵌入模型。
- 每轮对话触发分析。
- 写 `SYSTEM.md`（替换内置系统提示词）与 `APPEND_SYSTEM.md`（项目级遮蔽用户级）。
- 产出带 `references/` 的多文件技能：`save_skill` 只支持单文件。

## 2. 数据来源：omp 会话文件

**不再实现 omp 扩展采集。** omp 已把所需数据完整写进
`~/.omp/agent/sessions/<bucket>/<timestamp>_<uuid>.jsonl`：

```jsonc
// 命令与参数
{"type":"custom","customType":"tool_execution_start",
 "data":{"toolCallId":"call_x","toolName":"bash",
         "startedAt":"2026-10-19T04:23:15.848Z","args":{"command":"dir | head"}}}

// 结果与错误标记
{"type":"message","message":{"role":"toolResult","toolCallId":"call_x",
 "toolName":"bash","isError":true,
 "content":[{"type":"text","text":"'head' 不是内部或外部命令"}]}}
```

关键事实（本机 18.12.2 实测）：

- `toolResult.message` **恒带 `isError`**（`true` / `false`），另有 `toolCallId` 可精确配对；
- `tool_execution_start` 在 `type: "custom"` 行里带完整 `args`；
- 目录按 cwd 编码（`--F--projects-ompDesktop--`），天然给出项目维度；
- 每行带 `runtime.version`，解析时逐行读取；缺行版本时回落文件前 8 行中首次出现的版本，
  再缺则记为未知版本，绝不补成当前安装版本。

推论：

- 采集**不需要** `--extension`、不需要 env 注入、不需要实时事件订阅；
- `--no-session` 的会话（蒸馏自身）不落盘，**天然不会自我污染**；
- 冷启动即有历史数据，不需要等新会话积累。

### 2.1 解析容错

会话文件跨多个 omp 版本，解析**必须宽容**：

- 逐行 `serde_json::from_str`，失败即跳过该行（不中断整份文件）；
- 只认 `type == "custom" && customType == "tool_execution_start"` 与
  `message.role == "toolResult"`；其余类型忽略；
- 字段缺失按 `Option` 处理，缺 `isError` 时**不判定为失败**（保守）；
- 文件无法打开时计入 `skipped`，不报错。

### 2.2 增量扫描

每个文件记录 `(size, mtime)` 到 `state.json`；未变化则跳过。
变更时**整份重扫**（会话文件会被压缩重写，增量偏移不可靠）。
参考实现：`src-tauri/src/usage.rs` 的重写检测逻辑。

## 3. 清洗

### 3.1 噪声过滤（丢弃，不参与计数）

| 类别 | 匹配 |
|---|---|
| 网络/远端连接 | `ETIMEDOUT` `ECONNREFUSED` `EAI_AGAIN` `socket hang up` `fetch failed` `connection_lost` `连接中断或进程被信号终止` |
| 限流/鉴权 | `429` `rate limit` `quota` `401` `403` `invalid api key` |
| 中断 | `aborted` `interrupted` `canceled` `用户中止` |
| 超时 | `timed out` `TimeoutError` `request timeout` `connection timeout` `read timeout` `gateway timeout` `timeout after` 以及同时包含 `timeout` 与 `exceeded`（避免误杀 `--timeout` 参数错与长驻服务提示） |
| 编译/类型/测试断言 | `error TS` `SyntaxError` `error[E` `AssertionError` `assertion failed` `panicked at` `expected [` |
| 正常研发测试/构建命令 | `vitest` / `jest` / `pytest` / `cargo test` / `cargo check` / `cargo clippy` / `tsc`（按词边界匹配）/ `vue-tsc` / `pnpm build` 等命令的常规失败（若错误本身是命令不存在、模块缺失、端口占用、无输出过滤等环境/用法问题则保留） |
| 端口/进程状态探活与内部命令 | `netstat`/`ss`/`lsof`/`tasklist`/`ps`/`pgrep` 管道过滤或 `Get-NetTCPConnection`/`Get-Process` 返回 `(no output)`、`report_issue` 内部上报命令、以及仅输出三位 HTTP 状态码或 `端口:状态码` 的 `curl` 探活失败 |

噪声检测对脱敏后错误正文的前 12 行（上限 1,200 字符）执行匹配，防止 Node 24 等运行时在真实 `Timeout` / `fetch failed` / `ECONNREFUSED` 前固定打印多行堆栈定位头绕过过滤。

保留 `bash` / `shell` / `powershell` / `cmd` 类工具的错误，以及 `mcp__*` 工具中明确的环境缺失或参数校验错误（如缺可执行文件、`ValidationError`、`missing required argument`）；其中 MCP 环境缺失错误（含经由 `bash` CLI 调用 `mcp__*`）统一按工具名算指纹，不因入参键差异分裂。

### 3.2 命令指纹

```
1. 去首尾空白，折叠连续空白
2. 引号内容 → 空串（引号里的具体值不构成规则差异）
3. 含 / 或 \ 的 token → PATH；纯数字 → NUM
   （占位符刻意用普通词而非 <path>：`<`/`>` 会被操作符扫描当成重定向，把指纹算错）
4. 取操作符骨架（| && || > >> ;）与「操作符之后实际用到的工具名」
5. 按错误首行（跳过前导空行）归类错误特征（not_found / module_missing / missing_exec / port_busy / service_mode / invalid_arg / no_output / blocked / other）
6. 指纹 = 「骨架|工具#错误特征」+ FNV-1a 32bit base36
```

无操作符时退回按整条归一（否则所有 `node script.mjs` 会被并成一条）。

归并示例（同一指纹）：

| 命令 | 归一后 |
|---|---|
| `dir \| head` | `\|head` |
| `ls \| head` | `\|head` |
| `cat src/x.ts \| head -5` | `\|head` |
| `dir \| findstr head` | `\|findstr`（不同指纹） |
| `node scripts/build.mjs --port 3000` | `node scripts PATH --port NUM` |

### 3.3 脱敏

按空白分词，**只遮值、保留键名**（`Authorization: <redacted>`）：键名是排查线索，
形态也稳定，便于事后 grep。

| 形态 | 处理 |
|---|---|
| 值以 `sk-` `sk_` `ghp_` `gho_` `github_pat_` `xoxb-` `xoxp-` `xoxa-` `akia` 开头且 ≥8 字符 | 遮值 |
| 键名为 `password` `passwd` `token` `secret` `api_key` `apikey` `authorization`，值 ≥4 字符 | 遮值 |
| 值跨空白（`Authorization: Bearer <token>`） | 进入遮罩态，后续 token 一并丢弃，遇 `;` `&&` `||` `&` `|` 等分隔符才停 |

JWT 与家目录用户名当前**未遮**（`redact.rs` 有更完整的形态识别，但它是给日志用的，
这里只做命令/错误串的最小集）。若后续发现会话里出现这类敏感内容，
应改为复用 `crate::redact::scrub` 而不是各自扩规则。

错误摘要取**首条有信息量的非空行**（跳过前导空行、Node 脚本文件行号头与其后的源码摘录及 `^` 指示行、PowerShell `所在位置`/`At line:` 与 `+ ` 回显行、`node:internal/...`、`triggerUncaughtException`、`throw err;`、`Traceback`、`at ...` 等外壳行，全为外壳行时回落首条非空行），截断 300 字符。

## 4. 聚合与晋级

同一指纹跨会话累计：

```
occurrences >= 3
sessions    >= 2
days        >= 2
```

三者同时满足才成为候选。单次事故是偶发，跨天说明是习惯。

版本过滤：扫描时通过 `omp_env::version_probe_sync` 获取当前 omp 版本。
当前版本已知时，**按主版本（如 `19.x`）匹配聚合**（避免补丁号每 1–2 天升级一次导致 3 天阈值永远无法凑齐）；跨主版本记录排除，版本未知的旧记录保留但标记，不能宣称已过滤。当前版本也未知时保留全部记录并标记，自动蒸馏/写入直接跳过，避免无人审阅时混入异版本习惯。增量缓存带解析器版本号 `parserVersion`，版本升级时自动重扫旧文件刷新字段，避免残留空版本记录永久熔断。面板展示当前版本、`versionFilterComplete` 与候选的 `unknownVersionIncluded`，未知版本明确提示“样本含未知版本”。

`FailureRecord` 持久化 `ompVersion` 与扫描时的 `appBuild`，旧记录由 serde 默认值兼容；
应用建议时记录 `appliedAppBuild` / `appliedOmpVersion`。已 `applied` / `disabled` 的指纹
不再进入新候选，但原始记录不删除，仍供成效统计。

**不做「后续成功」配对**：`okAfter` 需要跨会话时间窗推断，且真值不可得；
保留这个信号只会制造虚假精确度。

## 5. 蒸馏

触发：用户在设置页点「生成建议」。**不自动触发**（v1）。
后续若加自动触发，条件必须是：全局空闲 ≥5 分钟（复用 `session-registry.ts` 的
`streaming` / `hasRunningTool` / `hasPendingAsyncWork`）且距上次 ≥24 小时。

实现：复用 `src/services/omp/prompt-optimizer.ts` 的一次性会话范式。

```ts
await session.start({ cwd, model, thinking: 'minimal',
  cliFlags: ['--no-session', '--no-title'] })
await session.prompt(instruction)
// 轮询 streaming → 取最后 assistant 文本 → finally dispose()
```

### 5.1 输入

给候选证据（指纹、样例命令、错误摘要、命中数、会话数、天数、涉及仓库数 `repoCount`），并附带当前已生效的精简规则行列表（按 `user evolved → project evolved → user agents → project agents` 优先级提取，确保自进化规则永不被长项目文档挤出截断上限）。
模型若判断某候选已被已有规则语义覆盖，直接跳过不输出，避免同一类问题换个命令骨架反复长出同义规则；仍保持只新增一行、不自动改写或删除既有规则的安全边界。

### 5.2 输出契约

严格 JSON 数组：

```json
[{"fp":"...","scope":"user","kind":"agents",
  "anchor":"## Shell 与命令执行",
  "text":"Windows CMD 无 head/tail/grep/sed；文本检索用 findstr。",
  "rationale":"3 个会话 5 次命中"}]
```

硬约束（写进 prompt，读侧再校验）：

- ≤200 字符、≤2 行；
- 必须含具体命令或明确禁令；禁止「注意 / 尽量 / 建议 / 考虑 / 最好」；
- 只能新增一行或替换一行，禁止整体重写；
- 每条必须引用候选集里存在的 `fp`（防幻觉）。

### 5.3 读侧校验

逐条校验，失败**丢弃该条**：合法 JSON、字段类型、长度、禁用词、
`fp` 在候选集内、与现有条目重复检测。

`anchor` 不存在时降级为「追加到文件末尾」，不丢条目。
证据由后端按候选指纹从原始记录补齐，最多 3 条；模型输出的 evidence 一律忽略。

## 6. 写入

### 6.1 目标选择

| 内容 | 落点 | 上限 |
|---|---|---|
| 跨项目环境事实 | `~/.omp/agent/AGENTS.evolved.md` | 150 行 / 6KB |
| 项目约定 | `<cwd>/.omp/AGENTS.evolved.md` | 200 行 / 8KB |

自进化**只写** `AGENTS.evolved.md`（`context_files::EVOLVED_KIND`），
`kind` 由后端定死、不信模型输出；手写 `AGENTS.md` / `RULES.md` 一律不碰。
`validate_suggestion` 的 kind 白名单只放行 `evolved`，其余整条丢弃。

`AGENTS.evolved.md` 靠 `AGENTS.md` 里的一行 `@path` 导入生效
（`ensure_import` 每次写入前确认，缺则追加）。omp 的 `@path` 导入按包含它的文件
解析相对路径：两者同目录（用户级 `~/.omp/agent/` 或项目级 `.omp/`）用 `@AGENTS.evolved.md`；
若项目级手写 `AGENTS.md` 位于仓库根目录而专属文件在 `.omp/AGENTS.evolved.md`，
则必须用 `@.omp/AGENTS.evolved.md`（写错成 `@AGENTS.evolved.md` 时会自动迁移修正）。
嵌套最多 5 层；实测两个文件的内容同时进入上下文。

**导入行的存亡由后端兜底，不靠用户自觉。** 除 `ensure_import` 外，
`save_context_file_impl` 对 `kind == "agents"` 的每一次落盘都会用
`ensure_import_line`（纯函数版）补回该行，`restore_context_backup` 回滚到
「还没挂接自进化」的旧快照后也会补。覆盖面：设置页保存、「优化提示词」写回、
秒级快照回滚、演化写入。缺了这层，任何一条直接覆盖 `AGENTS.md` 的路径
（包括把该行当普通段落交给模型的优化流程）都能让全部自进化规则静默失效。
「优化提示词」侧另有一层：`splitImportLine` 把该行从模型输入与改写中摘出，
写回时按原样拼回，模型既看不到也无从确认它。

### 6.2 事务

```
1. resolve 目标路径（复用 context_files 的候选与遮蔽逻辑）
2. 文件存在且不可读 → 拒绝
3. baseRevision 比对（content_revision）；不一致 → 拒绝，提示重新加载
4. 预算检查：超限则拒绝并提示先清理（v1 不做自动归档）
5. 在内存中插入（anchor 小节末尾 / 文件末尾）
6. save_entry → 内部走 backup_before_write(10) + atomic_write
7. 把建议状态置 applied，记录 appliedAppBuild / appliedOmpVersion 并回写 suggestions.json
8. log::info! 记录落点与指纹
```

冲突错误带 `conflict:` 前缀（`context_files::CONFLICT_MARKER`），前端据此走 i18n
而不是把 Rust 的中文塞进英文界面。

### 6.3 预算

写入后行数与字节数超限即拒绝，返回当前值与上限，让用户先删。
自动归档（`AGENTS.md.archive.md`）留给后续版本。

## 7. 存储

```
<app_data>/omp/evolution/
├── state.json          # {enabled, files:{path:{size,mtimeMs}}, lastScanAt}
├── raw.jsonl           # 清洗后的失败记录（按来源文件整组替换，支持增量重扫）
└── suggestions.json    # 建议 + 状态（proposed/applied/rejected）+ rejectedFps
```

- 审计走 `log::info!`（应用日志已有保留期清理），**不开** `evolution-log.jsonl`：
  v1 的写入动作只有一条（`evolution_apply`），且 `applied` 状态本身就在
  `suggestions.json` 里，再存一份日志只是同一事实的第二处来源。
- 写入全部走 `file_storage::atomic_write`，写前 `backup_before_write`
  （state 5 份、raw 3 份、suggestions 5 份）。
- 拒绝的 `fp` 记入 `rejectedFps`，永久不再提议。
- 已应用/停用指纹不再进入候选；原始失败记录继续保留，供应用前后统计使用。

### 7.1 扫描上限

| 项 | 值 | 理由 |
|---|---|---|
| 会话文件数 | 400（按 mtime 倒序） | 本机 225 个会话即 ~316MB，全量扫不可接受 |
| 单文件体积 | 64MB | 超长会话多为长跑，读取成本不划算 |
| 文件年龄 | 90 天 | 更早的「习惯」早已改掉 |
| `raw.jsonl` | 无上限 | 条数由上面的扫描范围自然约束（历史实测约 100 条/15 会话） |

## 8. 命令清单

| 命令 | 作用 |
|---|---|
| `evolution_status` | 开关、上次扫描时间、已扫描文件数、累计记录数、待审阅数 |
| `evolution_scan` | 扫描会话文件，返回候选证据（窗口 90 天，阈值 3/2/2） |
| `evolution_set_enabled` | 开关 |
| `evolution_list_suggestions` | 读取建议与黑名单，并为 applied 条目计算 impact |
| `evolution_save_suggestions` | 保存蒸馏产物（逐条校验，返回 `(保存数, 丢弃原因[])`） |
| `evolution_apply` | 应用一条建议到 `AGENTS.evolved.md`（revision 校验 + 预算检查） |
| `evolution_reject` | 拒绝一条建议并记入黑名单 |
| `evolution_set_auto_enabled` | 自动写入开关（默认关） |
| `evolution_auto_state` | 上次自动运行日期/摘要/错误，以及今天是否该跑 |
| `evolution_auto_scan` | 自动路径扫描：窗口 7 天，阈值 5/3/3 |
| `evolution_auto_apply` | 自动写入：直接落盘，单轮 ≤3 条，失败原因回流 |
| `evolution_blocklist` | 黑名单（指纹 + 最近 3 条证据） |
| `evolution_block` | 拉黑指纹，已写入的规则同时从文件移除 |
| `evolution_unblock` | 解除拉黑，相关条目回到待审阅 |
| `evolution_delete_suggestion` | 物理删除记录（已应用的会一并从文件移除） |
| `evolution_disable` | 停用：从文件移除，记录保留 |
| `evolution_enable` | 重新启用：按原锚点插回 |
| `list_context_backups` | 秒级快照列表 |
| `read_context_backup` | 预览一份快照 |
| `restore_context_backup` | 回滚（回滚前再存一份） |
| `prune_context_backups` | 清理到 20 份 |
| `snapshot_context_file` | 写盘并留「此刻」快照（优化按钮用） |

全部走 `spawn_blocking`。演化侧所有写操作持同一把 `STORE_LOCK`（状态与建议库整体串行），
上下文文件写入持 `WRITE_LOCK`（revision 比对与写盘之间不能有第二个写者）。

## 7.2 自动写入

每天首次启动应用后延迟 30 秒跑一次（`src/services/omp/evolution-engine.ts`）：

- 判断依据是 `state.lastAutoRunDate != 今天`，**不是 cron**——需求是「每天首次开机」，
  应用整天开着不会在午夜突然改用户提示词；
- 自动运行到期判定要求总开关与自动开关同时开启（`enabled && autoEnabled`）；总开关关闭时禁用自动写入区操作并停止后台触发；
- 自动扫描只增量更新近 7 天会话并在聚合时取近 7 天窗口，**不裁剪 90 天历史库**（仅淘汰超 90 天、已删除或超出 400 文件封顶的最老记录），避免把成效基线洗空且防止历史库无限膨胀；
- 主动拆分 `issueCategory`：**应用/环境与工具诊断（`app_env`）**（`missing_exec`、MCP 工具重复报错、`port_busy`）与 **会话行为习惯（`session_habit`）**；每日无人审核自动写入仅沉淀已归类（排除 `#other`）的 `session_habit`，`app_env` 留在面板诊断区提示前往 MCP 配置、排查环境或手动兜底；
- 会话解析同步捕捉同会话失败后 1~2 次同类调用内改写成功的 `recoveryCmd`（供蒸馏优先提炼实证替代写法），并按「自然日|omp 主版本」累计工具调用总数，供成效统计计算**每千次调用发生率**及健康度（`effective` / `stale_zero` / `ineffective` / `insufficient`）；
- 自动写入与手动保存 `project` 规则时，均按该指纹全部匹配记录的去重 `cwds` 判定共识目录并留存 `targetCwd`，同时拒绝写入已不存在或临时/worktree（如 `.omp/wt/`、`tmp`）目录；跨多个仓库或仅来自临时/已删目录时自动收敛为 `user`；停用、重新启用、删除与拉黑均优先回溯 `targetCwd`（或老条目的 `targetPath`）定位原仓库，避免跨工作区操作留下孤儿规则；
- 增量缓存 `FileStamp` 记录 `recordCount`：0 条有效记录的干净会话直接命中缓存不再重复读盘，有记录文件在 `raw.jsonl` 条数不符时自动重扫；
- 当日无达标候选、版本过滤不完整跳过、或蒸馏正常结束无产出时，均更新 `lastAutoRunDate = 今天` 与摘要（先判无候选、再判版本过滤完整性，前后端同序），防止同日反复空扫；仅蒸馏异常抛错时不落日期以便下次启动重试；
- 跨天不补跑；失败只写 `state.lastAutoError`，不弹错误框打断用户；
- 阈值提高到 5 次 / 3 会话 / 3 天（无人审核兜底），单轮最多 3 条；
- `versionFilterComplete=false`（当前 omp 版本未知或晋级候选含未知版本样本，不再被未达阈值的孤立旧记录连坐）时跳过蒸馏与写入；
- 预算超限不写盘，条目转 `proposed` 等人工处理，不静默丢弃。

## 9. 前端

### 7.3 成效口径（impact）

`evolution_list_suggestions` 为 applied 条目读取同指纹、同应用主版本的原始记录，
按 `appliedAt` 前 7 天为基线、后最多 7 天为观察期计算：

- `beforeCount` / `afterCount`：两个半开窗口 `[appliedAt-7d, appliedAt)`、
  `[appliedAt, appliedAt+7d)` 内的失败次数，观察期只计已经过去且已被最近一次扫描覆盖的记录；
- `beforeDays` / `afterDays`：窗口内经过的 UTC 自然日数（含 applied 当天，最多 7 天），
  没有失败的日期也计入分母；历史条目缺少 `appliedOmpVersion` 时观察期记为 0；
- `beforePerDay` / `afterPerDay` = 次数 / 对应窗口日数；
- `changePercent` = `(1 - afterPerDay / beforePerDay) * 100`；基线为 0、扫描未覆盖
  完整 7×24 小时观察期、观察不足 7×24 小时或缺少应用版本时为 null。正值表示下降，
  负值表示上升；长期未扫描时不得把“没有新记录”解释为 100% 改善。
- impact 只在读取时计算，不写回 suggestions.json。

这只是**相关性**，不是因果：模型、项目、任务难度、会话量和 omp 自身变化都可能影响
失败数。样本不足时 UI 明确显示“样本不足”，不得把 null 当作 0% 或宣称规则有效。

设置页 `context` 分区底部追加「演化建议」区块（`EvolutionPanel.vue`），
与 `ContextFilesPanel` 并列渲染（不进 `KeepAlive`：面板没有编辑器草稿）。

| 区域 | 内容 |
|---|---|
| 头部 | 标题 + 开关（`MyToggle`）、说明、上次扫描时间、会话目录、两个按钮 |
| 自动写入 | 开关（首次开启走 `confirmDialog` 明示风险）、「立即运行一次」、上次运行摘要与错误 |
| 候选证据 | 每条：指纹、命中次数、会话/天数分布、最多 3 条样例命令与错误 |
| 规则草案 | 蒸馏产出先在这里确认（可编辑正文），点「保存草案」才交给 Rust 校验落库 |
| 待审阅 | 作用域 + 目标文件、可编辑正文、接受 / 拒绝 |
| 已生效规则 | 落点 `路径:行号`、生效 omp 版本/应用构建、应用前后次数与日均变化、证据展开、停用 / 删除 / 永久拉黑 |
| 已停用 | 正文 + 重新启用 / 删除 |
| 永久黑名单 | 指纹 + 最近失败证据 + 解除 |

开关关闭时两个手动按钮禁用——扫描与蒸馏在 Rust 侧都会拒绝执行，前端先挡住避免无谓报错。

### 9.1 文件拆分（手工 vs 自进化）

自进化只写 `AGENTS.evolved.md`，手写正文留在 `AGENTS.md`，靠后者末尾一行
`@AGENTS.evolved.md` 挂接（omp 的 `@path` 导入，相对路径按包含它的文件解析）。
拆分前写在手写文件里的历史条目不做回收：`evolution_disable` / `delete` / `block`
遇到 `kind != evolved` 的条目会明确拒绝并提示手工清理。

导入行由 `context_files::ensure_import` 在每次写入前确认存在——
缺了它专属文件写得再对也不生效，而面板上看起来一切正常。

### 9.2 跨面板刷新

`src/services/omp/context-events.ts` 用 window 事件广播写入：

- `ContextFilesPanel.save()` 成功后 emit；
- `EvolutionPanel.act()` 停用/启用/删除/拉黑后 emit；
- 两个面板都订阅（上下文面板同时挂 `onActivated`——它被 `KeepAlive` 缓存，
  只挂 `onMounted` 的话切回来仍是打开那一刻的旧列表）。

两个面板没有父子关系也不共用 store，用一个事件做最小耦合，比引入全局 store 便宜。

提示位置遵循项目 `AGENTS.md` 的通知规范：

- 扫描完成且有候选 → **右上角通知**（异步事件，用户可能不在看）
- 自动写入完成 → **右上角通知**
- 接受 / 拒绝 / 保存 / 停用 / 删除 / 拉黑完成 → **toast**
- 校验失败原因（可能多条）→ **右上角通知**（warning）
- 首次开启自动写入 → **居中对话框**（需要用户决策）
- 删除、回滚、开启自动写入这类不可逆动作 → `confirmDialog`
- 保存上下文文件时的 revision 冲突 → toast + 自动重新加载

i18n 词条必须 `zh.ts` / `en.ts` 同步（parity 测试会校验）。
失败话术统一用 `common.actionFailed`，不新增 `omp.actionFailed`。

### 9.3 上下文提示词优化与回滚

`ContextOptimizeDialog.vue` + `src/services/omp/context-optimizer.ts`：

1. 点「优化提示词」→ `snapshot_context_file` 先写盘并留一份**秒级**快照；
2. `reviewContext` 按段落产出逐条意见；
3. 每条确认 / 驳回（驳回可填意见，`reviewContext` 只看被驳回的段落重新生成）；
4. `rewriteContext` 整份重生成，`verifyUnconfirmed` 做**整段精确**比对——
   未确认段落必须原样存在，否则退回本地逐段拼接（100% 保真，只可能不如模型通顺）。
   `@AGENTS.evolved.md` 挂接行由 `splitImportLine` 全程摘出：不进模型输入、
   不进改写、不参与确认，写回时按原样拼回（模型输出按 body 序号解释，
   `bodyIndexToOriginal` 负责映射回原文序号）。

秒级快照与 `backup_before_write` 是两套：后者按天命名、同日互相覆盖，用作「上一个版本」；
前者一次操作一份（同秒撞名加 `-2` 后缀）、可逐条挑着回滚，保留 20 份。

## 10. 验证

- Rust 单测：指纹归一（含多字节文本）、噪声过滤、脱敏、宽容解析、阈值边界、插入位置、预算、建议校验，
  以及版本过滤/未知版本保留标记、应用指纹排除、`runtime.version` 逐行回落、成效窗口与样本不足。
- `pnpm check` 已包含 `test:rust`（全量门禁）。
- `node scripts/install-git-hooks.mjs` 安装 pre-commit：**只跑 `pnpm test:rust`**。
  仓库当前有存量失败（vue-tsc 19 行、`tests/omp-sidebar` 2 个用例），
  直接挂 `pnpm check` 会让每次提交都被存量问题挡住；等存量清完再改成 `pnpm check`。
- 前端单测：`tests/omp-evolution.test.ts`（蒸馏输出的围栏剥离 / 数组提取 / 字段收敛 / 手动证据最多 3 条）、
  `tests/omp-context-files.test.ts`（含 revision 回传断言）。
- 端到端：内置 `real_scan` 测试（`--ignored`）读真实会话文件。实测结果：
  226 个会话文件 → 1071 条失败记录 → 候选含
  `dir` 系列 96 次 / 37 会话 / 10 天、`powershell -NoProfile` 系列 35 次 / 14 会话 / 7 天、
  `node -e` 系列 31 次 / 17 会话 / 6 天。三组恰好对应本项目 AGENTS.md 已记录的三条 Windows 约束。

  ```bash
  cargo test --manifest-path src-tauri/Cargo.toml --lib -- --ignored --nocapture evolution::tests::real_scan
  ```

## 11. 已知限制

- **Profile 未支持**：`capabilities::agent_dir()` 硬编码 `~/.omp/agent`，
  不识别 `OMP_PROFILE` / `PI_CODING_AGENT_DIR`。使用 profile 的用户会读写错目录。
  这是既有缺陷，演化链路沿用同一路径，不额外放大。
- **仅 Windows 场景优先**：噪声过滤与环境事实以 CMD/PowerShell 为主。
- **候选只覆盖命令行工具**：`edit` / `write` 的失败多为代码问题，不是习惯。
- **自动应用严格限版本**：当前 omp 版本未知或候选含未知版本样本时自动链路跳过；
  手动审阅仍可基于带标记的候选决定是否保存。
- **成效不是因果**：仅比较同指纹、同 omp 版本在规则应用前后的失败数；任务难度、
  会话量、模型与项目变化都未控制，观察期未满或基线为 0 时不计算变化幅度。
- **不产出 TTSR 规则**：`~/.omp/agent/rules/*.md` 的运行时拦截是更强的形态，
  但需要手写正则，误报代价高。后续若要自动产出，必须先在 UI 里展示正则与命中样例。
- **项目级去重依赖工作区**：`evolution_save_suggestions` 需要 `cwd` 才能读到
  `<工作区>/.omp/AGENTS.md`；没有工作区时项目级条目会被拒绝而不是重复写入。

### 11.1 实现时踩过的坑（回归测试已覆盖）

| 坑 | 症状 | 现状 |
|---|---|---|
| 按字节切分归一后的命令 | 中文路径/错误文案处 panic（`not a char boundary`） | `shell_skeleton` 改 `char_indices` |
| 占位符用 `<path>` | 其中的 `>` 被当成重定向符，指纹算错 | 改用 `PATH` / `NUM` 两个普通词 |
| 凭据值跨空白 | `Authorization: Bearer x` 只遮前半段 | 引入遮罩态，遇 shell 分隔符才停 |
| 枚举与变体同名 | `Redacted::Redacted` 让 match 分支解析到类型上报错 | 枚举改名 `TokenCheck` |
| `MyTag` 用 `variant` | Element Plus 无该属性，徽标静默丢样式 | 改 `type` |
| `MyToggle` 用 `label` | 同上，开关无标签 | 改 `activeText` |
| 只按时间戳增量 | `raw.jsonl` 被删后那批文件永久漏采 | 时间戳与记录存在性都要满足 |
| `insert_rule` 无去重 | 重复点「接受」/ 手工加过同一行 → 写出重复规则 | 写入前按归一化行去重；`applied` 状态幂等 |
| 导入行只由 `ensure_import` 在写入前补 | 用户在 `AGENTS.md` 里删掉该行（或「优化提示词」把它当普通段落交给模型）→ 全部自进化规则静默失效，面板却显示正常 | `save_context_file_impl` 对 `agents` 每次落盘都补；回滚旧快照后也补；优化流程把该行从模型视野摘出 |
| `read_suggestions` 解析失败时静默返回空表 | 「保存草稿」把「空表 + 新条目」整份写回，已生效规则与黑名单一起蒸发，只看到一条普通成功提示 | 改为返回 `Err`，面板把错误显示出来 |
| `remove_applied_rule` 找不到原文时返回 `Ok(())` | 用户改过措辞的规则行永久残留在文件里，且不再有任何 applied 记录指向它；重新启用还会再插一份 | 改为报错并指出文件路径；空文件/文件不存在才放行 |
| `evolution_block` 先移除文件再记黑名单 | 任一 scope 移除失败 → 整个拉黑回滚，fp 没进黑名单，改天又被提议 | 移除与记黑名单解耦：黑名单必写，移除失败只回传原因 |
| `git rev-parse --git-dir` | 在子目录/worktree 返回相对路径，钩子装到错误位置 | 改用 `--absolute-git-dir` |
