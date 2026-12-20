# 16 · 设置中心重设计规范

> 本文是设置中心信息架构与交互的**单一权威**。桌面端重建为 GPUI 原生应用时按本文施工；
> 字段归属的唯一事实源是 `src/config/settings-fields.json`（由 `scripts/gen-settings-fields.mjs` 生成，
> `tests/settings-field-metadata.test.ts` 守双向覆盖）。
>
> 状态：v1（2026-12-19）。对应实施计划「阶段 3：设置中心重建」。

## 1. 为什么要重做

现状设置中心的实测规模（不是估计）：

| 指标 | 数值 | 出处 |
| --- | --- | --- |
| 分区数 | 25 | `src/views/settings/index.vue:570-607` |
| 区块数 | 28 | 源码 `block-title` 统计 |
| 字段行 | 137（其中 4 行是空标签的纯操作行） | 源码 `field-label` 统计 |
| 表单原语覆盖 | 仅 9 个分区用 `settings-block` + `field-row`；其余 17 个是各自独立的列表 / 树 / 表 / 仪表盘面板 | `src/views/settings/components/**` |
| 代码量 | `index.vue` 2378 行 + 56 个组件约 3.16 万行 ≈ 3.4 万行 | — |
| 搜索能力 | 只匹配分区名 / key / 别名 | `src/services/omp/settings-search.ts` |
| 分类 | 3 个分组（通用设置 / Agent 配置 / 统计与关于），与内容错配 | `index.vue:612-616` |

三个具体痛点：

1. **分类有误。** 模型设置挂在「通用设置」里；自动重试、自动切换、自动降级分居三页；
   上下文文件与自进化分居两页；omp 配置浏览挂在「Agent 配置」里。用户找一条重试设置要翻三个分区。
2. **内容过多、没有细分。** `basic` 一个分区塞了 16 个区块 39 个字段行；`model` 分区 4422 行；
   `plugins` 分区 4077 行。页面没有小节锚点，长页面只能靠滚动找。
3. **搜索不好用。** 想找「代理端口」，搜不到——分区名叫「基础」，字段名根本不参与搜索。

## 2. 目标与判据

| 维度 | 现状 | 目标 |
| --- | --- | --- |
| 分区粒度 | 25 个平铺分组 | **6 个域 / 35 个子页**（字段元数据表实测：通用 8、外观 5、模型与对话 6、扩展 6、工作区 5、数据与系统 5） |
| 可搜索性 | 只搜分区名 | 搜**字段名**（中/英）+ 关键词，命中直达并高亮 |
| 分类正确性 | 见上 | 自动切换 / 重试 / 降级合并为「可靠性」；上下文 / 记忆 / 自进化合并；模型独立成域 |
| 内容密度 | 单页可达 16 区块 | 单子页 ≤ 8 区块，超出用页内锚点 |
| 生效值可见性 | 9 处双源设置只呈现一份 | 每处双源标注真值来源，可一键查看引擎实际值 |
| 浮层规范 | 36 个浮层、18 种自定义宽度、`danger` 用 0 次 | 三类规范、四档宽度、危险态统一 |

**验收判据**：任意字段 ≤ 2 次点击可达；搜索任意字段名 ≤ 1 次输入 + 1 次回车命中并滚动定位；
25 个原分区 100% 有明确归属；元数据表与源码双向零差异。

## 3. 信息架构：6 域 / 35 子页

