# 14 · MyUI 审计结论与下一步操作

> 审计日期：2026-12-03
> 审计对象：ompDesktop 当前工作区（v2.2.1）与 MyUI `v1.49.3`
> 审计方式：静态代码审查 + 锁定版本的 Gitee tag 核对 + Edge 真实浏览器预览
> 本文保留审计结论，第 0 节记录本轮实际实施状态；第 1 至 3 节描述修复前证据。

## 0. 本轮实施状态（2026-12-03）

已完成：

- 审批键盘统一按真实 dialog 归属判断，form 支持 Esc 取消，叠层回归使用真实 MyDialog。
- MyDialog 内 EP 浮层恢复 `pointer-events:auto`；真实浏览器点击验证通过。
- 接入文档、分发文档、README 与 Showcase 已按固定 tag 包消费模式校正；`/demo` 跳到有效页面。
- `TranscriptRawOutput` 复用 `MyRawOutput`，保留 Rust 落盘与失败回退；落盘成功后不再挂载可展开原文。
- `MySelect` 使用完整 props 类型，移动端复选框具备 44px 命中区。
- MyUI `v1.49.1` / `v1.49.2` 上游修复三个契约缺口（Select 的 input 可访问名称、Dialog 自定义 footer 的 inner 容器、Checkbox 触屏命中区）与窄屏 footer 特异性，`v1.49.3` 新增 overlay 默认时长配置；应用集成本版并删除 `src/components/MyUI/MySelect.vue` 封装、`myui-compat.scss` 的 footer/checkbox/clear/toggle 补丁与 overlay 的 5s 改写包装。
- 21 处存量 `el-dialog` 全部迁移到 MyDialog，普通弹窗保留关闭行为，长操作进度继续禁止关闭。
- 新增 Playwright 桌面/移动门禁，覆盖溢出、控件名称、复选框命中区、下拉点击、插件弹窗与 Showcase 视觉基线。
- 新增 `pnpm build:web`：两端共享 `BUILD_ID`；Rust 构建读取 `dist/version.json`，正式包与测试包均对齐网页产物。
- 发布前校验双端产物同源，缺失网页产物默认拒绝；relay 切版后旧 `assets/*` 从 `previous/` 读取，缺失资源返回 404。
- 附件上传的网络异常确认同时比较文件名与体积，同名残包不再误判成功。
- 远程图片查看器保留应用实现，补齐双指比例缩放与中点锚定、单指拖拽兼容、44px 触控命中区、底部安全区和关闭后焦点恢复。
- 远程连接/更新横幅补齐顶部安全区，并以 `#app >` 选择器压过 reset 的 `position/z-index` 覆盖。
- token 文档明确应用外观、MyUI 基础 token 与 `_variables.scss` 的权威边界。
- 远程会话打开请求增加回归测试：真实订阅入口与注册表验证运行中会话按 sessionId 复用、历史会话读取索引。

本轮验证（v1.49.2 集成后，Edge 真实浏览器 + 双端构建）：

- 设置页 7 个 combobox 全部具备可访问名称（库内修复直接生效，不再依赖应用 DOM 补丁）。
- 复选框命中区：桌面 ≥24px、390px 触屏 44px（库内伪元素，应用补丁已删）。
- 插件「自定义安装」自定义 `#footer`：桌面按钮间距 8px、窄屏 12px，窄屏按钮等宽 154px / 高 48px，EP 相邻按钮的 12px margin 已中和。
- Playwright 门禁 9 passed（`旧 /demo 跳转` 为本轮前后都存在的既存 flaky，与本次改动无关）；应用 typecheck、受影响 300 项 Vitest、双端构建与 bundle 门禁通过；MyUI `pnpm check` 18 段通过（1672 项测试）。

剩余优化意见（按收益排序）：

1. **EP 存量按功能域继续迁移**：当前 569 个 `el-*` 标签 / 49 个文件（`el-dialog` 已清零，自定义 footer 的 38 个按钮已迁 `MyButton`）；高频项为 `el-button` 67、`el-input` 93、`el-option` 41、`el-switch` 34、`el-select` 34、`el-form-item` 33。
2. **两套 EP 外观来源收敛**：`myui/element-theme` 与应用 `element-theme.scss` 并存；EP 清零后应用侧文件的大半可删。
3. **巨型组件拆分与远程会话复用端到端验证**：见本节末尾「尚未完成」。

### 第二轮跟进（2026-12-04，MyUI v1.49.3）

- `pnpm check` 已补 `build:mobile`，本地全量门禁同时产出桌面与远程网页产物。
- MyUI v1.49.3 新增 `setOverlayDefaults({ toastDuration, notifyDuration })`；应用 `overlay.ts` 改为「导入即配置 5s、调用面直接再出口库实现」，删除逐次改写 options 的包装。
- 9 个文件的 20 个自定义 `#footer` 槽共 38 个 `el-button` 全部迁移到 `MyButton`；`element-theme.scss` 删除 EP 相邻按钮 margin 中和规则（迁移后已无匹配）。
- 验证：`pnpm test:typecheck`、受影响 185 项 Vitest、双端构建与 bundle、Playwright 9 passed（同一既存 flaky）；浏览器实测自定义 footer 桌面 8px / 窄屏 12px、等宽 154px / 高 48px。
- 剩余意见收敛为：EP 存量按功能域迁移（569 标签 / 49 文件）、两套 EP 外观来源收敛、巨型组件与远程会话端到端验证。

### 第三轮跟进（2026-12-15，MyUI v1.56.0）

