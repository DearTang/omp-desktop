# 09 · 分发与外部使用

MyUI 通过上游 Gitee 仓库的固定 tag 分发预构建组件库；应用壳层由消费方自行维护。

## 一、上游分发入口

MyUI 上游仓库：<https://gitee.com/argustang/my-ui>。本文以 **v1.56.0** 为准；
消费方以该 tag 的 `package.json` 与 `node_modules/myui/package.json` 为实际契约。
应用壳层（AppShell、路由、认证、store、i18n 与业务工具）不随组件库根包安装，由应用维护。

## 二、组件库安装

### 安装（Gitee 固定 tag）

```bash
pnpm add myui@git+https://gitee.com/argustang/my-ui.git#v1.56.0
```

或 `package.json`：

```json
{
  "dependencies": {
    "myui": "git+https://gitee.com/argustang/my-ui.git#v1.56.0"
  }
}
```

升级：改 `package.json` 的 tag 后执行 `pnpm install --no-frozen-lockfile` 更新锁文件到新 commit，再跑双端构建与测试。应用接入与样式链见 [README.md](./README.md)。

### 前置依赖（peerDependencies，需消费方自备）

| 包 | 范围 | 说明 |
|---|---|---|
| `vue` | ^3.5.0 | 必装 |
| `reka-ui` | ^2.11.0 | 必装，MyUI 自绘组件运行时 |
| `vue-i18n` | ^11.0.0 | 必装，组件词条走 `myui.*` 命名空间 |
| `element-plus` | ^2.14.0 | **可选**（`peerDependenciesMeta`）；仅使用 EP 兼容层、`myui/element-theme` 或 EP 控件时需要 |

升级前以 `node_modules/myui/package.json` 的 `peerDependencies` / `peerDependenciesMeta` 为准。
`@element-plus/icons-vue` 是上游开发依赖，不是 MyUI 消费方 peer。

**明确不是库依赖**：`vue-router`、`pinia`、`echarts`、`axios`、`dayjs` 等属于应用层，组件库不引用、不安装。

**构建工具**：库为预构建 ESM/CSS 产物，不依赖消费端 Vite 版本。Node 要求 `>=22.12.0`，pnpm 要求 `>=9`。

### 使用

```ts
import { createApp } from 'vue'
import { createI18n } from 'vue-i18n'
import {
  MyDataTable, MyRow, MyCol, DashboardGrid, DashboardCell,
  MyConfigProvider, MyDialog, MyDrawer, MyVideoPlayer, MySettingsPanel,
  confirmDialog, toast, notify, setupMyUII18n,
} from 'myui'
import 'element-plus/theme-chalk/dark/css-vars.css' // 可选：EP 暗色变量
import 'myui/styles'          // 设计令牌 + 组件外观 + 12 列栅格 + 仪表盘标准尺寸网格
import 'myui/element-theme'   // 可选：EP 变量桥与 EP 组件观感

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

### Overlay 稳定 API（reka-ui 自绘）

v1.49.0 起的 `MyDialog` / `MyDrawer` 与 `confirmDialog/promptDialog/toast/notify` 是 MyUI
基于 reka-ui 的自绘实现，不依赖 Element Plus 弹层，也不以 EP 为实现或状态来源。
函数式 API 返回 Promise，组件通过 `v-model` 受控显隐：

```ts
// 对话框（默认 footer：取消/确认，文案来自 myui.overlay.*；#footer 插槽可覆盖）
// <MyDialog v-model="visible" title="删除任务" danger @confirm="onDelete" />

// 自绘抽屉，props/事件/插槽由 MyUI 契约定义
// <MyDrawer v-model="visible" title="分段详情" size="480px" />

import { confirmDialog, promptDialog, toast, notify } from 'myui'