```svg
<svg width="900" height="430" viewBox="0 0 900 430" xmlns="http://www.w3.org/2000/svg" font-family="Microsoft YaHei, sans-serif" font-size="12">
  <rect width="900" height="430" rx="8" fill="#10141b"/>
  <text x="20" y="28" fill="#dbe3ee" font-weight="600">设置中心 · 6 域 / 35 子页</text>

  <g>
    <rect x="20" y="46" width="140" height="40" rx="6" fill="#1d2938" stroke="#2f4258"/>
    <text x="34" y="63" fill="#c9d6e6" font-weight="600">通用</text>
    <text x="34" y="79" fill="#7c8798">General · 8 页</text>
    <text x="176" y="60" fill="#8a97a8">语言与输出 · 启动与窗口 · 会话与并发</text>
    <text x="176" y="78" fill="#8a97a8">网络与代理 · 通知与提醒 · 快捷键 · 隐私与遥测 · 日志与诊断</text>
  </g>

  <g>
    <rect x="20" y="98" width="140" height="40" rx="6" fill="#1d2938" stroke="#2f4258"/>
    <text x="34" y="115" fill="#c9d6e6" font-weight="600">外观</text>
    <text x="34" y="131" fill="#7c8798">Appearance · 5 页</text>
    <text x="176" y="112" fill="#8a97a8">主题与配色 · 字体与密度 · 布局与信息</text>
    <text x="176" y="130" fill="#8a97a8">窗口与背景 · 悬浮球与桌宠</text>
  </g>

  <g>
    <rect x="20" y="150" width="140" height="40" rx="6" fill="#223047" stroke="#3d5b7d"/>
    <text x="34" y="167" fill="#e6eefb" font-weight="600">模型与对话</text>
    <text x="34" y="183" fill="#8fa3bd">Model · 6 页</text>
    <text x="176" y="164" fill="#b9c8dc">提供商与模型 · 默认值 · 可靠性</text>
    <text x="176" y="182" fill="#b9c8dc">上下文与记忆 · 提示词与人格 · 压缩</text>
  </g>

  <g>
    <rect x="20" y="202" width="140" height="40" rx="6" fill="#1d2938" stroke="#2f4258"/>
    <text x="34" y="219" fill="#c9d6e6" font-weight="600">扩展</text>
    <text x="34" y="235" fill="#7c8798">Extensions · 6 页</text>
    <text x="176" y="216" fill="#8a97a8">MCP 服务器 · 技能 · 插件</text>
    <text x="176" y="234" fill="#8a97a8">命令与钩子 · 工具 · 子智能体</text>
  </g>

  <g>
    <rect x="20" y="254" width="140" height="40" rx="6" fill="#1d2938" stroke="#2f4258"/>
    <text x="34" y="271" fill="#c9d6e6" font-weight="600">工作区</text>
    <text x="34" y="287" fill="#7c8798">Workspace · 5 页</text>
    <text x="176" y="268" fill="#8a97a8">项目 · 终端 · 远程开发</text>
    <text x="176" y="286" fill="#8a97a8">omp 配置 · 远程访问</text>
  </g>

  <g>
    <rect x="20" y="306" width="140" height="40" rx="6" fill="#1d2938" stroke="#2f4258"/>
    <text x="34" y="323" fill="#c9d6e6" font-weight="600">数据与系统</text>
    <text x="34" y="339" fill="#7c8798">Data · 5 页</text>
    <text x="176" y="320" fill="#8a97a8">用量统计 · 回收站与保留 · 配置目录</text>
    <text x="176" y="338" fill="#8a97a8">应用接口 · 关于与更新</text>
  </g>

  <rect x="600" y="46" width="280" height="300" rx="6" fill="#141c26" stroke="#2b3a50"/>
  <text x="616" y="68" fill="#c9d6e6" font-weight="600">左栏（200px）</text>
  <rect x="616" y="80" width="248" height="112" rx="5" fill="#18212e"/>
  <text x="628" y="99" fill="#8fa3bd" font-size="11">上段：域切换（6 项 + 计数）</text>
  <text x="628" y="118" fill="#6ea8fe" font-size="11">▸ 模型与对话 · 6</text>
  <text x="628" y="136" fill="#66738a" font-size="11">通用 · 8　外观 · 5</text>
  <text x="628" y="154" fill="#66738a" font-size="11">扩展 · 6　工作区 · 5</text>
  <text x="628" y="172" fill="#66738a" font-size="11">数据与系统 · 5</text>
  <rect x="616" y="204" width="248" height="122" rx="5" fill="#18212e"/>
  <text x="628" y="223" fill="#8fa3bd" font-size="11">下段：当前域的子页</text>
  <text x="628" y="242" fill="#6ea8fe" font-size="11">提供商与模型</text>
  <text x="628" y="260" fill="#66738a" font-size="11">默认值</text>
  <text x="628" y="278" fill="#66738a" font-size="11">可靠性</text>
  <text x="628" y="296" fill="#66738a" font-size="11">上下文与记忆</text>
  <text x="628" y="314" fill="#66738a" font-size="11">提示词与人格 · 压缩</text>
</svg>
```