- 依赖升级到 `v1.56.0`（commit `1ef4c15`），锁文件同步；`docs/09-distribution.md`、`docs/README.md` 的固定 tag 示例更新到 v1.56.0，升级步骤改为 `pnpm install --no-frozen-lockfile`。
- 消费端核对无需源码适配：MyCommandPalette 动态层级栈、MyDataTable/MyFilterBar 新增包裹层、危险确认框焦点变化与图标注册表再出口均未命中应用侧内部类/旧行为依赖。
- 本次只做依赖升级与消费端兼容合并；GenUI、library 规格、401 刷新、权限组合、MySplitPane 等新能力未接入。
- 验证：`pnpm test:typecheck`、双端构建、`check:bundle`（entry gzip 404601 B / 432000 B）、脚本单测 43 项、myui 相关 64 项通过；全量前端 4317 项中 12 项失败为与 myui 无关的既有失败（静态断言与交互测试漂移）。Edge 浏览器（dev 模式构建 + mock 数据）验证工作台、命令面板、定时任务弹窗 EP 下拉、插件弹窗 Esc、设置页、Showcase 列表/表格页与 390px 移动端均正常，无横向溢出与控制台错误。
- `pnpm test:browser` 受未提交的遥测首启「匿名使用统计说明」弹窗遮挡与 dev server 中途断开影响，需在遥测改动侧补测试适配后复跑。

尚未完成：

- 其余 EP 正文控件与按钮体系统一。
- 巨型组件拆分。
- 远程端运行中会话复用桌面 tabId 的端到端验证（当前已覆盖请求入口、注册表与路由意图，未覆盖 workbench watcher 的实际 resume 调用链）。
- 真实 Tauri 安装包、WebView2、PTY 与远程手机链路验收。

## 1. 结论摘要

**MyUI 已能支撑 ompDesktop 的日常使用，当前主要矛盾不是组件数量不足，而是集成治理、文档可信度和真实浏览器验收没有跟上。建议保留 MyUI 作为主组件体系，先修高风险交互与错误文档，再逐步收敛重复实现和 Element Plus 存量；不建议立即大版本升级或整体重写。**

| 维度 | 结论 | 判断 |
|------|------|------|
| 组件能力 | 通用后台、表单、弹层、表格、导航、媒体和看板能力足够 | 满足 |
| 应用集成 | 主路径已使用 MyUI，但仍同时维护 Element Plus 和较多应用侧补丁 | 部分满足 |
| 文档建设 | 有设计规范和契约测试，但接入、分发和演示文档已漂移 | 不满足 |
| 开发效率 | Mock 预览、类型检查、远程门禁有效；缺少真实浏览器回归，升级步骤过于手工 | 部分满足 |
| 功能完整度 | 日常核心场景可用；移动端仍有局部命中区问题，高风险审批缺少可靠的叠层键盘验收 | 基本满足 |
| 发布链路 | 远程网页产物可能未随本次源码重建，relay 切版后旧资源回退不完整 | 不满足 |
| 升级条件 | 当前锁定版本即远端最新 tag；应先反馈库级契约问题，再发补丁升级 | 暂不升级大版本 |

### 1.1 审计证据规模

- 应用共 183 个 Vue 文件；排除 demo/showcase 后，业务代码中出现 1317 个 MyUI 组件标签，覆盖 130 个文件。
- 业务代码仍出现 410 个 Element Plus 标签，分布在 35 个文件；其中 `el-dialog` 21 个。
- 测试共 334 个文件，132 个包含组件挂载，61 个直接读取源码做静态断言；没有应用级 Playwright、axe 或视觉回归脚本。
- 远端 MyUI 最新 tag 为 `v1.49.3`，应用安装版本与锁文件一致（v1.49.0 → v1.49.3 的契约修复与 overlay 默认时长已集成）。

### 1.2 真实浏览器结果

在 Edge 中打开 `pnpm exec vite --port 5188 --strictPort` 的 Mock 预览，检查工作台和设置页：

- `1440×900`：工作台与设置页均无横向溢出。
- `390×844`：工作台与设置页均无横向溢出；主要操作按钮达到 44px。
- 设置页可见交互控件均有可访问名称（按文本、`aria-label`、`aria-labelledby`、`label` 或标题判断）。
- 发现 `MyCheckbox` 在 390px 下按钮本体为 21px 高，没有伪元素命中区扩展；`MyToggle` 的轨道通过 `::after` 扩展到约 48px 高，不属于同一问题。
- 发现 MyDialog 内的 Element Plus 下拉被 Reka 的 body 指针锁挡住：下拉可见，实测点击选项不生效并穿透到下层控件。
- 应用加载完成后控制台无未处理异常或错误帧；首次冷启动时的请求中止是开发服务器依赖优化造成的瞬时状态，不计为产品缺陷。

## 2. 已确认问题

### P0-1：审批弹窗的键盘归属仍按旧 `.el-dialog` 判断

**证据**

- `src/views/workbench/components/UiRequestDialog.vue:990-999` 使用 `.el-dialog` 查找当前弹层。
- 同一组件实际渲染的是 `<MyDialog>`：`src/views/workbench/components/UiRequestDialog.vue:1592`。
- `onSelectKeydown` 没有上层弹层归属判断：`src/views/workbench/components/UiRequestDialog.vue:411-439`。
- `onFormKeydown` 没有 Escape 分支：`src/views/workbench/components/UiRequestDialog.vue:1052-1105`；但 form 页脚明确提示 `Esc 取消`：同文件 `2064-2068`。该 MyDialog 未开启 `dismissable`，库也不会代为关闭。
- 现有回归测试手工创建 `.el-dialog` 作为“外部弹窗”：`tests/omp-audit-regressions.test.ts:497`，没有覆盖真实的 `.my-dialog` 场景。

