# MyUI 前端框架与规范

> 基于 Vue 3 + TypeScript + reka-ui + Element Plus + Pinia 的统一前端框架。
> 目标：**多个项目一套架构、一套视觉、一套写法**。

本目录是框架的规范文档。组件库从 MyUI 上游 Gitee 仓库的固定 tag 安装；
应用壳层（布局、路由、认证、store、指令与业务工具）由应用自行维护或从模板复制。
在线组件文档统一访问 **`/#/showcase`**；`/#/demo` 仅保留为兼容跳转。

## 在线演示页

运行 `pnpm dev` 后访问 **`/#/showcase`**：设计令牌色板、基础组件、表单、反馈弹层、
标准表格分页骨架、图表，暗/亮主题实时切换对照。侧边栏「开发规范」菜单下有目录结构 /
通用约定速览页。旧 `/#/demo` 链接自动跳到 `/#/showcase`，不再维护第二套演示内容。

## 文档索引

| 文档 | 内容 |
|------|------|
| [01-structure.md](./01-structure.md) | 目录结构规范：模块划分、文件放哪 |
| [02-design-tokens.md](./02-design-tokens.md) | 设计令牌与主题：颜色/字号/间距/暗色模式怎么用 |
| [03-api-layer.md](./03-api-layer.md) | API 层规范：axios 封装、一域一文件、命名与类型 |
| [04-page-patterns.md](./04-page-patterns.md) | 页面骨架规范：筛选+表格+分页+弹窗标准模板 |
| [05-components.md](./05-components.md) | 组件与 composables 规范：复用什么、怎么写新组件 |
| [06-conventions.md](./06-conventions.md) | 命名/TS 纪律/权限/keepAlive/菜单与后端适配约定；测试与诊断脚本路径纪律 |
| [09-distribution.md](./09-distribution.md) | MyUI 上游安装、peer 依赖、样式与子入口 |
| [12-design-review.md](./12-design-review.md) | 开发前设计质疑闸门：设计红线单一权威清单 + 触发条件（ompDesktop） |
| [13-ui-iteration-workflow.md](./13-ui-iteration-workflow.md) | 界面改动验收：三档看效果（浏览器预览 / tauri dev / 测试包）与选档规则（ompDesktop） |
| [14-myui-next-actions.md](./14-myui-next-actions.md) | MyUI 独立审计结论与下一步操作：问题分级、升级策略、浏览器验收与回滚清单 |
| [15-manual-qa.md](./15-manual-qa.md) | 真机测试清单：登记、版本门禁、证据、归档与核心回归复测（ompDesktop） |
| [16-settings-redesign.md](./16-settings-redesign.md) | 设置中心重设计规范：6 域 / 35 子页、字段级搜索、浮层三类规范、双源收敛（ompDesktop） |
| [18-home-behavior-baseline.md](./18-home-behavior-baseline.md) | 主页行为基线清单：GPUI 迁移时「功能与结构位置一致」的逐条验收依据（ompDesktop） |
| [dynamic-workflows.md](./dynamic-workflows.md) | 动态工作流：DAG 编译成脚本、运行记录与产物、内置技能与排障（ompDesktop） |
| [flow-library.md](./flow-library.md) | 流程库：可复用任务的编目、运行链路、沉淀与回滚（ompDesktop） |
| [market.md](./market.md) | 技能与 MCP 市场：数据源评估与合规边界、安装审计链路、来源管理（ompDesktop） |
| [quota-extractor.md](./quota-extractor.md) | 配额提取脚本：安全模型（boa 沙箱边界与知情同意）、脚本 API、四家默认脚本与存量迁移（ompDesktop） |
| [remote-access.md](./remote-access.md) | 远程访问（手机/浏览器 → 桌面端）：拓扑、命令代理、三档白名单、构建部署 |
| [packing.md](./packing.md) | 打包发布流水线：触发词、确认门、令牌位置、步骤 |

## 应用分层

