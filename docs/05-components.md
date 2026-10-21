# 05 · 组件与 composables 规范

## 现有可复用资产（先找，后新写）

### 通用组件 `src/components/`

| 组件 | 用法要点 |
|------|----------|
| `MyUI/MyIcon.vue` | 类型化图标白名单；支持 name/component/SVG slot、尺寸/颜色/旋转/spin/loading 与 ARIA 语义；v0.14 起内置终端/思考与主流模型标识线性图标（Ai/Claude/Gpt/Zhipu/Kimi/Qwen/Doubao/MiniMax/Grok/Pi，单色简化演绎） |
| `MyUI/MyIconButton.vue` | 统一图标按钮尺寸、焦点态和可访问名称；`#badge` 在按钮右上角叠加未读数等富内容，不改变 button 根节点/点击语义 |
| `MyUI/MyPageHeader.vue` | 页头标题/说明/返回/操作区；返回通过 `@back` 交给应用层处理 |
| `MyUI/MyFilterBar.vue` | 响应式筛选栏；手机端默认收起 |
| `MyUI/MyDataTable.vue` | Element Plus 薄封装；横向滚动 + 受控分页；`#header/#pagination` 扩展点、paginationProps、空结果分页与 size 回首页策略可配置 |
| `MyUI/MyStatCard.vue` / `MyStatusTag.vue` / `MyResultState.vue` | 统计、状态和结果页标准模式 |
| `MyUI/MySignalTrack.vue` | 状态信号轨：图标+数值+趋势+底部彩色渐变线；`items` 驱动，`tone` 定信号色，`level` 0-100 控制渐变填充宽度 |
| `MyUI/MyNotificationBell.vue` | 通知按钮：图标按钮+未读徽标+面板；默认插槽渲染通知列表，`@open` 拉取/清零，受控开关支持外部点击/Escape 关闭 |
| `MyUI/MyCommandPalette.vue` | Ctrl/Cmd+K 命令面板（路由无关）：`items` 注册任意命令（可带 `group` 分组/`keywords`），`@select` 执行；`hotkey` 可关；v0.15 起 `items[].scope` + `scopeOptions` + `v-model:scope` 支持「全部/操作/任务」类过滤 pill（替换业务自研 SearchPalette 的能力对齐） |
| `MyUI/MyNav.vue` | 侧栏导航（路由无关）：`groups` 驱动 el-menu，分组标签/二级子菜单/折叠模式（图标+tooltip，折叠弹层已令牌化）/右侧计数徽章（纯受控 prop，未读数由消费方刷新）；`density: comfortable\|compact` 同时覆盖主菜单与 teleport 折叠弹层；`activeKey` 受控高亮，`@select(key,item)` 交给应用导航 |
| `MyUI/MyCheckbox.vue` 复选组富内容 | options 组模式下用 `#option="{ option, index }"` 插槽逐项自定义（图标/描述/双行内容），缺省显示 `option.label` |
| `MyUI/MySparkline.vue` | 迷你趋势图：纯 SVG 折线/面积 + 末点圆点，零图表库依赖；`color` 默认跟随 `--accent` 令牌，`data/fill/dot/smooth/ariaLabel` |
| `MyUI/MyTooltip.vue` | 工具提示薄封装：`content/placement/disabled`，默认插槽为触发元素（替代原生 title）；触发元素无可访问名（无 aria-label/aria-labelledby/title 且无可见文案）时自动把 content 注入为 aria-label |
| `MyUI/MySkeleton.vue` | 骨架屏：`rows/animated/loading`，loading=false 渲染真实内容 |
| `MyUI/MyColorField.vue` | 颜色字段：label/必填/错误壳 + el-color-picker；`clearable` 默认 true、清空回传 null，`presets` 预定义色板；`alphaHex` 隐含透明度并稳定输出 `#RRGGBBAA`（不改变原有 `showAlpha` 的 rgba 行为） |
| `MyUI/MyInlineEdit.vue` | 行内编辑：`editOn: click\|dblclick` 控制进入方式、Enter 提交/Esc 取消；`allowEmpty=false` 阻止空白提交并保持编辑态，提交时才发 `update:modelValue` |
| `MyUI/MyDualRing.vue` | 双环进度（纯 SVG）：`value/innerValue`（null=仅底环）、`status/color` 档色、`size` 任意；v0.10 外加 `innerColor/innerStatus` 与内外独立阈值色 |
| `MyUI/MyPopover.vue` | EP Popover 薄封装：受控 `v-model`、placement、trigger、disabled |
| `MyUI/MyVideoPlayer.vue` | 视频播放器：HTML5 薄封装 + 画中画（悬浮窗）+ 弹幕层集成；支持 `src` 或 `#media` 原生 source/track、`#overlay`、`sendDanmaku/togglePip/seek`，播放状态会同步弹幕暂停 |
| `MyUI/MyDanmaku.vue` | 弹幕层（纯 canvas，零依赖）：右→左滚动、轨道防重叠；`fontSize/opacity/speed/color`，逐条颜色覆盖，`paused` 冻结，默认尊重 `prefers-reduced-motion` |
| `MyUI/MySettingsPanel.vue` | 设置面板布局：左菜单右内容，滚动仅右侧；`sections` 驱动 + `#panel-<key>` 插槽 + 键盘导航 |
| `MyUI/MyDialog.vue` / `MyDrawer.vue` / `overlay.ts` | 弹层薄封装与 `confirmDialog()/promptDialog()/toast()/notify()` 函数式 API（见 docs/09-distribution.md）；MyDialog 的 `width` 显式值优先于 `size: sm/md/lg`，`hideHeader/footerAlign/confirmAutofocus/bodyScroll` 控制内容结构与焦点，`confirmDisabled` 可禁用确认，`showClose/closeOnClickModal/closeOnPressEscape` 可独立覆盖 `dismissable` |
| `MyUI/MyButton.vue` | variant 语义按钮：primary/secondary/ghost/danger 映射 el-button；size/loading 透传 |
| `MyUI/MyInput.vue` / `MyTextArea.vue` / `MySelect.vue` / `MyNumberField.vue` / `MyCombobox.vue` | 表单字段薄封装：`label/required/error` 独立包装层（可脱离 el-form）；Select 的 `filterable/clearable` 默认开、支持 `options` prop；Combobox 基于 el-autocomplete，支持静态/异步建议、`@select(item)` 与富建议插槽（字体发现/预览 FontField 仍由应用层组合） |
| `MyUI/MyToggle.vue` / `MySlider.vue` | 裸控件薄封装（el-switch / el-slider）；label 左置行配合 `MyFieldRow` |
| `MyUI/MyFieldShell.vue` / `MyFieldRow.vue` | 字段壳（label 上 + 错误文案）/ 表单行（label 左 + 控件右 + 描述） |
| `MyUI/MySpinner.vue` / `MyProgress.vue` / `MyBadge.vue` / `MyStatusDot.vue` | 纯 CSS 旋转环 / el-progress（`thresholdMode: gte\|lte` 显式时阈值优先且含等号，未传保持 status 优先旧契约）/ el-badge（dot 别名映射 is-dot）/ tone 色状态圆点（`size/glow/ariaLabel`） |
| `MyUI/MyPanel.vue` / `MySection.vue` | 卡片容器（title + actions 头部操作区）/ 轻量分区（title + description） |
| `MyUI/MyTabs.vue` / `MySegmented.vue` | items 驱动标签页（内容走 `tab-<name>` 插槽；`TabItem.badge` 或 `#trailing="{ item }"` 标签尾部内容）/ el-segmented 分段控制 |
| `MyUI/MyTree.vue` | 通用树：过滤/批量展开收起 + 节点 `#default`、`#context-menu`、`#drag-handle`、`#drag-preview` 插槽 + checkbox/default/受控 checkedKeys + 原生 `allowDrag/allowDrop`；`dragActivation=long-press` 使用 Pointer Events（`dropBehavior=mutate\|emit-only`），并保留浏览器原生右键菜单直到提供菜单插槽或监听器；批量展开重建后恢复受控勾选 |
| `MyUI/MyMenuTreeEditor.vue` | 菜单树管理：搜索 + 指针拖拽排序/跨父级移动（横线＝同级、虚线框＝移入目录、浮签实时提示目标操作）；`autoExpand` 手风琴聚焦（初始仅第一层，悬停目录自动展开并收起其它目录，`autoExpandDelay` 可调）；拖拽过程零树变更、放置原地生效并 emit 深拷贝；暴露 `moveNode/revealNode` |
| `MyUI/MyDropdown.vue` | 声明式下拉/右键菜单：`items`（command/label/icon/divided/disabled/danger/selected）+ `@command(item)` 回传整个 item；trigger 支持 click/hover/contextmenu，expose `open()/close()` 供「同屏只开一个菜单」互斥管理；`#item` 作用域插槽逐项自定义（嵌项目徽标等） |
| `MyUI/MyCollapse.vue` | 折叠面板薄封装：`items`（name/title/disabled）+ `v-model` 展开项数组；`#title/#item` 作用域插槽自定义标题与内容；`accordion` 手风琴单开，高度动画与 chevron 由 EP 提供并经令牌统一观感 |
| `MyUI/MyUpload.vue` | 上传前端队列：选择/拖拽/`paste` 粘贴 + 内置类型（`allowedTypes` 精确或前缀）/大小（`maxSize` 字节）/数量（`limit`）校验，校验失败默认 message 提示（`silent` 可关）并回传 `@validate-error`；不内置上传协议——默认 auto-upload=false，文件经 `v-model` 与 `@select` 交给业务提交（自动模式经 $attrs 传 auto-upload + http-request）；expose `clear()/submit()` |
| `MyUI/MyAvatar.vue` / `MyRate.vue` / `MyTransfer.vue` | 长尾薄封装：头像（无图回退 `name` 首字母、accent 底色）、评分（label 行 + readonly/disabled）、穿梭框（`options` 声明式 + v-model 右侧键集合）；其余能力经 `$attrs` 透传 |
| `Grid/MyRow.vue` / `Grid/MyCol.vue` | 12 列响应式栅格 typed API |
| `ECharts/index.vue` | 统一图表入口；ResizeObserver、暗亮重建、keep-alive 停用释放、ARIA 摘要 |
| `ErrorMessage/{403,404,500}.vue` | 错误页，路由 catch-all 已挂载 |