**影响**

- ask 上方再打开一个 MyDialog 时，焦点在外部弹窗容器上的方向键、空格、Enter 或 Esc 可能被 ask 的文档级监听接管。
- form 提问按 Esc 不会取消，会话继续等待用户操作，但界面文案承诺了 Esc。
- select 审批上方打开搜索或命令面板时，Esc 可能既关闭搜索又取消审批。
- 同屏存在存量 `el-dialog` 时，ask 的按键处理可能被错误阻断。
- 现有测试仍能通过，因此这是一个测试盲区。

**下一步**

1. 将归属判断统一到真实弹层根，例如 `[role="dialog"]`，或在过渡期同时兼容 `.my-dialog` 与 `.el-dialog`；select/ask/form 三条键盘路径都要判断“事件属于当前层”。
2. form 补 Escape 取消分支，只发送一次 `cancelled:true`。
3. 回归测试必须使用真实 `MyDialog` 作为外部弹层，验证 Esc 和 Enter 不会作用到下层 ask；另测 select 上方打开命令面板时 Esc 只关闭面板。
4. 验收：ask 打开时，外部 MyDialog 内的按键只作用于外层；form 按 Esc 能取消；焦点回到 ask 时，方向键、空格、Enter、Esc 恢复。

### P0-2：接入文档仍描述“复制 MyUI 源码框架”，与包消费模式冲突

**证据**

- `docs/README.md:3-7` 仍称框架本体在 MyUI 的 `src/`，新项目复制起步。
- `docs/README.md:65-83` 要求复制 `main.ts`、`styles/`、`layouts/`、`stores/`、`api/index.ts` 等。
- `docs/06-conventions.md:31-35` 仍要求先 `cd web`；`docs/05-components.md:9-44` 列出的 `src/components/MyUI/MyIcon.vue`、`MyDataTable.vue` 等本地文件并不存在。
- 实际接入是固定 tag 的包：`package.json:46`、`src/components/MyUI/index.ts:1-6`。
- `docs/09-distribution.md` 是未进入文档索引的旧副本，仍写 `v1.9.17`、EP 图标 peer、旧 `promptDialog` 和 `ElUpload`，其应用模板命令指向不存在的 `.agents/skills/create-myui-app/...`：`docs/09-distribution.md:9-18,28,36,49,140,146,167`。

**影响**

- 新开发者按文档启动会复制出第二套框架，或安装错误的依赖组合。
- 样式加载顺序遗漏 `myui/styles`、`myui/element-theme`、`myui-compat.scss`，会重现 SVG 图标尺寸失控、弹窗 footer 间距和移动端热区问题。
- 文档中的 `/api` 代理和 `src/api/index.ts` 已不存在，按步骤操作会直接失败。

**下一步**

1. 重写 `docs/README.md` 的接入章节，改为“安装固定 tag 的 `myui` 包 + 应用模板/壳层”，不再从 MyUI 源码复制组件。
2. 以 `src/main.ts:13-28` 和 `src/mobile/main.ts:25-36` 为唯一真实样式链，写清每一层的职责与顺序。
3. 处理 `docs/09-distribution.md`：要么删除并在文档索引指向 MyUI 仓库的 `docs/09`，要么完整更新到 `v1.49.0`。不要保留一份可被误用的旧副本。
4. 验收：新环境只按文档执行，不出现找不到文件、错误 peer、缺失样式层或 `/api` 代理。

### P0-3：远程端发布链路可能发布旧网页，或切版后旧 chunk 白屏

**证据：发布产物可能不是本次源码**

- `AGENTS.md:53` 要求共享代码改动后同时执行 `pnpm build` 与 `pnpm build:mobile`。
- `package.json:26` 的 `check` 只包含桌面端 `build`，不包含 `build:mobile`。
- 打包 skill 的默认 `buildScript` 是 `tauri:build`，其技能说明没有移动端构建步骤。
- 发布脚本只检查 `dist-mobile/version.json` 的 `semver`，不检查 `buildId` 或产物新鲜度：`scripts/publish-gitee-release.mjs:425-447`；目录不存在时直接跳过网页包：`:541-548`。
- 当前 `dist/version.json` 的 `buildTime` 为 `2026-12-03T06:31:38.380Z`，`dist-mobile/version.json` 为 `2026-12-03T06:02:19.608Z`；两者 semver 都是 `2.2.1`，但网页产物更旧。

**证据：relay 切版后旧资源拿不到旧文件**

- `docs/remote-access.md:220-225` 声称旧版留在 `previous/`，旧 chunk 不会 404。
- relay 静态解析只以 `currentDir` 为基目录：`deploy/remote-relay/relay.mjs:824-839`。
- 文件不存在时无条件回退到新版 `current/index.html` 并返回 200：`deploy/remote-relay/relay.mjs:1540-1560`。
- 版本切换确实会把旧版移入 `previous/`：`deploy/remote-relay/web-version.mjs:201-220`；测试只断言旧文件还在磁盘，没有发起 HTTP 请求验证旧 chunk 可读：`deploy/remote-relay/web-version.test.mjs:118-136`。

**影响**

- 共享前端改动后只跑打包 skill，安装器可能是新的，手机端网页仍是旧代码。
- 手机停留在旧页面时，relay 切换新版；旧页面请求旧 hash 的 `assets/*.js` 会收到新版 HTML，浏览器按模块脚本解析后白屏或路由加载失败。
- 干净机器没有 `dist-mobile` 时，发布脚本会成功但远程端永远不更新。