```
views/        业务页面（每项目自己写，按 04 骨架）
api/          业务接口模块（每项目按需建立，按 03 规范）
layouts/      应用壳层布局（应用自己维护）
components/   应用业务组件与图表/错误页封装
composables/  usePagination 等（按项目需要复用）
directives/   v-auth 权限指令（按项目需要接线）
stores/       auth/global/tabs/keepAlive（按项目需要接线）
routers/      路由与权限守卫（按项目菜单配置）
utils/        format/version 等纯函数
config/ languages/  应用配置与 i18n
styles/       应用令牌与 Element Plus 微调
myui/         上游组件库（node_modules/myui，不复制源码）
```

## 新项目接入清单

### 第一步：安装固定 tag 的 MyUI

```bash
pnpm add myui@git+https://gitee.com/argustang/my-ui.git#v1.56.0
pnpm add vue reka-ui vue-i18n
# 使用 Element Plus 兼容组件或 myui/element-theme 时再安装
pnpm add -D element-plus
```

peerDependencies 以 `node_modules/myui/package.json` 为准，详见
[09-distribution.md](./09-distribution.md)。不要复制 MyUI 的 `src/`，也不要假设仓内存在
`src/components/MyUI/*.vue`。

### 第二步：建立应用壳层

按项目需要建立并接线以下文件（它们是应用代码，不属于 MyUI 根包）：

| 应用文件 | 职责 |
|----------|------|
| `src/main.ts` | 样式链、插件、路由、store、i18n 挂载 |
| `src/App.vue` | 根组件与 Provider |
| `src/layouts/` | 侧栏、顶栏、标签页与移动端响应式 |
| `src/routers/` | 静态菜单、权限守卫、动态注册 |
| `src/stores/`、`src/directives/`、`src/config/`、`src/languages/` | 按业务配置接线 |
| `src/styles/` | 应用令牌、Element Plus 微调与窗口专用样式 |
| `src/api/` | 按业务一域一文件；不是安装 MyUI 的前置步骤 |
| `vite.config.ts`、`index.html`、`tsconfig*.json` | Vite、别名、组件自动导入与页面入口 |

### 第三步：按真实顺序加载样式

桌面与移动端共用以下基础链（参照 `src/main.ts` 与 `src/mobile/main.ts`，顺序不可换）：

```ts
import '@/styles/reset.scss'
import '@/styles/prose-baseline.scss'
import 'element-plus/theme-chalk/dark/css-vars.css' // 使用 EP 暗色主题时
import 'myui/styles'
import 'myui/element-theme' // 使用 EP 兼容层时
import '@/styles/myui-compat.scss'
import '@/styles/tokens.scss'
import '@/styles/element-theme.scss'
import '@/styles/utilities.scss'
import '@/styles/settings-layout.scss'
// 移动端继续加载应用布局样式；桌宠/悬浮球样式只在桌面窗口按需加载
```

媒体展示样式在媒体页面局部引入 `myui/media/styles`，不要加入主入口预算。
模板中的 `el-*` 由 Vite resolver 按需注入；脚本层直接使用的 EP 组件在其文件中显式引样式。

### 第四步：起步验证

```bash
pnpm install
pnpm dev          # 访问 /#/showcase
pnpm check        # 门禁以应用 package.json 的 scripts.check 为准
```

## 一致性红线（Review 必查）

1. **禁止页面直连 `http`**：请求走应用 `api/` 模块（见 03）。
2. **禁止硬编码色值/字号/间距**：一律用 `var(--xxx)` / `$xxx` 令牌（见 02）。
3. **分页优先统一封装**：列表查询、竞态与分页语义保持一致（见 04）。
4. **格式化优先复用工具**：避免组件内重复实现日期格式（UTC 坑，见 04）。
5. **`defineOptions({ name })` 与路由 name 一致**：keepAlive 依赖它（见 06）。
6. **新增代码禁止 `as any` / `: any`**（存量逐步清，见 06）。
7. **反馈只用 MyUI**：`toast` / `notify` / `confirmDialog` / `MyDialog` / `MyDrawer`；
   不在新代码中调用 `ElMessage` / `ElMessageBox` / `ElNotification` 或直接使用 `el-dialog`。