**左栏是两段列表，不是三级树。** 上段选域（6 项，带子页计数），下段列当前域的子页。
GPUI 侧的 `MySettingsPanel` 只支持单级分区列表，装不下两级，因此左栏**自绘**（`MyListRow` + `MyIcon` + 主题 token）。

**子页数说明**：域划分来自实施计划（通用 6 + 外观 5 + 模型与对话 6 + 扩展 6 + 工作区 5 + 数据与系统 5 = 33）。
实施时把「通用」下的「启动与窗口」拆出「会话与并发」，并新增「网络与代理」独立成页 —— 因为
启动项 / 代理 / 会话并发是三类互不相干的东西，塞在一页里就是新的分类错误。合计 **35 个子页**，
以 `src/config/settings-fields.json` 的 `pages` 为准（字段数：通用 30、外观 21、模型与对话 30、
扩展 7、工作区 49、数据与系统 13，共 150 个字段）。

### 3.1 25 个原分区 → 新子页映射

| 域 | 子页 | 来源（原分区 / 区块） |
| --- | --- | --- |
| **通用** | 语言与输出 | basic(语言)、输出语言 |
| | 启动与窗口 | basic(开机自启、启动恢复、启动项选择) |
| | 会话与并发 | basic(仅桌面端会话、空闲退出、ask 超时、跨项目协作、存活上限、内存阈值) |
| | 网络与代理 | basic(网络代理全部 6 项) |
| | 通知与提醒 | basic(完成提醒) |
| | 快捷键 | shortcuts（5 个应用级快捷键，来自 `config/shortcuts.ts`） |
| | 隐私与遥测 | basic(TelemetrySettings) |
| | 日志与诊断 | basic(日志、omp gc) |
| **外观** | 主题与配色 | appearance(明暗、强调色、正文主题、主题快照) |
| | 字体与密度 | appearance(透明度、字号、动效) |
| | 布局与信息 | appearance(分屏、信息栏、用量展示) |
| | 窗口与背景 | appearance(窗口材质、背景) |
| | 悬浮球与桌宠 | appearance(悬浮球、桌宠) |
| **模型与对话** | 提供商与模型 | model(CRUD、预设导入导出、OAuth 登录) |
| | 默认值 | basic(新建会话默认：模式 / 模型 / 思考等级) |
| | 可靠性 | autoRetry(错误码重试、空回合催促、降级链)、basic(自动降级)、autoSwitch(自动切换规则 + 执行日志) |
| | 上下文与记忆 | context(8 槽位 + 编辑器)、basic(记忆开关)、evolution(自进化) |
| | 提示词与人格 | prompts、personas |
| | 压缩 | model(压缩阈值)、basic(自动压缩) |
| **扩展** | MCP 服务器 | mcp |
| | 技能 | skills |
| | 插件 | plugins |
| | 命令与钩子 | commands + hooks |
| | 工具 | tools |
| | 子智能体 | subagents |
| **工作区** | 项目 | projects |
| | 终端 | terminal |
| | 远程开发 | remoteDev |
| | omp 配置 | ompConfig |
| | 远程访问 | remote(远程控制、二维码、模型同步、会话同步) |
| **数据与系统** | 用量统计 | usage |
| | 回收站与保留 | basic(回收站、自动归档、提问历史) |
| | 配置目录 | basic(omp 配置目录) |
| | 应用接口 | appControl |
| | 关于与更新 | about |

### 3.2 四处分类纠错

| 纠错 | 原状 | 新归属 | 解决什么 |
| --- | --- | --- | --- |
| 合并可靠性 | 自动切换 / 自动重试 / 降级链 / 自动降级分居三页 | 「模型与对话 › 可靠性」 | 找一条重试设置要翻三个分区 |
| 合并上下文与记忆 | 上下文文件、记忆开关、自进化分居两页 | 「模型与对话 › 上下文与记忆」 | 记忆相关设置散落 |
| 模型独立成域 | 模型挂在「通用设置」组 | 「模型与对话」域 | 模型是重灾区，不该和语言、开机自启同组 |
| omp 配置归位 | omp 配置浏览挂在「Agent 配置」组 | 「工作区 › omp 配置」 | 它是 omp 引擎配置，不是桌面端 Agent 配置 |