**下一步**

1. 发布前强制执行 `pnpm build:mobile`，桌面与移动端使用同一个 `BUILD_ID`；`dist-mobile` 缺失或 `buildId` 不一致时在安装器上传前失败。
2. relay 对缺失的 `/assets/*` 回退到 `previous/` 同路径文件；只有非资源路径才回退新版 `index.html`。
3. 增加真实 HTTP 测试：版本切换后旧 hash JS 必须返回原 JS 和正确 MIME，不能返回 HTML。
4. 验收：用旧版页面发起切版前后资源请求；正常夹具两个产物 `buildId` 一致，旧产物夹具在发布前被拦住。

### P0-4：MyDialog 内的 Element Plus 下拉可见但不可点击

**证据**

- MyDialog 使用 Reka Dialog；模态打开时 Reka 会给 `body` 设置 `pointer-events:none`：`node_modules/reka-ui/dist/shared/bodyPointerEvents.js:4-13`。
- Element Plus Select 默认 teleport 到 body：`node_modules/element-plus/es/components/select/src/select.mjs:199-201`；popper 自身没有恢复指针事件。
- 应用只覆盖了 EP 浮层背景、边框和模糊，没有设置 `pointer-events:auto`：`src/styles/element-theme.scss:315-344`。
- 当前受影响调用点包括定时任务表单：`src/views/workbench/components/ScheduleManagerDialog.vue:465-495`，以及模型编辑表单：`src/views/settings/components/ModelsPanel.vue:2857-2893`。
- Edge 实测：工作台 → 定时任务 → 新建定时任务 → 打开“归属项目”下拉后，`.el-popper` 与选项按钮的 `pointer-events` 都是 `none`；点击选项没有选中 `demo`，反而穿透打开了下方“周期”下拉。

**影响**

- 定时任务的项目、周期、星期等下拉无法正常选择，会误操作下方控件。
- 模型编辑中的输出 API、默认思考强度无法选择，属于设置中心核心路径阻断。
- 这类问题不会被 happy-dom 或源码正则测试发现。

**下一步**

1. 只对 EP popper 恢复指针事件，例如 `html body > .el-popper { pointer-events: auto; }`，不要解除整个 body 的锁。
2. 优先把 MyDialog 内的高频 EP 下拉迁移到 MySelect；CSS 修复只作为过渡。
3. 浏览器回归必须真实点击选项，不能只断言下拉“可见”。
4. 验收：定时任务归属项目、周期和模型编辑下拉都能选中，点击不会穿透到下层控件。

### P1-1：MyRawOutput 已有库实现，应用仍维护一份 400 行级重复组件

**证据**

- MyUI 已导出 `MyRawOutput`，支持行数/字节阈值、折叠、流式增长、diff 着色、复制和 overflow 事件：`node_modules/myui/dist/components/MyUI/MyRawOutput.vue.d.ts:1-33`。
- 应用仍使用 `TranscriptRawOutput`：`src/views/workbench/components/ToolCard.vue:15,493,500`，实现见 `src/views/workbench/components/TranscriptRawOutput.vue:1-143`。

**影响**

- 阈值、diff 识别、折叠和可访问行为存在两套实现，升级 MyUI 后容易继续各改各的。
- 应用侧重复承担了大量通用输出展示逻辑，后续其他消费方也无法复用。

**下一步**

1. 先做能力对照，不要直接替换。
2. 用 `MyRawOutput` 承担阈值、折叠、diff 展示和复制。
3. 应用保留 Rust 落盘、文件名生成、失败回退与工具语义判断。
4. 验收：短输出、超 24 行、超 4000 字节、超长 diff、落盘成功、落盘失败、流式输出六种场景行为一致。

### P1-2：三个 MyUI 契约缺口仍由应用补丁承担（已闭环，v1.49.3）

**当前状态（2026-12-04）**：三项均已在 MyUI `v1.49.1` 修复并发布 Gitee tag，`v1.49.2` 补了窄屏 footer 对 `element-theme` 触屏按钮高度的特异性，`v1.49.3` 增加 overlay 默认时长配置；应用升级后删除 `src/components/MyUI/MySelect.vue` 封装、`myui-compat.scss` 的 footer/checkbox/clear/toggle 补丁与 overlay 的 5s 改写包装。库侧回归见 `tests/v1491-integration-contracts.test.ts`、`tests/v1493-overlay-defaults.test.ts`；浏览器实测自定义 footer 桌面间距 8px、窄屏 12px，按钮等宽 154px、高 48px。

**证据（修复前）**

- `MySelect` 的输入框缺少可访问名称，应用通过 DOM 查询补 `aria-label`：`src/components/MyUI/MySelect.vue:1-36`。
- 自定义 `MyDialog` footer 不套默认内部容器，应用用 `:has()` 补 flex 与间距：`src/styles/myui-compat.scss:25-55`。
- `MyCheckbox` 在真实 390px 设置页中为 21px 高，未像 `MyToggle` 一样提供伪元素命中区扩展。

**影响**

- 每个消费方都要重复补丁，补丁还会绑定 MyUI 内部类名。
- 移动端复选框的命中区偏小，属于可实际触碰到的体验问题。

**下一步**

