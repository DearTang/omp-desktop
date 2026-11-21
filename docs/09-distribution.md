# 09 · 分发与外部使用

MyUI 提供两种交付形态：**应用模板（复制分发）** 与 **组件库（安装分发）**。按需求选其一即可，两者不冲突。

## 一、应用模板（推荐用于新后台项目）

复制整个框架层得到完整应用（含 AppShell/路由/认证/i18n/演示站），适合"从零起新项目"。

```bash
node .agents/skills/create-myui-app/scripts/init-myui-app.mjs \
  --name inventory-admin --brand 库存管理 \
  --dir F:/projects/inventory-admin \
  --base / --api-target http://127.0.0.1:9000
cd F:/projects/inventory-admin
pnpm install && pnpm check
```

参数、复制清单与后端适配点见 `.agents/skills/create-myui-app/`（SKILL.md 与 references/）。

## 二、组件库（推荐用于已有项目引入组件）

只要组件（栅格/表格/状态/图标等），不要整个应用壳时使用。

### 安装（Gitee git 依赖）

```bash
# 发布 tag 提交已校验的 dist/myui-lib.* 与声明文件
pnpm add myui@git+https://gitee.com/argustang/my-ui.git#v1.9.17
```

或 `package.json`：

```json
{
  "dependencies": {
    "myui": "git+https://gitee.com/argustang/my-ui.git#v1.9.17"
  }
}
```

升级：改 tag 后 `pnpm update myui`。

### 前置依赖（peerDependencies，需消费方自备）

| 包 | 范围 | 说明 |
|---|---|---|
| `vue` | ^3.5.0 | |
| `element-plus` | ^2.14.0 | Select options prop 等；避免消费方嵌套安装第二个 EP |
| `@element-plus/icons-vue` | ^2.3.0 | |
| `vue-i18n` | ^11.0.0 | 组件词条走 `myui.*` 命名空间 |

**明确不是库依赖**：`vue-router`、`pinia`、`echarts`、`axios`、`dayjs` 等仅属于应用模板，组件库不引用、不安装（v0.3.0 起已从包 dependencies 移除；`check:lib` 含 import 白名单与产物内容级守卫，防止依赖回流）。

**构建工具**：库为预构建 ESM/CSS 产物，不依赖消费端 Vite 版本——Vite 4/5/6/7/8 均可（应用模板自身使用 Vite 8）。检查工具 `pnpm peers check` 不应再出现 myui 引发的冲突。

### 使用

```ts
import { createApp } from 'vue'
import { createI18n } from 'vue-i18n'
import {
  MyDataTable, MyRow, MyCol, DashboardGrid, DashboardCell,
  MyDialog, MyDrawer, MyVideoPlayer, MySettingsPanel,
  confirmDialog, toast, notify,
  setupMyUII18n,
} from 'myui'
import 'element-plus/theme-chalk/dark/css-vars.css' // EP 暗色变量（暗色主题时）
import 'myui/styles'          // 设计令牌 + 12 列栅格 + 仪表盘标准尺寸网格
import 'myui/element-theme'   // EP 变量桥 + 弹层观感（dialog/drawer/message/messagebox/notification/tooltip/popover）

// 媒体能力使用独立子入口，不增加根包预算
import { MyImage, MyImagePreview, MyVideoPreview, MyFilePreview, useObjectUrl } from 'myui/media'
import 'myui/media/styles'

const i18n = createI18n({ legacy: false, locale: 'zh-CN', messages: {} })
setupMyUII18n(i18n)    // 注入库组件词条（myui.* 命名空间，幂等）

createApp(App).use(i18n).mount('#app')
```

### 样式分层与令牌覆盖范围

