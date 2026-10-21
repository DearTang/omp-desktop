# 工作区改动代码审计报告（ocr delegate 模式）

- **日期**：2026-09-23
- **工具**：`@alibaba-group/open-code-review` v1.12.8（`ocr delegate preview` 圈定范围 + `ocr delegate rule` 解析规则，5 个审查子代理按模块分工执行）
- **范围**：未提交工作区改动，31 个可审查文件，+2278 / -232（tests 与 .md 被 ocr 默认排除）
- **总体结论**：无 P0；7 个 P1（集中在失败路径的状态一致性、schema 同步、交互破坏性默认值），整体代码质量高

> **修复状态（2026-09-23）**：7 个 P1 已全部修复（P1-1 记账延后提交 / P1-2 awaitingResponse 守卫 / P1-3 type.ts 补键 / P1-4 三态确认 / P1-5 extension_error 三件套 / P1-6 扫盘归档 / P1-7 quota 入口迁至 ModelsPanel）；P2 已修 code||'-' 死代码、runPlanConfirm 纯文本、注释修正、OmpI18nKey 收窄，另修复审计漏掉的 confirmText 键名无效问题。typecheck + 508 测试全过。其余 P2（键名重命名、composable 抽取、i18n 迁移告示等）保留待后续。

---

## 🟡 P1 重要（建议合入前处理）

### 1. 模式指令记账先于发送提交，发送失败不回滚 → 会话模式静默失效
- 位置：`src/views/workbench/components/composer-extras.ts:254-261`
- `buildMessage` 在纯拼装阶段就写 `session.modeSignature` / `modeDirectiveSent`；所有调用方（`ComposerBar.vue:472` submit、`:492` submitInterrupt、`workbench/index.vue:801` sendWelcomeMessage、`ComposerBar.vue:336` enqueueCurrent）都是先 build 后 send，失败只 toast 不回滚。结果：指令没进 omp 上下文，但签名已更新，后续消息永不补发——切档位后首条消息发送失败，该会话此后全程无模式约束且无提示。
- 修复：buildMessage 拆纯拼装，记账移到 `prompt` 成功后提交；或各 catch 回滚两个记账字段；队列只存原文、出队时再 build。

### 2. 「按计划执行」在 awaitingResponse 窗口可重复触发
- 位置：`src/views/workbench/index.vue:874-882` + `TranscriptPane.vue:383-390`
- 守卫与按钮 `:disabled` 只看 `status.streaming`，而 `prompt()` 成功到首个流式帧之间可达数秒，快速双击会发出两条 followUp。
- 修复：守卫与禁用条件加 `|| status.awaitingResponse`。

### 3. type.ts 漏录 4 个 `outputLang*` 词条（schema 与词条不同步）
- 位置：`src/languages/type.ts` omp 段（`defaultsHint` 与 `smartPlanToggle` 之间应补）
- zh/en 均新增 `outputLangLabel / outputLangHint / outputLangZh / outputLangEn`，schema 缺失；`ompSettings.ts:142` 的字面量键类型因此失去编译期校验来源。本次新增的其余全部键都已同步，唯漏此 4 个。

### 4. ModelsPanel 离开确认把 ESC/关闭/点遮罩全部当成「丢弃草稿」
- 位置：`src/views/settings/components/ModelsPanel.vue:106-117`
- `confirmDialog` 的 cancel action（ESC、关闭、遮罩）与「不保存」按钮统一 resolve false，`if (!save) return true` 放行离开 → 手滑 ESC 即静默丢弃全部草稿，且对话框文案无丢弃警告。
- 修复：透传 `distinguishCancelAndClose: true` 让 close/ESC 走「留在原地」，或恢复三态语义。

### 5. `extension_error` 收尾的回合沿用上一次模型失败的旧错误码/报文做重试判定
- 位置：`src/services/omp/transcript.ts:785-789`（存量缺口）+ `:951`（新增 `lastErrorText` 放大）+ `src/services/omp/auto-retry.ts:190-196`（新增消费）
- `lastErrorStatus / lastFailureAt / lastErrorText` 三件套只在 `message_end + stopReason=error` 路径成批写入；`extension_error` 分支只置 `lastRunFailed`，三件套跨回合常驻 → 回合 A 失败、重试成功、回合 B 以 extension_error 收尾时，拦截/重试逻辑拿到 A 的旧码与旧文本误判。
- 修复：`extension_error` 分支补写成批状态（`lastFailureAt = Date.now()`、`lastErrorText = state.lastError`、`lastErrorStatus` 按需提取）。

### 6. `archiveProject` 依赖侧栏已加载列表（300 条上限），超限会话不进回收站却会被 30 天删除
- 位置：`src/stores/modules/omp-projects.ts:188-196`（调用方 `WorkbenchSidebar.vue:384`）
- JSDoc 承诺「全部会话进回收站」，实现遍历的 `group.tasks` 来自 `listSessions(300)` 截断的列表；全局会话超 300 时窗口外的该项目会话不进回收站、被整组隐藏，30 天后仍被 `deleteProjectForever` 的全量扫描删除——与确认弹窗「可在回收站找回」矛盾。
- 修复：像 `deleteProjectForever` 一样 `listSessions(1000, true)` 扫盘归档；至少在 JSDoc/弹窗文案写明只归档已加载会话。

### 7. quota 配置唯一入口被删，消费端仍在运行（已知意图的过渡缺口）
- 位置：`src/views/settings/index.vue:594-632` 删除区
- `zhipuApiKey / zhipuInternational` 已无任何 UI 可编辑，而 `App.vue:186-214` 仍在启动轮询、托盘/悬浮球仍展示配额，失败静默。staging 已声明要在模型管理重建入口，但本次 ModelsPanel 改动未包含。
- 建议：新入口本版本落地，或发布前给托盘配额菜单加「去配置」引导。