1. 在 MyUI 内修复：Select 的 `aria-label`/`aria-labelledby` 落到真实 input。
2. 在 MyUI 内修复：自定义 footer 与默认 footer 共用同一布局契约。
3. 在 MyUI 内修复：`MyCheckbox` 在触屏断点提供至少 44px 命中区，或明确提供可配置密度。
4. 应用删除对应补丁，保留回归测试。
5. 验收：390px 下复选框可稳定点中；自定义 footer 两个按钮间距为 8px，窄屏按钮等宽；Select 的可访问树中 input 有名称。

### P1-3：Element Plus 仍是第二套实现，迁移不能一刀切

**证据**

- 业务代码中 410 个 `el-*` 标签，35 个文件。
- 高频项：`el-input` 88、`el-button` 47、`el-option` 36、`el-select` 31、`el-switch` 30、`el-form-item` 30、`el-tag` 21。
- 21 个 `el-dialog` 仍在设置页和搜索菜单中。

**影响**

- 主题、字号、焦点、弹层和移动端热区要同时维护 MyUI 与 EP 两套规则。
- 新增代码即使遵守设计红线，也会因复用存量文件继续扩散 EP 写法。

**下一步**

1. 先迁移 21 个 `el-dialog`，统一 `MyDialog` 宽度档、footer、关闭与焦点行为。
2. 再迁移高频字段和开关；每次只在一个功能域内替换，不做全仓批量改写。
3. 最后处理 `el-config-provider`、更新通知等长尾，再评估移除 Element Plus。
4. 验收：迁移文件不再新增 `.el-*` 私有类覆盖，暗亮主题、字号缩放、移动端和远程端均通过。

### P1-4：演示页没有代表当前推荐写法

**证据**

- `src/views/demo/index.vue` 不存在，`/demo` 路由不会注册：`src/routers/modules/staticRouter.ts:6,57-62`。
- `docs/README.md:11-14` 仍把 `#/demo` 当作组件演示入口。
- `src/views/showcase/feedback.vue:3-8` 直接复用 `src/views/demo/sections/FeedbackSection.vue`，后者仍展示 `ElMessage`、`ElMessageBox`、`ElNotification`、`el-dialog`、`el-drawer`。
- `src/views/showcase/forms-basic.vue:3-8` 复用 `FormSection`，主要展示 `el-form`、`el-input`、`el-select` 等旧 EP 控件。
- showcase 中没有 `MyConfigProvider`、`MyRawOutput`、`MyDialog`、`MyDrawer` 的实际演示。

**影响**

- 新人从“反馈与弹层”或“基础表单”页面复制代码，会直接违反项目自己的弹层规范。
- 组件文档无法证明当前 MyUI 推荐写法在暗亮主题、字号缩放和移动端下的组合行为。

**下一步**

1. 反馈演示改为 `toast / notify / confirmDialog / MyDialog / MyDrawer`。
2. 基础表单改为 `MyForm / MyInput / MySelect / MyDialog`。
3. 明确标记 EP 页面为“兼容层参考”，或从演示菜单移除。
4. 恢复或删除 `/demo` 入口，只保留一套演示体系。
5. 验收：演示页中不得出现规范禁止的新代码写法；每个关键组件至少有暗色、亮色和 390px 三档截图或自动化检查。

### P1-5：应用级真实浏览器门禁缺失

**证据**

- `package.json` 没有 lint、Playwright、axe 或视觉回归脚本。
- Vitest 使用 happy-dom；334 个测试中 61 个为源码文本断言，132 个为组件挂载。
- MyUI 自身已有 `check:a11y` 与 `check:browser`：`node_modules/myui/package.json` 的 scripts，但应用未继承。
- 本次真实浏览器检查才发现 `MyCheckbox` 的 21px 命中区；静态测试不会报告这个结果。

**影响**

- 无法稳定发现像素漂移、真实 CSS 层叠、焦点陷阱、移动端横向溢出和触控命中区问题。
- “测试全绿”不能证明界面在真实 WebView 中可用。

**下一步**

1. 建立最小浏览器 smoke 门禁，不追求全页面快照。
2. 固定视口：`1440×900`、`390×844`，并覆盖 `820px` 断点。
3. 覆盖页面：工作台、设置页、一个真实 MyDialog/审批弹窗。
4. 检查项：横向溢出、主要交互目标尺寸、弹层焦点恢复、控制台错误和 axe 严重违规。
5. 验收：门禁失败时能指出具体页面、视口和元素；视觉基线只保留少数核心表面。

### P1-6：升级与发布流程存在手工断点

**证据**

- `docs/09-distribution.md:41` 只有“改 tag 后 `pnpm update myui`”。
- 锁文件把 tag 固定到 commit，但文档没有 frozen install、双端构建和回滚步骤。
- `docs/packing.md` 的发布步骤没有明确 `pnpm build:mobile`。
- 发布脚本在 `dist-mobile` 不存在时会跳过网页包：`scripts/publish-gitee-release.mjs:542-548`。
- `README.md:293` 仍写入口预算 110KB，实际门禁为 432000 B：`scripts/check-bundle.mjs:80-90`。
- `README.md:3` 写应用 `v1.50.0`，`package.json:3` 实际为 `2.2.1`。
- `README.md:173-179` 对 `pnpm check` 是否包含 Rust 测试的表述互相冲突；实际 `package.json:26` 包含 `test:rust`。
- 发布附件上传的首次判断会比较体积，但网络异常后的“已到达服务器”确认只看同名，不比较体积：`scripts/publish-gitee-release.mjs:357-391`。响应丢失时可能把截断附件当成成功。

**影响**

- 升级可能得到不同的依赖解析，或远程端仍停留在旧网页产物。
- 开发者无法只按一处文档确定提交前必须跑什么。
- 发布可能报告成功，但用户下载到截断安装包或网页包。