另有两处**主动拆分**（实施计划未列，按实测内容补）：通用域的「启动与窗口」拆出「会话与并发」，
并新增「网络与代理」独立成页 —— 启动项 / 代理 / 会话并发互不相干。

## 4. 页内布局规范

```svg
<svg width="820" height="360" viewBox="0 0 820 360" xmlns="http://www.w3.org/2000/svg" font-family="Microsoft YaHei, sans-serif" font-size="12">
  <rect width="820" height="360" rx="8" fill="#10141b"/>
  <rect x="1" y="1" width="818" height="52" rx="7" fill="#171d27"/>
  <text x="18" y="26" fill="#dbe3ee" font-weight="600">可靠性</text>
  <text x="18" y="43" fill="#7c8798">自动切换、重试与降级链</text>
  <rect x="560" y="14" width="180" height="26" rx="5" fill="#1d2735"/>
  <text x="572" y="31" fill="#7c8798">搜索设置…</text>
  <text x="756" y="31" fill="#8fa3bd">⋯</text>
  <rect x="1" y="54" width="818" height="92" fill="#0e131a"/>
  <text x="20" y="76" fill="#c9d6e6" font-weight="600">自动重试</text>
  <text x="20" y="92" fill="#66738a">按错误码重试失败请求</text>
  <text x="24" y="120" fill="#8a97a8">连接错误</text>
  <rect x="700" y="108" width="40" height="20" rx="10" fill="#2c4a6e"/>
  <circle cx="730" cy="118" r="7" fill="#dbe3ee"/>
  <text x="24" y="140" fill="#8a97a8">速率限制</text>
  <rect x="700" y="128" width="40" height="20" rx="10" fill="#26313f"/>
  <circle cx="710" cy="138" r="7" fill="#7c8798"/>
  <rect x="1" y="147" width="818" height="70" fill="#0e131a"/>
  <text x="20" y="169" fill="#8fa3bd">▸ 高级设置</text>
  <text x="120" y="169" fill="#5f6c7e">降级链、空回合催促、引擎只读生效值</text>
  <rect x="1" y="218" width="818" height="60" fill="#0e131a"/>
  <text x="20" y="240" fill="#c9d6e6" font-weight="600">自动切换</text>
  <text x="20" y="256" fill="#66738a">按规则在模型间切换</text>
  <text x="20" y="272" fill="#5f6c7e">3 条规则 · 切换记录</text>
  <rect x="1" y="279" width="818" height="80" fill="#0e131a"/>
  <rect x="1" y="279" width="818" height="80" fill="none" stroke="#5a2b2b"/>
  <text x="20" y="301" fill="#e59a9a" font-weight="600">危险操作</text>
  <rect x="20" y="314" width="120" height="26" rx="5" fill="none" stroke="#8a3b3b"/>
  <text x="34" y="331" fill="#e59a9a">清空切换记录</text>
</svg>
```

| 元素 | 规范 |
| --- | --- |
| 页头 | `MyPageHeader`：标题 + 一句说明 + 右侧页内操作 + 搜索入口。高度固定，与主页顶栏同高 |
| 区块 | `MySection`：标题 + 一行说明 + 内容，区块间 24px |
| 字段行 | `MyFieldRow`：标签列固定 220px（左）/ 控件列右对齐；控件下方一行说明（12px 次要色）；一行一设置，不并排 |
| 开关型 | 标签 + 说明在左，`MyToggle` 在右；开关本身是唯一可点区（热区 ≥ 32×20） |
| 选择型 | `MySelect` / `MySegmented` / `MyRadioGroup`；选项 > 5 用 `MyCombobox` |
| 数值型 | `MyNumberField` / `MySlider`（带单位与范围提示） |
| 基础 / 高级 | 默认只渲染基础项；「高级设置」用 `MyCollapse` 折叠，标题带条目数；通用域提供全局开关让高级项默认展开 |
| 危险操作 | 独立区块，红框 + 破坏性按钮 + 二次确认；不与普通设置混排 |
| 双源项 | 字段行右侧加「查看实际生效值」按钮，展开只读面板显示引擎侧真值与本地待写入值的差异 |
| 长页锚点 | 子页 > 8 区块时，右侧 160px 窄栏列区块锚点（视口 ≥ 1400px 才显示） |
| 状态 | 加载 `MySkeleton` / `MyAsyncState`；空 `MyEmpty`；错误 `MyResultState`；预览模式（远程端无命令能力）用顶部 NoticeBar 说明 |