| 入口 | 内容 | 命名空间 |
|---|---|---|
| `myui/styles` | 运行时设计令牌（`html.dark`/`html.light` 双主题）、12 列栅格、Dashboard 网格 | 在 `:root`/`html.light`/`html.dark` 上声明**无前缀全局令牌**（`--bg-*`、`--text-*`、`--accent`、`--border-*` 等） |
| `myui/tokens` | **仅设计令牌**（不含栅格/组件结构），含 `--z-*` 层级令牌 | 需要 MyUI 标准色板但不需要布局样式时单独引入 |
| `myui/layout-styles` | 仅 12 列栅格 + Dashboard 结构样式，**不声明令牌、不含组件外观**（组件外观在 `myui/styles`） | 已有自身 `--accent/--bg-*` 色板的项目用此入口 + `myui/element-theme` 避免令牌覆盖 |
| `myui/element-theme` | `--el-*` → MyUI 令牌映射、Element Plus 组件与弹层（dialog/drawer/message/messagebox/notification/tooltip/popover 及下拉 popper）观感 | 写入 EP 自有的 `--el-*` 与组件 class，**不声明新的全局自定义属性** |

共存契约：若消费方已有自己的 `--accent/--bg-base/--up/--down` 等同名令牌且色板不同，**不要引入 `myui/styles` 或 `myui/tokens`**；改为引入 `myui/layout-styles` + `myui/element-theme`，由消费方 tokens.scss 提供 MyUI 组件引用的变量——注意该组合不含组件外观样式（`.my-field`、`.my-panel` 视觉等仅在 `myui/styles`），需要完整观感时应采用 MyUI 标准色板或自行补样式。若全盘采用 MyUI 色板，则直接引 `myui/styles`。注意 `--up/--down`（涨跌色）与 `--glass-*` 已包含在 MyUI 令牌中。`myui/element-theme` 始终可选。

### 特异性与加载顺序（v1.5.0 起）

`element-theme` 分**两层**，规则不同：

| 层 | 写法 | 特异性 | 为什么 |
|---|---|---|---|
| 变量层 | `:root, html.dark` / `html.light` / `html:root` | (0,1,x) 与 (0,2,0) | 只声明 `--el-*`，与 EP 的 `:root` 竞争。`html:root` = (0,2,0) 稳定压过 EP 的 `:root` (0,1,0)，不依赖加载顺序 |
| 结构层 | `html .el-xxx` | (0,1,1) 起 | EP 的自定义属性与组件规则是按需 chunk 懒加载的，加载顺序由代码分割决定，消费方无法约定。裸 `.el-xxx` 与 EP 同为 (0,1,0)，后加载者胜 |

**消费方覆盖边界**：结构层带 `html ` 前缀后，想覆盖某条 `.el-xxx` 的属性，选择器要**同时**够到同样的特异性——`html .el-dialog { … }` 或更高。仅写 `.el-dialog { … }`（(0,1,0)）会被本库反超，与 v1.5.0 之前的行为不同。

变量层不受影响：消费方在 `:root` / `html.light` / `html.dark` 里覆盖 `--el-*` 或 `--accent` 仍然生效，且**推荐只改 `--accent` 一处**——`--accent-hover/-active/-subtle`、`--glow-accent*` 以及 EP 的 12 个 `--el-color-primary-*` 色阶全部由它派生（相对色语法 `oklch(from var(--accent) …)`，需 Chrome 119+ / Safari 16.4+ / Firefox 128+）。

**例外**：EP 自身的特化态（`.el-form-item.is-error .el-input__wrapper` (0,5,0)、`.el-upload.is-disabled .el-upload-dragger` (0,4,0)、`.el-tabs--border-card>…` (0,5,x) 等 16 条）本就该由 EP 赢——它们是错误态/禁用态/border-card 变体，本库的通用规则不该盖掉。这些不回退。

### 透明窗口降级（Tauri 悬浮球/悬浮面板）

透明 WebView2 上 `backdrop-filter` 会渲染成方形模糊块。在根元素（`html`）挂 `no-glass` class，`myui/element-theme` 会将全部浮层去玻璃并改实底：

```ts
// 透明窗口：html.classList.add('no-glass')
```

### 层级令牌

壳层自绘图层（背景图层、托盘环等）统一取用 `--z-behind … --z-vault`（`myui/tokens` / `myui/styles` 内声明）；Element Plus 浮层走自身 zIndex 管理（自 2000 起），与此表互不干扰。

### Overlay 稳定 API

弹层能力以"薄封装 + 函数式 API"提供，状态语义与 Element Plus 一致，不做二次状态管理：