**下一步**

1. 写出唯一升级清单：读 CHANGELOG → 改 tag → 更新锁文件 → `pnpm install --frozen-lockfile` → typecheck/test → `pnpm build` 与 `pnpm build:mobile` → bundle → 浏览器 smoke → 失败回滚。
2. 发布前把 `pnpm-lock.yaml`、`dist-mobile/version.json` 和安装包纳入同一检查。
3. 统一 README、docs/06、docs/packing 的门禁口径，删除 110KB、旧版本号等过期数字。
4. 上传重试确认必须同时比较附件体积；体积不一致继续重试或明确失败。
5. 验收：按清单从 `v1.49.0` 升级到下一版再回滚一次，两个方向都可复现；构造同名小体积附件夹具，发布脚本不得报告成功。

### P1-7：远程端点击运行中会话可能重复 resume（需端到端确认）

**证据**

- 手机端会话索引保留运行中条目的 `id` 与 `runtime`：`src/mobile/store.ts:369-397`、`src/services/omp/remote-index.ts:83-105`。
- 搜索业务代码，`remote.tabs` 只出现在 `src/mobile/store.ts`，桌面工作台没有消费这份运行中映射。
- 侧栏历史会话仍走桌面文件扫描路径；点击后 `openHistoryTask` 无条件使用 `resumeId`：`src/views/workbench/components/use-workbench-sessions.ts:116-127`。
- 创建会话会铸新 tabId：`src/views/workbench/components/use-workbench-sessions.ts:318-325`；启动时把 `resumeId` 交给 `session.start`：同文件 `403`、`668-675`。
- 仓库已知同一会话文件被两个 omp 进程写会互踩：`src/services/omp/remote-mirror.ts:1-18`。

**影响**

- 桌面已有运行中会话 A，手机全功能端点击 A，可能创建新的 tabId 并再次 `--resume` A，形成两个进程写同一会话文件。
- 该结论由代码路径推得，尚未在真实桌面 + 手机链路复现，因此列为 P1 待确认，而不是已复现故障。

**下一步**

1. 远程工作台点击运行中条目时优先绑定桌面已有 `tabId`，只有历史条目才 resume。
2. 增加端到端验收：桌面启动 A，手机点击 A，断言没有第二次 `agent_start/resume`，消息、停止和审批都使用原 tabId。
3. 在修复前避免在手机与桌面同时打开同一运行中会话。

### P2-1：设计 token 的“单一权威”需要重新表述

**证据**

- `docs/11-dev-and-ui-spec.md:11-13` 写 `tokens.scss` 是唯一色源、`_variables.scss` 是唯一字号源。
- `src/styles/_variables.scss:18-35` 已改为消费 MyUI 声明的 `--fs-*`。
- MyUI 同时提供 `myui/theme-v2` 的 `--myui-*` 命名空间，但应用当前没有引入：`node_modules/myui/dist/myui-theme-v2.css:7-60`。

**影响**

- 当前界面不一定有问题，但升级时开发者可能只检查应用 token，漏掉 MyUI 的上游声明。
- 如果未来引入 `theme-v2`，`--accent-hue` 与 `--myui-accent-hue` 的关系必须明确，否则主题色可能不跟随。

**下一步**

1. 文档改为“应用 token 负责业务语义与外观覆盖，MyUI 负责库组件基础 token”。
2. 暂不切换到 `theme-v2`；先做单页对照和明暗主题、字号缩放验证。
3. 如果切换，必须同时验证 `--ui-solidity`、`--ui-popup-solidity` 与 `--myui-*` 的优先级。

### P2-2：媒体样式入口未接，Showcase 不是完整视觉样本

**证据**

- `docs/05-components.md:48-50` 要求媒体组件额外引入 `myui/media/styles`。
- `src/main.ts`、`src/mobile/main.ts` 和 `src/views/showcase/media.vue:7` 都只引入了媒体组件，没有引入 `myui/media/styles`。
- `node_modules/myui/dist/myui-media.css` 含 `.my-image__*`、`.my-file-preview__*`、`.my-video-preview__*` 结构规则；根 `myui-lib.css` 只包含其中部分 viewer 规则，不能替代完整媒体样式。

**影响**

- 媒体演示页可能缺少图片容器、文件预览框和视频预览布局的正确尺寸与外观。
- 因为当前生产业务尚未大规模使用媒体组件，优先影响演示和后续接入，不影响当前主工作台。

**下一步**

1. 如果媒体组件只在 Showcase 使用，在 `src/views/showcase/media.vue` 内引入 `myui/media/styles`，避免把媒体 CSS 加进两端主入口预算。
2. 如果后续进入生产界面，再在两个入口统一引入，并放在 `myui/styles` 之后。
3. 验收：浏览器中检查 `MyImage`、`MyFilePreview`、`MyVideoPreview` 的实际计算尺寸与布局，并保留一条样式入口门禁。

### P2-3：远程图片查看器没有复用 MyUI 媒体能力

**证据**

- 应用自维护的 `AppImageViewer` 只跟踪单个 pointer，没有双指捏合：`src/components/AppImageViewer.vue:160-201`。
- 关闭钮为 `32×32`，切换钮为 `40×40`；底部工具条固定 `bottom:$space-4`，没有安全区：`src/components/AppImageViewer.vue:380-410,440-500`。
- MyUI `myui/media` 已包含双指缩放、44px 控件、`touch-action:none` 和安全区样式。
- 远程端横幅同样没有顶部安全区：`src/mobile/index.html:8-13` 开启 `viewport-fit=cover`，`src/mobile/App.vue:143-190` 只使用普通 padding。