## 5. 字段级搜索（新增能力）

### 5.1 字段元数据表

唯一事实源：`src/config/settings-fields.json`。

```jsonc
{
  "id": "model.reliability.retryCodes",   // 稳定 id，永不改
  "domain": "model",
  "page": "model.reliability",
  "group": "retry",
  "groupLabel": "自动重试",                // 页内区块的中文名
  "labelKey": "omp.autoRetryCodesLabel",   // i18n 键（标签文案从中英语言包取）
  "descKey": "omp.autoRetryCodesLabel",    // 可选，说明文案
  "keywords": ["错误码", "error code", "429", "503"],
  "storage": "config.yml",                 // localStorage | config.yml | models.yml | mcp.json | state.json | native
  "control": "Button",                     // Toggle | Select | Slider | NumberField | Input | Button
  "kind": "field",                         // field | panel | dynamic
  "dualSource": "config.yml retry.*",      // 有双源时填真值路径
  "origins": [{ "file": "src/views/settings/components/AutoRetryPanel.vue", "line": 226 }]
}
```

`labelKey` 是唯一必须的字段：`labelKey` / `descKey` 指向中英语言包，标签文案不在 JSON 里重复一份
（否则词条会有一处过期）。`control` 与 `groupLabel` 由生成脚本从源码抽取 / 由 `GROUP_LABELS` 表给出。

`kind` 三值的含义（决定测试怎么校验它）：

- `field` —— 表单字段，标签渲染在 `field-label` 里；
- `panel` —— 锚定整个面板，标签渲染在面板标题（`cap-title` / `plugin-title` / `:title`）或导航项里；
- `dynamic` —— 标签由 `v-for` 定义表渲染（如快捷键来自 `config/shortcuts.ts`）。

生成与校验：

```
node scripts/gen-settings-fields.mjs          # 重新生成
node scripts/gen-settings-fields.mjs --check  # 校验与源码/设计是否同步
npx vitest run tests/settings-field-metadata.test.ts
```

**生成脚本不是唯一入口**：`FIELDS` 归属表（页面 / 区块 / id / 关键词 / 落点）是**人工设计**，
改归属要同时改脚本与 JSON；脚本从源码抽取的只是「labelKey ↔ 渲染点」的对应关系。
`--check` 用于 CI 拦截漂移。

### 5.2 匹配规则

- 归一化：转小写、去空格、全角转半角。
- 匹配源：`id` + `label.zh/en` + `desc.zh/en` + `keywords`。
- 中文：子串匹配（"代理" 命中「网络与代理 › 代理端口」）。
- 英文：分词后要求全部词命中（"auto retry" 命中「Automatic retry」）。
- 排序：完全相等 > 前缀命中 > 子串命中；同页内按登记表顺序。
- 无结果：提示 + 用编辑距离给出 3 个相近词建议。

### 5.3 交互

1. 页头右侧搜索框（`MyInput`，`prefix=Search`），聚焦即弹结果浮层（`MyPopover`，宽 420px）。
2. 输入 ≥ 1 字符出结果，每条 = 字段标签 + 所属路径「模型与对话 › 可靠性 › 自动重试」+ 命中片段高亮。
3. ↑↓ 选择，Enter 跳转：切到对应域与子页 → 滚动定位到该字段 → 该字段行高亮 1.2s。
4. 深链：URL 带 `?domain=&page=&field=<id>`，可分享；旧 `?section=<key>` 按 §3.1 映射表翻译到新页面。
5. 全局 `Ctrl+K` 命令面板**额外**接入同一索引 —— 键位沿用主页现状，不新增。

### 5.4 落地顺序

字段元数据层必须**先于**页面重写完成，且不与页面重写并行：元数据是搜索与归位的基础，
先有表才能验证「无孤儿设置项」。

## 6. 浮层规范（三类）