```ts
// 对话框（默认 footer：取消/确认，文案来自 myui.overlay.*；#footer 插槽可覆盖）
// <MyDialog v-model="visible" title="删除任务" danger @confirm="onDelete" />

// 抽屉（props/事件/插槽全透传 ElDrawer）
// <MyDrawer v-model="visible" title="分段详情" size="480px" />

import { confirmDialog, promptDialog, toast, notify } from 'myui'

const ok = await confirmDialog({ message: '确认删除该任务？', type: 'warning' }) // true/false，不抛异常
const name = await promptDialog({ message: '请输入新名称', inputValue: '旧名称' }) // string / null，不抛异常
if (name !== null) await rename(name)
toast('已开始下载', { type: 'success' })
toast('任务已删除', { type: 'success', action: { label: '撤销', onClick: () => restoreTask() } })
notify({ title: '下载完成', message: 'setup.exe' })
```

`promptDialog()` 是 Element Plus 原生单输入 prompt 的 Promise 化薄封装：确认返回文本（合法空输入为 `''`），取消/关闭返回 `null`；确认/取消/默认校验文案沿用消费方配置的 Element Plus locale。不要向命令式 MyUI API 传 EP `callback`（库会剥离它，以保证 await 永远结算）。

`toast({ action })` 只提供**一个**文本动作按钮（如“撤销”“查看”）：默认不自动关闭（`duration: 0`）、显示关闭按钮、点击后关闭；`closeOnClick: false` 可保留 toast。它不提供队列、复制、多动作、loading/disabled 或业务重试语义；关键确认、多动作、富文本请用 `MyDialog` 或 `notify()`。

### 表单与布局的边界

- **表单**：不提供统一的 `MyForm`、Schema 表单引擎或完整 Element Plus 控件镜像。高复用字段已下沉为 `MyInput/MySelect/MyCombobox/MyNumberField/MyCheckbox/MyDateRangeField` 等薄封装；长尾控件与表单容器继续直接使用 `el-form/el-upload` 等 Element Plus 组件，主题观感由 `myui/element-theme` 统一提供。
- **应用壳（AppShell/Topbar/Sidebar）**：不随库分发，深度耦合路由/认证/store 的完整壳走应用模板（第一节）。

注意事项：

1. **Element Plus 组件解析**：库产物中 `el-*` 已编译为对 `element-plus` 的显式导入，但组件注册、`v-loading` 指令由消费方决定——推荐消费方也配 `unplugin-vue-components + ElementPlusResolver`，并 `app.use(ElLoading)`。
2. **主题**：库 CSS 只含 tokens（`html.dark` / `html.light` 双主题变量）；EP 暗色变量 `element-plus/theme-chalk/dark/css-vars.css` 与 `element-theme.scss` 观感层由消费方按需引入。
3. **TypeScript**：类型声明随包分发（`dist/components/MyUI/index.d.ts`），无需额外配置。
4. **Element Plus 全量组件**（el-table 等运行时）来自消费方安装的 element-plus，库不打包。

### 媒体子入口与边界

`myui/media` 独立导出 `MyImage / MyImagePreview / MyVideoPreview / MyFilePreview / useObjectUrl`，并显式加载直接使用的 Element Plus Image/Dialog 结构样式；MyUI 自有媒体样式从 `myui/media/styles` 引入。它只负责展示、受控预览、浏览器原生可渲染格式的文档预览与本地 File/Blob URL 生命周期；既有 `MyVideoPlayer / MyDanmaku` 继续保留在根入口。

媒体接入要求：

- 信息图片提供有意义的 `alt`，装饰图片显式空 alt；预览浮层关闭后恢复触发元素焦点，并保持键盘焦点圈可见。
- 有对白或关键信息的视频提供 captions/subtitles 与文字稿；autoplay 默认关闭，确需启用时优先 `muted`，并处理浏览器拒绝自动播放的情况。播放器将 `autoplay/muted/loop/preload/crossorigin` 收入强类型契约，其他原生长尾属性可由 `MyVideoPreview.videoAttrs` 透传。
- 弹幕和自动动画尊重 `prefers-reduced-motion`；`useObjectUrl` 在来源变化、清除和卸载时回收 Object URL，禁止持久化 Blob URL。
- HLS、DASH、DRM、清晰度、播放列表、观看历史和埋点留给应用适配器。DRM 还涉及许可证服务与浏览器策略，不进入基础组件。
- 文档预览仅覆盖浏览器原生可渲染的格式：PDF（`MyFilePreview` 内嵌阅读器）、图片、文本类。鉴权文本通过 `textLoader(src, signal)` 注入请求，公共组件不持有 header/token；Office/CAD 等需解析器或服务端转换的格式不进公共库：优先下载或可信服务端转换；iframe/第三方预览必须评估 CSP、sandbox、鉴权 URL、跨域与隐私。
- 上传继续直接使用 `ElUpload`；网络 API、鉴权/签名、分片/秒传/重试、云存储、病毒扫描、图片裁剪和业务校验均由应用层实现。