const ok = await confirmDialog({ message: '确认删除该任务？', type: 'warning' }) // true/false，不抛异常
const name = await promptDialog({ message: '请输入新名称', inputValue: '旧名称' }) // string / null，不抛异常
if (name !== null) await rename(name)
toast('已开始下载', { type: 'success' })
toast('任务已删除', { type: 'success', action: { label: '撤销', onClick: () => restoreTask() } })
notify({ title: '下载完成', message: 'setup.exe' })
```

`promptDialog()` 确认返回文本（合法空输入为 `''`），取消/关闭返回 `null`；文案由 MyUI overlay
词条或 `setOverlayLabels` 配置，不依赖 Element Plus locale。命令式 API 不使用 EP `callback`，await 总会结算。

`toast({ action })` 只提供**一个**文本动作按钮（如“撤销”“查看”）：默认不自动关闭（`duration: 0`）、显示关闭按钮、点击后关闭；`closeOnClick: false` 可保留 toast。它不提供队列、复制、多动作、loading/disabled 或业务重试语义；关键确认、多动作、富文本请用 `MyDialog` 或 `notify()`。

### 表单与布局的边界

- **表单**：提供 `MyForm` / `MyFormItem` 与 `FormRules` 类型，按字段规则完成校验和重置；
  字段优先用 `MyInput/MyTextArea/MySelect/MyCombobox/MyNumberField/MyCheckbox/MyRadioGroup/MyDateRangeField`
  等标准字段组合。Element Plus 长尾控件仍由消费方按需引入，MyUI 不镜像其完整 API。
- **上传与原始输出**：`MyUpload` 提供选择、拖拽、粘贴、类型/大小/数量校验与文件队列，
  默认 `auto-upload=false`，不包含网络协议、鉴权、签名、分片、重试或云存储；`MyRawOutput`
  提供长文本/命令输出展示与溢出处理，不持有业务数据源。
- **配置与壳层**：`MyConfigProvider` 与 `useMyUIConfig/provideMyUIConfig/resolveMyUIThemeStyle`
  管理库级配置；AppShell/Topbar/Sidebar 不随库分发，路由、认证和 store 由应用维护。

注意事项：

1. **Element Plus 组件解析**：使用 EP 兼容组件时，消费方负责 EP 组件注册与 `v-loading` 指令；可配置 `unplugin-vue-components + ElementPlusResolver` 并 `app.use(ElLoading)`。MyUI 自绘组件不要求安装 EP。
2. **主题**：`myui/styles` 包含 MyUI 令牌与组件外观；EP 暗色变量 `element-plus/theme-chalk/dark/css-vars.css`、`myui/element-theme` 与应用 `element-theme.scss` 由消费方按需引入。
3. **TypeScript**：类型声明随包分发（`dist/components/MyUI/index.d.ts`），无需额外配置。
4. **Element Plus 全量组件**（el-table 等运行时）来自消费方安装的 element-plus，库不打包。

### 媒体子入口与边界

`myui/media` 独立导出 `MyImage / MyImagePreview / MyVideoPreview / MyFilePreview / useObjectUrl`，不进入根入口预算；MyUI 媒体样式必须从 `myui/media/styles` 局部引入。预览能力基于 MyUI 自绘浮层，不依赖 Element Plus Image/Dialog。它只负责展示、受控预览、浏览器原生可渲染格式的文档预览与本地 File/Blob URL 生命周期；既有 `MyVideoPlayer / MyDanmaku` 继续保留在根入口。

媒体接入要求：

- 信息图片提供有意义的 `alt`，装饰图片显式空 alt；预览浮层关闭后恢复触发元素焦点，并保持键盘焦点圈可见。
- 有对白或关键信息的视频提供 captions/subtitles 与文字稿；autoplay 默认关闭，确需启用时优先 `muted`，并处理浏览器拒绝自动播放的情况。播放器将 `autoplay/muted/loop/preload/crossorigin` 收入强类型契约，其他原生长尾属性可由 `MyVideoPreview.videoAttrs` 透传。
- 弹幕和自动动画尊重 `prefers-reduced-motion`；`useObjectUrl` 在来源变化、清除和卸载时回收 Object URL，禁止持久化 Blob URL。
- HLS、DASH、DRM、清晰度、播放列表、观看历史和埋点留给应用适配器。DRM 还涉及许可证服务与浏览器策略，不进入基础组件。
- 文档预览仅覆盖浏览器原生可渲染的格式：PDF（`MyFilePreview` 内嵌阅读器）、图片、文本类。鉴权文本通过 `textLoader(src, signal)` 注入请求，公共组件不持有 header/token；Office/CAD 等需解析器或服务端转换的格式不进公共库：优先下载或可信服务端转换；iframe/第三方预览必须评估 CSP、sandbox、鉴权 URL、跨域与隐私。
- 上传使用 `MyUpload` 管理前端队列与本地校验；网络 API、鉴权/签名、分片/秒传/重试、云存储、病毒扫描、图片裁剪和业务校验均由应用层实现。

### 库包含的组件

根入口包含页面/数据展示、自绘弹层（`MyDialog/MyDrawer` + `confirmDialog/promptDialog/toast/notify`）、
表单（`MyForm/MyFormItem` 与标准字段）、布局与导航、状态/反馈/图标，以及
`MyUpload/MyRawOutput/MyConfigProvider/MyVideoPlayer/MyDanmaku`。完整导出面与类型以
`node_modules/myui/dist/components/MyUI/index.d.ts` 为准；媒体入口另含
`MyImage / MyImagePreview / MyVideoPreview / MyFilePreview / useObjectUrl`。
`myui/media`、`myui/table`、`myui/board`、`myui/icons`、`myui/config` 是独立子入口。

> 图表边界：库运行时**不含 ECharts**（v0.3.0 依赖边界决策）。迷你趋势用 `MySparkline`（纯 SVG，令牌驱动）；重量级图表由应用层封装承担。如未来多消费方需要库级图表封装，以 `myui/charts` 子路径 + echarts optional peer 另行评估。

**React 版**：MyUI 是 Vue 组件库；React 版本属于独立交付物，需另行立项（不随本包分发）。

**不含**：ECharts 封装、ErrorMessage、AppShell、上传协议、路由/认证（这些属于应用层）。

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
4. 提交并打 tag：`git tag vX.Y.Z && git push origin main vX.Y.Z`。
5. 消费方把依赖 tag 指到新版本。

上游 `prepublishOnly` 为完整的 `pnpm check`；Gitee tag 分发仍以该门禁全绿为前提。

## 四、怎么选

| 场景 | 做法 |
|---|---|
| 从零起管理后台 | 安装固定 tag 的 MyUI，再建立应用自己的壳层与业务代码 |
| 已有项目只要组件 | 安装 MyUI 根入口，按需加载样式与媒体子入口 |
| 多项目统一升级组件 | 统一升级固定 tag，应用壳层各自维护 |