| 类型 | 判据 | 组件 | 规则 |
| --- | --- | --- | --- |
| 确认型 | 一个动作 + 一句话后果 | `confirm_dialog` | 危险态不默认聚焦确认；按钮文案写动词 |
| 表单型 | ≤ 6 字段，提交即关 | `MyDialog` + `FormModel` | 提交中禁关；校验失败不丢输入 |
| 管理型 | 列表 + 详情 + 操作，或内容超过一屏 | `MyDrawer` / 独立页 | **禁止居中弹窗** |

**统一项**：宽度只用四档（sm 420 / md 520 / lg 720 / xl 960），废除现存 18 种自定义宽度；
破坏性按钮统一用 `danger` 语义（现在全仓 0 次使用）；提交中态统一（现在仅 3 处有 `confirmLoading`）。

### 6.1 36 个浮层的归位

设置页相关的 14 个：

| 现浮层 | 行数 | 归位 |
| --- | --- | --- |
| `McpServerFormDialog` | 172 | 表单型 → 收进「扩展 › MCP 服务器」页内 |
| `McpToolsDialog` | 241 | 管理型 → 抽屉 |
| `MarketSourcesDialog` | 184 | 表单型 → 「扩展 › 技能 / 插件」页内 |
| `MarketplaceSourcesDialog` | 216 | 管理型 → 抽屉 |
| `PluginDetailDialog` | 385 | 管理型 → 抽屉 |
| `ProviderLogoutDialog` | 231 | 管理型 → 抽屉 |
| `ExpertLibraryDialog` | 633 | 管理型 → 抽屉 |
| `QuotaVarsDialog` | 482 | 管理型 → 「模型与对话 › 默认值」页内区块 |
| `CompactThresholdDialog` | 883 | 管理型 → 「模型与对话 › 压缩」页内区块 |
| `AboutDialog` | 222 | 详情型 → 「数据与系统 › 关于与更新」页内区块 |
| `SessionStatsDialog` | 185 | 详情型 → 「工作区 › 项目」页内区块 |
| `RemoteProjectDialog` | 221 | 表单型 → 「工作区 › 远程开发」页内 |
| `RemoteDirPicker` | 120 | 表单型，保持弹窗（选择器语义） |
| `DiffCommentDialog` | 146 | 表单型，保持弹窗 |

主页触发的 11 个（`FlowCompose` / `FlowEditor` / `FlowLibrary` / `ScheduleManager` /
`SessionSync` / `RecycleBin` / `WorktreeList` / `QueueEdit` / `QueueConsolidation` /
`AbnormalSessions` / `UiRequest`）**保持现状** —— 主页不改（见 `18-home-behavior-baseline.md`）。

另有 **54 处内联弹窗散落在 28 个面板文件**（`PluginsPanel` 独占 13 处），迁移时统一按三类规范收敛。

## 7. 双源配置收敛

9 处双源或语义重叠，逐条定「谁是真相」：

| 设置 | 真值来源 | 界面呈现 |
| --- | --- | --- |
| 供应商列表 | `models.yml` | 面板编辑 `models.yml`，localStorage 仅缓存 |
| 自动重试 | `config.yml retry.*` | 面板编辑 config.yml，store 只读镜像 |
| 压缩阈值 | `config.yml compaction.modelThresholds` | 同上 |
| MCP 默认加载 | `mcp.json enabled` | 同上 |
| 记忆开关 | `config.yml memory.backend` | 同上 |
| 审批档位 | `config.yml approvalMode` | 同上 |
| 主题 | `config.yml theme.*` | 同上 |
| 自动切换规则 | localStorage | 保留本地，标注「仅本机」 |
| 项目顺序 / 折叠 | Rust `app-state` | 保留 |

界面规则：真值在 omp 配置的字段，行尾显示「实际生效值」按钮，展开只读面板显示引擎侧当前值与
本地待写入值的差异；写入成功后两边一致。**迁移时先做归属收敛再动界面** —— 否则界面迁完仍然分叉。

## 8. GPUI 组件映射