### 媒体子入口 `myui/media`

媒体组件独立于根入口构建，使用时导入 `myui/media`，并按需引入 `myui/media/styles`；既有 `MyVideoPlayer` / `MyDanmaku` 仍从根入口导出。

| API | 用法要点 |
|------|----------|
| `MyImage` | ElImage 薄封装；`src/alt/fit/loading/lazy/crossorigin`、占位/错误态、单图/多图 Viewer、缩放和 toolbar 插槽；`alt` 由调用方按图片语义提供，装饰图片显式传空字符串 |
| `MyImagePreview` | 无缩略图的受控图库；`v-model`、`urlList/initialIndex`、键盘切换、缩放/旋转、关闭后焦点恢复；下载/删除/分享通过 toolbar slot 在应用层组合 |
| `MyVideoPreview` | 以 `MyVideoPlayer` 为播放核心的受控预览浮层；支持打开后播放、关闭暂停/归零、小屏全屏与焦点恢复；`videoAttrs` 透传 `controlslist` 等长尾原生属性，`opened/closed/close` 区分动画生命周期与关闭请求，不持久化观看进度 |
| `MyFilePreview` | 文档/文件预览薄层，按 `file/src/name/type` 推断 `kind`：PDF 走 `<object>` 内嵌阅读器、图片走 `img`、文本类（txt/md/json/csv/vtt/yaml…）直接渲染；图片 `alt` 与文档 `ariaLabel` 独立，超 `textMaxBytes`（默认 2MB）截断并提示。鉴权文本可注入 `textLoader(src, signal)`；未知格式经 `#fallback="{ kind, fileName, url }"` 交给应用层；`kind/url/reload` 已 expose |
| `useObjectUrl(source)` | 为 `File | Blob | null` 或响应式来源创建本地预览 URL；来源替换、组件卸载时自动 `URL.revokeObjectURL`，并暴露显式 `revoke()` |