---

## 🔵 P2 建议（按模块去重后）

**功能正确性 / 时序**
- 档位切换不撤销旧指令：从 `plan|false` 切 `edit|true` 时 plan 的「不要创建/修改/删除文件」残留，与智能附录矛盾（`ompPrompts.ts:70` 恢复指令只在 keys 为空时补发）。
- `isPlanMessage` 用 `includes` 子串匹配，正文任意位置出现 `## 实施计划` 即挂计划卡片并出可点击按钮（`TranscriptPane.vue:45-49`）；建议行首锚定 + 大小写容错 `/^#{2}\s*(实施计划|implementation plan)\s*$/im`。
- `runPlanConfirm` 借道宿主 `extras.buildMessage`，欢迎页残留附件会拼进确认消息（`workbench/index.vue:878`）；确认消息直接 `session.prompt(t('omp.planRun'), 'followUp')` 即可。
- 首条消息发送失败回填草稿可能串台到当前展示的其他会话；图片附件失败后不回填（`workbench/index.vue:807-817`）。
- `adoptSessionFileId` 缺 `session.isDisposed` 早退；`router.replace` 未展开 `...route.query` 丢其余参数（`workbench/index.vue:738-757`）。
- 队列消息入队即拼死指令文本并记账，出队前切档位会旧指令「迟到」（`ComposerBar.vue:333-341`）；队列只存原文即可。

**配置 / 命名一致性**
- 滑杆边界 40/100 硬编码，与 `appearance.ts` 导出的 `OPACITY_MIN_PERCENT / OPACITY_MAX_PERCENT` 重复（`settings/index.vue:744,750`）。
- `uiOpacity → uiSolidity` 换键无迁移，手动调过透明度的老用户设置重置一次（`global.ts:49`）；建议更新日志注明。
- `autoRetryBlockPresetOverload` 键名（过载）与文案（停用/无权限）错位；预设关键字 `'无权限'` 命不中「账号已被停用」（`zh.ts:1430` / `AutoRetryPanel.vue:55`）。
- `OMP_OUTPUT_LANGUAGE_LABEL_KEYS` 自造字面量类型，应复用 `Record<OmpOutputLanguage, OmpI18nKey>`（`ompSettings.ts:142-144`）。
- `settings/index.vue:92-98` 注释说「写入时归一」但 set 未归一（行为无害，改注释）。
- `quotaResetAt / quotaTrayReset` 孤儿键（HEAD 时即无消费方），建议顺带删。
- `smartPlanDirective` 魔法字符串比较（`composer-extras.ts:256`），建议集中常量或返回 `{key, params}`。

**健壮性 / 可维护性**
- `stripModeDirective` 的 `MODE_DIRECTIVE_MARKERS` 手工镜像 i18n 文案开头，文案改一字剥离即失效且无守护；指令文案含空行会把尾巴残留进气泡。建议单测锁定「marker 开头 + 不含 `\n\n`」。
- `code || '-'` 死代码：上游 `shouldRetryCode` 已保证 code 非 0（`auto-retry.ts:200`）。
- `archiveProject` 的 `sessions = []` 默认值会静默吞掉忘传参的调用方（复现连坐反例）；改必传让 TS 拦截（`omp-projects.ts:188`）。
- 用户自录正则在同步帧回调执行，存在 ReDoS 自伤可能（低风险，数据源是用户本人设置）（`auto-retry.ts:119-124`）。
- 三组默认模型选择器逻辑（设置页 / 欢迎页 / ComposerBar thinking）近重复，第三处出现前建议抽 `useDefaultModelPicker` composable。
- `agent.rs:166-181`：`append_system_prompt` 与用户手配 `cli_flags` 可能重复 flag，后者覆盖前者且无提示；建议文档/设置页提示互斥。
- `tokens.scss:182-197`：translucent 块头注释说「表面全族降轻纱」但 `--glass-bg-popup` 未覆盖（弹窗族保持更实）——注释与行为不符，确认是否有意并补说明。
- 杂项：`autoNameSession` 的 `_taskId` 参数已无用、`workbench/index.vue:1061-1067` 模板缩进漂移、`refreshTasksSoon` 三个 setTimeout 未清理、`WorkbenchSidebar.vue:374` `tasks` 可选性与调用源不符。

---

## ✅ 已验证无问题的重点

- **注入安全**：`--append-system-prompt` 经 `push_cmd_arg`（raw_arg + 引号双写）传给 `cmd /C`，注入内容为固定中英文案；非 Windows 走 `Command::args`；实测 omp CLI 支持 `--append-system-prompt=<value>`。
- **XSS**：`stripModeDirective` 输出全部走 `{{ }}` 文本插值，无新增 v-html 面。
- **token 数学**：16 处 `calc(基线 + (1-基线)*solidity)` 在 solidity=1 时精确收敛 1.0；`--ui-solidity`/`--ui-popup-solidity` fallback 与 `:root` 声明、store 默认三方一致；明暗两套主题均定义 `--glass-bg-popup`；旧 `--ui-transparency` 引用全库清零。
- **i18n**：zh/en 1589 键完全一致，新增键占位符两边匹配；智能计划标题双语均在 `PLAN_HEADINGS` 识别列表。
- **测试**：拦截规则 32 例（含真实 429 报文）、rekey/归档/透明度/模式指令等 65+ 相关用例全过；外观改造有契约测试（solidity=1 时 alpha 必须=1）。
- **并发时序**：`rekeyRunLog` 三步同步执行无双键窗口；KeepAlive + `onBeforeRouteLeave` 守卫方案经 vue-router 收集机制验证成立。