| 设置页元素 | kit 组件 | 备注 |
| --- | --- | --- |
| 两段左栏 | 自绘（`MyListRow` + `MyIcon` + token） | `MySettingsPanel` 单级，不适用 |
| 页头 | `MyPageHeader` | |
| 区块 | `MySection` | |
| 字段行 | `MyFieldRow` | 需加一个可选「说明副行」参数 |
| 表单容器 | `MyForm` / `MyFormItem` / `MyFieldShell` | 异步校验、字段联动、防误关 |
| 开关 / 选择 / 数值 / 文本 | `MyToggle` / `MySelect` / `MyCombobox` / `MyRadioGroup` / `MySegmented` / `MyNumberField` / `MySlider` / `MyInput` / `MyTextArea` | |
| 折叠 | `MyCollapse` | 高级项 |
| 列表 | `MyListRow` / `MyDataTable` / `MyTree` / `MyDraggableList` | 面板型分区 |
| 空 / 错 / 载入 | `MyEmpty` / `MyResultState` / `MySkeleton` / `MyAsyncState` | |
| 搜索浮层 | `MyInput` + `MyPopover` | 结果列表自绘 |
| 确认 / 表单 / 管理 | `confirm_dialog` / `MyDialog` / `MyDrawer` | |
| 持久化 | `ext::settings`（白名单 + 原子写） | 与现有落点通过一次性迁移对齐 |
| 图表 | `ext::Chart` | 用量统计页 |

**需扩 kit 的最小集**：`MyFieldRow` 加一个可选 `description` 参数（现无说明副行槽位）。
`MySettingsPanel` 保持不动。

## 9. 实施顺序与验收

| 步 | 内容 | 验收 |
| --- | --- | --- |
| 1 | 字段元数据表落地（本文档 + JSON + 生成脚本 + 双向覆盖测试） | `tests/settings-field-metadata.test.ts` 全绿；`--check` 通过 |
| 2 | 双源归属收敛（先定真值，再动界面） | 9 处双源各有明确真值来源与界面呈现 |
| 3 | 左栏两级导航 + 35 个子页骨架 | 任意子页 ≤ 2 次点击可达 |
| 4 | 字段级搜索接入 | 搜字段名命中直达并高亮 |
| 5 | 页面内容迁移（表单型统一 `MyFieldRow`；面板型保留内部结构） | 25 个原分区 100% 有归属，无孤儿 |
| 6 | 浮层归位（三类规范） | 设置页相关 14 个浮层零例外 |

## 10. 已知取舍

- **17 个面板型分区不做统一模板。** 它们结构各异（列表 / 树 / 表 / 仪表盘 / 编辑器），
  强行抽象出的通用模板会比现状更糟。只统一页头、区块标题层级与搜索接入。
- **`plugins`（4077 行）与 `model`（4422 行）内部不改结构。** 只做页头与搜索接入。
- **元数据表里的 `storage` 是「真相落点」的标注，不是读写的唯一入口。**
  迁移期仍按现有读写路径走，标注只用于暴露双源。
- **旧 `?section=` 深链暂保兼容**，按 §3.1 映射表翻译；确认无外部依赖后可废弃。


## 11. 阶段 0 的原型（已落地）

`my-gpui-kit` 的 Story 新增「重设计」分区（`crates/story/src/settings_redesign.rs`），
用真实字段元数据渲染本文描述的界面：

- 两级左栏（域 → 子页）+ 页内区块 + 一行一设置的字段行 + 高级项折叠 + 危险操作区；
- 字段级搜索：输入 → 结果列表（带「域 › 子页 › 区块」路径）→ 点击跳转并高亮该字段；
- 三类浮层样例：确认型（`confirm_dialog`）、表单型（`MyDialog`）、管理型（`MyDrawer`）。

数据由 `scripts/gen-settings-fields.mjs` 的输出转写到 `crates/story/src/settings_data.rs`，
字段名、说明与关键词与真实产品一致。

启动方式：`story --section 9 [--search "代理"]`。

原型同时暴露并修掉了两个真实缺陷：

| 缺陷 | 修法 |
| --- | --- |
| my-gpui-kit 把 gpui-component 的 `tokens.switch`（**未选中**的轨道色）映射成 accent，开与关都是青色，开关看不出状态 | 改为 `border_base`，与 MyUI 的 `--border-base` / `--accent` 一致（`crates/my-gpui-kit/src/theme/gpui_theme.rs`） |
| 设置页内容列不限宽时字段控件被拉满、页头操作项被挤出视口 | 内容列按真实产品的 940px 限宽；滑杆 260px、下拉 200px（对齐 `settings-layout.scss`） |
