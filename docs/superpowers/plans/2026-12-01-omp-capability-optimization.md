# ompDesktop 底层能力优化升级实现计划

> **面向 AI 代理的工作者：** 使用 `executing-plans` 逐任务实现；步骤使用复选框跟踪。当前任务不提交 Git。

**目标：** 修复质量门禁，优化设置与移动端体验，并把 omp 已有运行时能力接入现有「会话能力」与「OMP 配置」。

**架构：** omp 保持运行时真相源；桌面端只增加视图模型、展示与薄适配。工作台按职责拆成 composables，行为不变。

**技术栈：** Vue 3、TypeScript、Pinia、Vitest、Tauri v2、omp RPC。

---

### 任务 1：恢复质量门禁

**文件：**
- 修改：`src/languages/modules/zh.ts`
- 修改：`src/languages/modules/en.ts`
- 修改：`src/views/workbench/components/FileViewPane.vue`
- 修改：`tests/omp-model-picker.test.ts`
- 修改：`tests/file-view-pane.test.ts`
- 修改：`tests/ui-accessibility-contract.test.ts`
- 修改：`tests/motion-switch.test.ts`
- 修改：`tests/omp-capability-panel.test.ts`
- 修改：`tests/omp-side-window-split.test.ts`
- 修改：`tests/composer-controls-layout.test.ts`
- 修改：`tests/composer-parity.test.ts`

- [x] **步骤 1：补缺失词条**
  - 在 `zh.ts` 的 `omp.remoteDev` 增加 `attachmentsLocalOnly`。
  - 在 `en.ts` 同步增加英文词条。
  - 运行 `pnpm exec vitest run tests/locale-parity.test.ts tests/omp-panel-i18n.test.ts`，预期通过。

- [x] **步骤 2：修复本地 Markdown 编辑**
  - 将 `FileViewPane.vue` 的 `canEdit` 改为允许安全 UTF-8 Markdown 本地编辑，同时保留远程编辑能力。
  - 运行 `pnpm exec vitest run tests/file-view-pane.test.ts`，预期通过。

- [x] **步骤 3：修正模型选择器测试**
  - 管理入口断言改为在弹层内容中查找 `.picker-manage`，并确认 `canManage !== false` 时才存在。
  - 搜索态断言改为确认搜索命中行出现、级联根菜单不存在；若实现已正确，只修测试。
  - 运行 `pnpm exec vitest run tests/omp-model-picker.test.ts`，预期通过。

- [x] **步骤 4：更新过期源码契约**
  - `ui-accessibility-contract`：接受当前 `WorkbenchSidebar` 的 Agent 入口图标实现，但保留“所有入口语义一致”的扫描断言。
  - `motion-switch`：改为断言运行指示使用 `liveTurn` 的等价响应式标记，不锁死模板字符串。
  - `omp-capability-panel`：断言启动路径最终把 `resolveSessionMcpAllowed` 的结果交给 `startAgent`，允许中间变量。
  - `omp-side-window-split`：断言审批档位来自 `CHAT_MODE_APPROVAL_TIER`，允许局部变量。
  - `composer-controls-layout` / `composer-parity`：按当前 composable 名称与欢迎态结构更新断言。
  - 运行修改后的测试文件，预期通过。

- [x] **步骤 5：全量前端测试**
  - 运行 `pnpm test:frontend`。
  - 若超时，记录最慢 10 个测试文件，优先减少重复挂载与静态扫描，不盲目关闭隔离。

### 任务 2：接入 omp 运行时能力模型

**文件：**
- 修改：`src/services/omp/transcript.ts`
- 修改：`tests/omp-transcript.test.ts`
- 修改：`src/views/workbench/components/CapabilityPanel.vue`
- 修改：`tests/omp-capability-panel.test.ts`
- 修改：`src/languages/modules/zh.ts`
- 修改：`src/languages/modules/en.ts`

- [x] **步骤 1：写失败测试**
  - 在 `omp-transcript.test.ts` 增加：`applySnapshot` 从 `dumpTools` 提取非 MCP 工具；缺字段保留旧值；空数组清空。
  - 运行该测试，预期失败。

- [x] **步骤 2：实现 `runtimeTools`**
  - 在 `AgentStatus` 增加 `runtimeTools: RuntimeToolView[]`。
  - 在 `createTranscriptState` 初始化为 `[]`。
  - 在 `applyContextSources` 解析 `dumpTools`，过滤 `mcp__` 前缀，写入 `status.runtimeTools`。
  - 运行 transcript 测试，预期通过。

- [x] **步骤 3：写能力面板失败测试**
  - 增加 Browser / Computer / Web Search / Memory / Workflow 五行状态测试。
  - 覆盖“工具已挂载”“命令可用”“未启用”三态。
  - 运行 `omp-capability-panel.test.ts`，预期失败。

- [x] **步骤 4：实现能力区**
  - 在 `CapabilityPanel.vue` 增加“运行时能力”段，数据只来自 `status.runtimeTools` 与 `commands`。
  - 增加 `run-command` 事件，宿主把 `/tools`、`/browser`、`/computer`、`/memory view` 插入当前会话。
  - 不自动切换浏览器/计算机开关，不新增 Rust 命令。
  - 补齐中英文词条并运行测试。