**影响**

- 手机远程端查看消息图或 ask 插图时，无法捏合缩放；底部工具条可能被 Home Indicator 遮挡。
- 刘海屏上的连接/更新横幅可能压到状态栏。

**下一步**

1. 优先评估迁移到 `MyImagePreview`；若库缺少“适应窗口 / 1:1 / caption”，先补库，不要直接替换后丢功能。
2. 保留自维护组件时，补双指捏合、44px 命中区和安全区。
3. 验收：iPhone 刘海与 Home Indicator 机型上工具条不遮挡、捏合生效、关闭后焦点回到缩略图。

### P2-4：巨型组件与宽泛类型仍会拖慢维护

**证据**

- 84 个 Vue 文件超过 300 行，45 个超过 500 行，16 个超过 1000 行。
- 最大文件：`ModelsPanel.vue` 4289 行、`WorkbenchSidebar.vue` 4098 行、`PluginsPanel.vue` 4058 行、`ComposerBar.vue` 2913 行、`UiRequestDialog.vue` 2780 行。
- MyUI 表格行和 formatter 使用 `Record<PropertyKey, any>`；Select 的 `update:modelValue` 为 `unknown`：`node_modules/myui/dist/components/MyUI/types.d.ts`、`MySelect.vue.d.ts`。

**影响**

- 单文件审查成本高，容易掩盖键盘、焦点和状态边界问题。
- 宽泛类型把错误推迟到运行时。

**下一步**

1. 不为了拆而拆；优先拆本次要修改的 `UiRequestDialog` 和设置页高风险面板。
2. 应用侧封装具体行类型，不把库的 `any` 扩散到业务层。
3. 验收：被改动文件保持单一职责；新增代码禁止 `as any`，关键 props 有明确业务类型。

## 3. 四个问题的直接回答

### 3.1 文档建设是否满足使用要求

**不满足。** 设计规范和红线文档本身有价值，但 `docs/README.md` 的接入方式与 `docs/09-distribution.md` 的版本信息已经会误导开发者。当前应把“应用接入规范”和“MyUI 库分发文档”分开：前者留本仓库，后者只保留指向 MyUI 仓库的入口。

### 3.2 开发效率是否满足使用要求

**基本满足，但没有形成可靠闭环。** MyUI 组件复用率高，Mock 预览快，类型检查和远程端门禁有价值；但真实浏览器验收缺失，组件重复实现和手工升级步骤仍消耗维护时间。远程端发布还缺少“强制重建网页产物 + 校验同一次构建”的硬门禁，发布风险高于日常开发风险。优先补浏览器 smoke 和发布一致性检查，比继续增加通用组件更能提升效率。

### 3.3 功能完善是否满足应用使用要求

**满足日常核心场景，局部仍需修正。** 会话、输入、工具卡、设置、弹层和远程端主路径齐全；真正需要修的是审批叠层键盘、移动端复选框命中区和演示误导，不是继续堆通用组件。

### 3.4 建议如何升级 MyUI

**本轮已升级到 v1.49.3。** 三个契约缺口（MySelect 可访问名称、MyDialog footer 容器、MyCheckbox 触屏命中区）已在上游修复并发 tag，v1.49.2 修正了窄屏 footer 被 `element-theme` 触屏按钮高度压回 40px 的特异性问题，v1.49.3 提供 overlay 默认时长配置；应用同步删除补丁。后续仍按“小步升级 + 双端构建 + 浏览器回归”推进，不追新大版本。

## 4. 下一步操作顺序

### 阶段 0：立即修高风险缺口（先做）

1. **修审批键盘归属**
   - 改 `src/views/workbench/components/UiRequestDialog.vue` 的弹层归属判断。
   - 改 `tests/omp-audit-regressions.test.ts`，用真实 `MyDialog` 构造外部弹层。
   - 运行：`pnpm vitest run tests/omp-audit-regressions.test.ts tests/ui-accessibility-contract.test.ts`。
   - 人工验收：打开 ask，在其上叠一个 MyDialog，验证 Esc/Enter/方向键不会穿透。

2. **修接入文档**
   - 重写 `docs/README.md` 的接入与演示章节。
   - 更新或删除 `docs/09-distribution.md`，避免旧版本继续被搜索到。
   - 校正 `README.md` 的 `pnpm check` 说明、110KB 预算和发布前命令。
   - 验收：从空目录照文档安装，不再需要复制 MyUI 源码、不再配置 `/api` 代理。

3. **给 MyUI 提上游修复**
   - `MySelect`：真实 input 的可访问名称。
   - `MyDialog`：自定义 footer 布局契约。
   - `MyCheckbox`：移动端命中区。
   - `MyRawOutput`：确认应用落盘协议与 overflow 事件边界。
   - 验收：MyUI patch 版本发布后，删除应用对应补丁，现有测试仍绿。

4. **修远程端发布链路**
   - 发布执行体强制 `pnpm build:mobile`，并校验桌面与网页产物 `buildId`、`semver` 同源。
   - relay 对缺失的 `assets/*` 回退到 `previous/`，非资源路径才回退新版 `index.html`。
   - 增加旧 chunk 的真实 HTTP 测试和发布前旧产物拦截测试。
   - 验收：旧页面在切版后继续加载旧 chunk；旧 `dist-mobile` 不再能通过发布预检。

