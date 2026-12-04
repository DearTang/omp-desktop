# 02 · 设计令牌与主题规范

## 双层令牌体系

| 层 | 文件 | 形态 | 用途 |
|----|------|------|------|
| 编译期 | `styles/_variables.scss` | SCSS 变量 `$xxx` | 字号/间距/圆角/时长/布局尺寸等**不随主题变**的常量，vite `additionalData` 全局注入 |
| 运行期 | `styles/tokens.scss` | CSS 自定义属性 `--xxx` | 颜色/阴影/玻璃效果等**随主题切换**的变量，定义在 `:root,html.dark` 与 `html.light` |

**判断放哪层**：主题切换要变 → tokens.scss；任何主题下都一样 → _variables.scss。

### 令牌清单速查

```scss
// _variables.scss（SCSS $，全局注入，组件里直接用）
$fs-xs..$fs-3xl        // 字号 12/13/14/16/20/24/30
$space-1..$space-12    // 间距 4/8/12/16/20/24/32/40/48（4px 基准）
$radius-sm/md/lg/full  // 6/8/12/9999
$duration-fast/base/slow // 120/180/240ms；$ease-out
$sidebar-width / $sidebar-collapsed / $topbar-height / $tabsbar-height / $footer-height
$font-sans / $font-mono
```

```scss
// tokens.scss（CSS var(--xxx)，运行期）
--bg-base / --bg-surface / --bg-elevated / --bg-overlay     // 表面从深到浅
--surface-translucent(-hover)                                // 半透明面板
--border-subtle / --border-base / --border-strong            // 边框三档
--text-primary / -secondary / -tertiary / -disabled          // 文字四档
--accent(-hover/-active/-subtle/-fg)                         // 强调色（青绿）
--up / --down（A 股惯例红涨绿跌）+ -subtle                     // 涨跌色
--success / --warning / --danger / --info                    // 状态色
--table-header-bg / -text / --table-row-hover-bg / -selected-bg // 表格语义角色
--font-size-metadata / --control-height-sm / -md / --icon-size // 密度与控件角色
--chart-1..--chart-8                                          // 图表色板（经 chart-palette.ts 转 rgb）
--shadow-sm / -md / -lg                                      // 阴影三档
--glass-blur / --glass-bg(-strong) / --glass-border(-strong) / --glass-highlight
--glow-accent(-strong)                                       // 玻璃/光晕 token
--font-sans / --font-mono                                    // 字体
```

## 应用与 MyUI token 权威边界

- **应用侧 `styles/tokens.scss` 是业务语义与外观覆盖的权威源**：应用的色相、明暗主题、玻璃与实心度等由它定义和覆盖，业务页面只消费令牌。
- **MyUI 是库组件基础 token 的权威源**：库组件自身的基础 token 由 MyUI 提供，应用不复制或另建一套库组件变量。
- **`styles/_variables.scss` 负责消费字号变量**：`$fs-*` 通过 `var(--fs-*, calc(... * var(--fs-scale, 1)))` 消费字号，不写死 px；应用与 MyUI、Element Plus 共享同一套 `--fs-*` 字号源。
- **当前不引入 theme-v2**。未来若切换，必须明确 `--accent-hue`（应用业务外观）与 `--myui-accent-hue`（MyUI 库组件）的同步职责，并说明 `solidity` / `--ui-solidity` 的应用覆盖与 MyUI 基础值之间的优先级，避免双重权威。

## 使用规则

### 1. 禁止硬编码

```scss
// ✅ 正确
color: var(--text-secondary);
padding: $space-3 $space-5;
font-size: $fs-sm;

// ❌ 禁止
color: #8a94a6;
padding: 12px 20px;
font-size: 13px;
background: rgba(255,255,255,.06);
```

例外：`tokens.scss` / `element-theme.scss` 自身（令牌定义处）允许写原始值。

### 2. Element Plus 组件必须透过映射层

`element-theme.scss` 已把 EP 的 `--el-*` 变量全部映射到本体系（含主色 light-3/5/7/8/9 色阶）。
业务代码**不要**直接改 `--el-color-primary` 之类——改令牌，EP 全组件自动跟随。
历史教训：旧版 ThemeDrawer 只 setProperty 单个 `--el-color-primary`，色阶渗不下去，按钮/边框/浅底全不匹配。

### 3. 涨跌色语义（A 股）

- 红涨绿跌是产品语义，**必须**用 `--up` / `--down`，禁止用 success/danger 表达涨跌。
- 表格列：`class-name="up"` / `"down"`（element-theme.scss 已定义单元格配色）；行内元素用工具类 `.up` / `.down`。
- 用户偏好切换（红涨绿跌 ↔ 绿涨红跌）由 global store 的 `cnMarketColor` 控制，令牌层吸收，页面不判断。

### 4. 数字排版

- 数字/代码/IP/URL 列：`class-name="num"`（等宽字体 + `tabular-nums`）。
- 行内数字：工具类 `.num`。html 已全局开启 `font-variant-numeric: tabular-nums`。

### 5. 玻璃 token 使用边界

- **弹窗/浮层**（dialog/popper/dropdown）：`--glass-bg-strong` + `--glass-blur`，element-theme.scss 已统一处理，页面不要自己写。
- **卡片/面板**：优先 `.panel`（半透明轻玻璃）或 `.glass-panel`（强玻璃悬浮感），不要手写 backdrop-filter。
- 玻璃效果依赖背景有“光”可透：页面底色/光晕由 `App.vue` 与 `WorkbenchShell` 承载，不要在业务页面再叠加大面积 blur。

## 主题切换机制

- 默认**暗色**；`global` store 的 `isDark` 驱动，`App.vue` watch 同步 `html.dark` / `html.light` class。
- 切换只换 class，所有色值令牌自动翻转——页面代码零感知。
- ECharts 图表通过 `styles/chart-palette.ts` 读取 `--chart-1..8` 并响应主题、accent hue 与 token 变化；业务代码不传固定十六进制色板。

## 工具类速查（utilities.scss）

| 类 | 用途 |
|----|------|
| `.page-container` / `.page-wide` / `.page-narrow` | 页面容器限宽（90vw / 100% / 1200px） |
| `.panel` / `.glass-panel` / `.glow-accent` | 内容面板三档 |
| `.toolbar` / `.toolbar.between`（含 `.toolbar-left/right`） | 筛选工具栏 |
| `.table-panel` | 表格面板（padding 0 + overflow auto，配合 fixed 列） |
| `.pagination-wrap` | 表格底部分页条 |
| `.up` / `.down` / `.num` | 涨跌色 / 等宽数字 |
| `.text-secondary` / `.text-tertiary` / `.text-muted` | 语义文字色 |
| `.flx-center` / `.flx-align-center` / `.flx-justify-between` / `.flx-wrap` | flex 布局 |
| `.sle` / `.mle` | 单行/两行省略 |
| `.fade-in-up` / `.route-fade-*` | 入场/路由过渡 |

页面 scoped 样式里**不要重复定义以上类**（历史上 20+ 页面各自复制了 `.toolbar`/`.pagination-wrap`，已收敛）。