### composables `src/composables/`

| 函数 | 用途 |
|------|------|
| `usePagination(fetch)` | 简单分页状态；标准列表优先使用 `useTableQuery` |
| `useTableQuery(fetch)` | 筛选 + 分页 + 防竞态 + AbortSignal 取消旧请求 |
| `useAsyncState(fetch)` | loading/error/data/retry + AbortSignal 取消 |
| `useDateShortcuts()` | 今天/昨天/本周/本月/上月等日期快捷项 |
| `usePageRefresh()` | 驱逐当前 keep-alive 实例后真正重挂，重跑 mounted |
| `usePermission()` | 页面和指令共用的权限判断 |
| `useTableDrag(tableRef)` | 演示用列顺序拖拽；复杂业务应改为列模型持久化 |

## 媒体无障碍与生命周期规范

1. **图片替代文本**：信息图片必须提供描述用途或内容的 `alt`；装饰图片传 `alt=""`，不要把文件名当替代文本。缩略图若是按钮的一部分，按钮本身还需有清晰可访问名称。
2. **字幕与文字稿**：有对白或关键信息的视频至少提供 `<track kind="captions">`；重要内容同时给文字稿或等价文本。字幕文件、视频源和跨域头需由部署层正确配置。
3. **autoplay**：默认不自动播放带声音媒体。确需自动播放时使用 muted，并处理浏览器拒绝 Promise 的情况，始终保留可操作的播放控件。
4. **键盘与焦点**：预览触发器使用原生 button/link；受控 Viewer/Dialog 打开后保持焦点圈可见，Escape 策略明确，关闭后恢复到原触发元素。不要让浮层中的业务 toolbar 破坏 focus trap。
5. **reduced-motion**：装饰性弹幕、自动轮播和动画预览应尊重 `prefers-reduced-motion`；用户要求减少动态时冻结或关闭，而不是仅降低速度。
6. **Object URL 回收**：`URL.createObjectURL()` 创建的地址必须在文件替换、清除和组件卸载时调用 `URL.revokeObjectURL()`；优先使用 `useObjectUrl`，不要把 Blob URL 持久化到 store 或 localStorage。