5. **修 MyDialog 内 EP 下拉不可点**
   - 只对 body 下的 `.el-popper` 恢复 `pointer-events:auto`，不要解除整个 body 锁。
   - 把定时任务项目和模型编辑下拉优先迁到 `MySelect`，CSS 修复作为过渡。
   - 验收：真实点击每个下拉选项能选中，不会穿透到下层输入或下拉。

### 阶段 1：收敛组件与演示（随后做）

1. 以 `MyRawOutput` 替换 `TranscriptRawOutput` 的通用展示部分，保留应用落盘逻辑。
2. 反馈与基础表单 showcase 改用当前 MyUI 推荐组件。
3. 恢复或删除 `/demo` 入口，只保留一套演示体系。
4. 迁移 21 个 `el-dialog`，再按功能域迁移高频 EP 字段。
5. 验收：演示页不再展示禁用的 EP API；迁移文件不新增 EP 内部类覆盖。

### 阶段 2：建立真实浏览器门禁（与阶段 1 并行）

1. 增加 `tests/browser` 或等价目录，使用 Playwright + Edge/Chromium。
2. 固定 `1440×900`、`390×844` 和 `820px` 断点。
3. 检查工作台、设置页、审批弹窗的横向溢出、主要目标尺寸、焦点恢复和控制台错误。
4. 对核心表面保留少量视觉基线，不做全站快照。
5. 验收：门禁能复现本次发现的 `MyCheckbox` 命中区问题；修复后能自动转绿。

### 阶段 3：升级与发布治理（最后做）

1. 记录当前 `v1.49.0` 与锁文件 commit。
2. 等 MyUI patch 发布后，按升级清单切 tag、更新锁文件、双端构建、浏览器回归。
3. 发布前确认 `dist-mobile/version.json` 的 `buildId` 就是本次桌面构建，且 relay 旧 chunk 测试通过；不要把“跳过网页包”当作成功。
4. 失败回滚只回退依赖 tag、锁文件和本次相关提交，不使用破坏性 Git 命令。

## 5. 验收清单

### P0

- [x] ask 弹窗只处理自己的键盘事件，叠层 MyDialog 的 Esc/Enter 不穿透。
- [x] 现有回归测试使用真实 `.my-dialog`，不是手工 `.el-dialog`。
- [x] 新接入文档与实际包消费、真实样式链一致。
- [x] `docs/09-distribution.md` 不再提供旧版本安装方式。
- [x] 发布入口强制生成 `dist-mobile`，桌面与网页产物 `buildId` 一致。
- [x] relay 切版后旧 hash 资源仍返回原文件，不返回新版 HTML。
- [x] MyDialog 内 EP 下拉可点击，点击选项不会穿透到下层控件。
- [x] form 提问按 Esc 能取消；select 上方弹层不会被底层键盘处理接管。

### P1

- [x] `MyRawOutput` 迁移后九类输出场景行为一致。
- [x] MySelect、MyDialog footer、MyCheckbox 的库级修复有回归测试（MyUI `tests/v1491-integration-contracts.test.ts`，应用侧补丁已删除）。
- [x] 反馈与基础表单演示不再推荐禁用的 Element Plus API。
- [x] 21 处 `el-dialog` 已迁移到 MyDialog，逐文件关闭语义与组件测试通过。
- [x] 浏览器门禁覆盖桌面、移动和高风险弹层。
- [x] 媒体演示页显式加载 `myui/media/styles`，实际布局通过浏览器检查。
- [x] 发布附件重试不会把同名但体积错误的文件判定为成功。
- [ ] 远程端点击运行中会话复用桌面 tabId，不重复 resume；入口与路由意图测试已通过，端到端验证尚未完成。

### P2

- [x] 远程图片查看器补齐捏合、安全区和焦点恢复，或迁移到具备这些能力的 MyUI 媒体组件。
- [x] token 文档明确应用与 MyUI 的权威边界。
- [ ] 被修改的巨型面板按职责拆分。
- [ ] 新代码不使用宽泛 `any` 扩散库边界。
- [x] README 的预算、命令和发布说明与脚本一致。

## 6. 明确不做

- 不做一次性全仓 Element Plus 删除。
- 不把会话转录、RPC、终端、审批语义下沉到 MyUI 通用库。
- 不因为 MyUI 提供 `theme-v2` 就立即切换主题入口。
- 不把“测试全绿”当作真实浏览器验收。
- 不为拆分而拆分巨型组件；只在本次功能修改范围内拆有明确职责边界的部分。

## 7. 审计限制

- 未运行完整 `pnpm check`、完整 Vitest 或安装包构建；最终类型检查与 59 项受影响测试通过。
- 真实浏览器验证覆盖桌面 Mock 预览、移动端横幅与图片查看器；通过 Chromium 设备模拟注入顶部 47px / 底部 34px 安全区，确认横幅 `padding-top:47px`、工具条底部让出 50px、按钮命中区 44px，Esc 关闭后焦点返回缩略图。
- 未进入 `tauri dev`，未验证真实 PTY、文件系统、窗口控制和远程手机链路；未做真机 iOS Safari / Android WebView 验收。
- relay 已通过真实 HTTP 测试验证旧 chunk、MIME、缺失资源 404、非资源 SPA 回退与路径穿越防护。
- 浏览器门禁覆盖工作台、设置页、旧 `/demo` 跳转与 Showcase 的 `1440×900`、`390×844` 两档；未逐页扫描全部设置分区。
- 当前工作区包含用户其他未提交改动；本轮只修改 MyUI 审计与实施相关文件，未回滚或整理其他改动。
- 远程会话复用测试覆盖真实订阅入口、注册表和路由意图；尚未端到端覆盖 workbench watcher 的实际 resume 调用链。