### 库包含的组件

根入口包含：`MyPageHeader / MyFilterBar / MyDataTable / MyStatCard / MyStatusTag / MyResultState / MyDialog / MyDrawer / MySignalTrack / MyNotificationBell / MyCommandPalette / MyNav / MySparkline / MyTooltip / MySkeleton / MyColorField / MyInlineEdit / MyDualRing / MyVideoPlayer / MyDanmaku / MySettingsPanel / MyPopover / MyButton / MyInput / MyTextArea / MySelect / MyCombobox / MyNumberField / MyToggle / MySlider / MyFieldShell / MyFieldRow / MySpinner / MyProgress / MyBadge / MyStatusDot / MyPanel / MySection / MyTabs / MySegmented / MyTree / MyTag / MyDescriptions / MyCheckbox / MyRadioGroup / MyDateRangeField / MyIcon / MyIconButton / MyRow / MyCol / DashboardGrid / DashboardCell` + overlay 函数式 API（`confirmDialog/promptDialog/toast/notify`）+ `iconRegistry/resolveIcon/iconNames/registerIcon` + 栅格/仪表盘尺寸工具（`buildColClasses/dashboardCellHeight` 等）+ `useDateShortcuts` + `setupMyUII18n/myuiLibMessages`。媒体入口另含 `MyImage / MyImagePreview / MyVideoPreview / MyFilePreview / useObjectUrl`。

> 图表边界：库运行时**不含 ECharts**（v0.3.0 依赖边界决策）。迷你趋势用 `MySparkline`（纯 SVG，令牌驱动）；重量级图表由应用模板的 `ECharts/index.vue` 承担。如未来多消费方需要库级图表封装，以 `myui/charts` 子路径 + echarts optional peer 另行评估。

**React 版**：MyUI 是 Vue 组件库；React 版本属于独立交付物，需另行立项（不随本包分发）。

**不含**：ECharts 封装、ErrorMessage、AppShell、统一 MyForm/Schema 表单引擎、上传协议、路由/认证（这些属于应用模板或业务应用层）。

## 三、维护者：构建与发布

```bash
pnpm build:lib    # 根入口 myui-lib.* + 媒体入口 myui-media.* + 主题/布局 CSS + dist 声明
pnpm check:lib    # 双入口 externals/导出/声明闭包/CSS/内联依赖守卫 + 独立 gzip 预算
pnpm check        # 应用 + 库全部门禁（typecheck/test/build/预算/lib）
```

发布流程（Gitee tag 分发）：

1. 更新 `package.json` version（SemVer：导出面破坏性变更加 major，新增组件/props 加 minor，修复加 patch）。
2. `pnpm check` 全绿。
3. `pnpm build:lib` 后确认 `dist/myui-lib.js/css`、`dist/myui-media.js/css`、`element-theme.css` 与声明文件都被 Git 白名单纳入。
4. 提交并打 tag：`git tag v1.5.1 && git push origin main v1.5.1`。
5. 消费方把依赖 tag 指到新版本。

`prepublishOnly` 已配置为 typecheck + test + build:lib + check:lib，将来若发布 npm registry，直接 `pnpm publish` 即可安全拦截。

## 四、两条线怎么选

| 场景 | 用哪条 |
|---|---|
| 从零起管理后台 | 应用模板（Skill 一键） |
| 已有项目只要组件 | 组件库（git 依赖） |
| 多项目统一升级框架壳 | 应用模板 + 定期用 Skill 重新对齐 |
| 多项目统一组件修复 | 组件库 + 升级 tag |