## 媒体能力边界

- `MyVideoPlayer` 使用浏览器原生媒体能力，不内置 HLS、DASH、DRM、清晰度选择、观看历史或业务埋点。需要流媒体协议时由应用选择适配器；DRM 还需许可证服务、浏览器兼容和安全审查。
- 文档预览只下沉浏览器原生可渲染的格式：PDF（`MyFilePreview` 内嵌 `<object>` 阅读器）、图片与文本类。Office、CAD 等需要解析器或服务端转换的格式不做公共预览器——优先下载或在可信服务端转换为 PDF/图片，由应用层对接；iframe/第三方在线预览需单独评估 CSP、sandbox、鉴权 URL 泄漏、跨域与隐私。
- 上传前端队列用 `MyUpload`（选择/拖拽/粘贴 + 本地校验）；上传协议仍在应用层——API 地址、鉴权/签名、分片/秒传/重试、云存储、病毒扫描、图片裁剪与业务校验不进库（自动模式经 `http-request` 注入业务请求函数）。

### 指令与 store

- `v-auth="'admin:users'"`：按钮级权限，权限码来自后端 permissions 列表。
- `useGlobalStore()`：`isDark`/`isCollapse`/`cnMarketColor` 等 UI 开关。
- `useAuthStore()`：token/用户/权限/菜单（登录、fetchMe、logout 全在这）。

## 新写组件规范

1. **SFC 顺序**：`<script setup lang="ts">` → `<template>` → `<style scoped lang="scss">`。
2. **必须有** `defineOptions({ name: 'XxxYyy' })`，PascalCase，双词以上避免与 HTML/EP 组件撞名。
3. **props 用类型声明**：

```ts
const props = defineProps<{
  item: DemoItem
  loading?: boolean
}>()
const emit = defineEmits<{ refresh: []; close: [] }>()
```

4. **样式零令牌违规**：只用 `var(--xxx)` / `$xxx` / 全局工具类；scoped 里写布局与组件特有样式。
5. **组件内不发请求**（展示组件）：数据由父级传入；容器组件（页面级）才调 api。
6. 单文件 > 300 行的组件考虑再拆（页面级拆分约定见 01）。

## 新写 composable 规范

- 文件名 = 函数名（`usePagination.ts`），一个文件一个导出。
- 头部注释一行说清"包含：…"（与 api 模块同风格）。
- 返回 refs + 操作函数，不返回 reactive 大对象；不耦合业务 api（保持可跨项目复制）。
- 与 `@vueuse/core` 重复的能力直接用 vueuse（项目已依赖：`useDebounceFn`、`useFullscreen` 等）。

## ECharts 使用样例

```vue
<template>
  <div class="panel">
    <Chart :option="barOption" height="320px" :loading="loading" />
  </div>
</template>
<script setup lang="ts">
import Chart from '@/components/ECharts/index.vue'
// option 里的颜色不要硬编码 hex：取 ECharts/config 的主题色，
// 或用 getComputedStyle 读 --accent 等令牌，保证暗/亮切换一致
</script>
```