### 任务 3：扩展 OMP 配置能力过滤

**文件：**
- 修改：`src/views/settings/components/OmpConfigBrowser.vue`
- 修改：`tests/omp-config.test.ts` 或新增 `tests/omp-config-browser.test.ts`
- 修改：`src/languages/modules/zh.ts`
- 修改：`src/languages/modules/en.ts`

- [x] **步骤 1：写失败测试**
  - 验证“能力相关设置”过滤命中 `browser`、`computer`、`memory`、`compaction`、`task`、`tools`、`providers`。
  - 验证搜索同时匹配 key、value、tab；过滤时自动展开分组。
  - 运行测试，预期失败。

- [x] **步骤 2：实现过滤**
  - 增加 `capabilityOnly` 状态与复选框。
  - 增加纯函数 `isCapabilityConfigEntry(entry)`。
  - `filtered` 同时应用分组、变更、关键词与能力过滤。
  - `activeCollapse` 在关键词或能力过滤时自动展开命中分组。
  - 补齐词条，运行测试与类型检查。

### 任务 4：设置搜索与移动端体验

**文件：**
- 修改：`src/views/settings/index.vue`
- 修改：`src/layouts/WorkbenchSidebar.vue`
- 修改：`src/layouts/index.vue`
- 修改：`src/views/workbench/components/ComposerBar.vue`
- 修改：`src/views/workbench/index.vue`
- 修改：`tests/settings-layout-primitives.test.ts`
- 修改：`tests/composer-controls-layout.test.ts`
- 修改：`tests/ui-accessibility-contract.test.ts`

- [x] **步骤 1：设置分区搜索**
  - 在现有设置页顶部增加搜索输入，不新增路由。
  - 搜索时只显示命中分区与分组；清空恢复完整列表。
  - 增加测试：搜索“记忆”只显示 OMP 配置/相关分区；无匹配显示现有空态。

- [x] **步骤 2：移动端点击区域**
  - 窄屏媒体查询下，将侧栏工具、输入栏工具、模式/人格/模型触发器的最小可点击高度提升到 44px。
  - 使用伪元素扩大热区，保持桌面视觉尺寸不变。
  - CDP 验证 390×844 无横向溢出。

- [x] **步骤 3：可访问名称**
  - 模式切换按钮增加可见文本对应的 `aria-label`。
  - 项目选择 combobox 增加与触发按钮一致的 `aria-label`。
  - 运行 UI 契约与 AX 检查。

- [x] **步骤 4：启动选择器**
  - `startupSessionPickerEnabled` 保持兼容，但默认弹出行为改为仅在有异常会话时触发。
  - 普通启动直接进欢迎态；历史入口仍可手动打开。
  - 更新相关测试与词条。

### 任务 5：工作台按职责拆分

**文件：**
- 创建：`src/views/workbench/components/use-workbench-sessions.ts`
- 创建：`src/views/workbench/components/use-workbench-remote.ts`
- 创建：`src/views/workbench/components/use-workbench-composer.ts`
- 创建：`src/views/workbench/components/use-workbench-panels.ts`
- 修改：`src/views/workbench/index.vue`
- 修改：相关 `tests/omp-workbench.test.ts`

- [x] **步骤 1：建立会话 composable**
  - 迁移 `createSession`、`openTask`、`restartTaskSession`、`killSession`、注册表绑定与恢复逻辑。
  - 保持函数签名与模板引用不变。
  - 运行 `omp-workbench`、`omp-session-*` 相关测试。

- [x] **步骤 2：建立远程 composable**
  - 迁移远程主机、远程会话、Hermes 连接、文件域与租约相关逻辑。
  - 保持 `remoteScope` 不回落本机路径。
  - 运行 `tests/remote-*.test.ts` 与 `tests/hermes-*.test.ts`。

- [x] **步骤 3：建立输入与面板 composable**
  - 迁移欢迎态草稿、首条消息、待提交序列、详情面板与终端状态。
  - 保持 localStorage 键与事件名不变。
  - 运行 composer、queue、terminal、side-window 测试。

- [x] **步骤 4：收敛入口文件**
  - `workbench/index.vue` 只保留组合、路由意图与跨 composable 协调。
  - 目标：入口文件脚本显著缩短，模板行为不变。
  - 运行类型检查与全量前端测试。

### 任务 6：全量验证与发布条目

**文件：**
- 修改：`RELEASE_NOTES_STAGING.md`
- 修改：`docs/superpowers/specs/2026-12-01-omp-capability-optimization-design.md`（记录实际偏差）

- [x] **步骤 1：静态与测试门禁**
  - `pnpm version:check`
  - `pnpm test:typecheck`
  - `pnpm test`
  - `pnpm test:rust`

- [x] **步骤 2：双端构建**
  - `pnpm build`
  - `pnpm build:mobile`
  - `pnpm check:bundle`

- [x] **步骤 3：视觉验证**
  - 启动 `pnpm dev:wb`，用 Edge CDP 检查 1440×900 与 390×844。
  - 检查工作台、设置搜索、能力面板、OMP 配置过滤、无横向溢出、无控制台异常。

- [x] **步骤 4：发布条目**
  - 在 `RELEASE_NOTES_STAGING.md` 追加本轮优化条目。
  - 不提交 Git。
