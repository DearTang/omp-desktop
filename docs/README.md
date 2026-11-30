# MyUI 前端框架与规范

> 基于 Vue 3 + TypeScript + Element Plus + ECharts + Pinia 的统一前端框架。
> 目标：**多个项目一套架构、一套视觉、一套写法**。

本目录是框架的规范文档。框架本体是 MyUI 项目 `src/` 中的框架层（带 ★ 的目录，见项目 README），
新项目按下方接入清单复制起步，规范保证写法一致。

## 在线演示页

运行 `pnpm dev` 后默认进入 **`#/demo`**（组件演示页）：设计令牌色板、
基础组件、表单、反馈弹层、标准表格分页骨架、图表，暗/亮主题实时切换对照。
侧边栏"开发规范"菜单下有目录结构/通用约定速览页。

## 文档索引

| 文档 | 内容 |
|------|------|
| [01-structure.md](./01-structure.md) | 目录结构规范：模块划分、文件放哪 |
| [02-design-tokens.md](./02-design-tokens.md) | 设计令牌与主题：颜色/字号/间距/暗色模式怎么用 |
| [03-api-layer.md](./03-api-layer.md) | API 层规范：axios 封装、一域一文件、命名与类型 |
| [04-page-patterns.md](./04-page-patterns.md) | 页面骨架规范：筛选+表格+分页+弹窗标准模板 |
| [05-components.md](./05-components.md) | 组件与 composables 规范：复用什么、怎么写新组件 |
| [06-conventions.md](./06-conventions.md) | 命名/TS 纪律/权限/keepAlive/菜单与后端适配约定 |
| [12-design-review.md](./12-design-review.md) | 开发前设计质疑闸门：设计红线单一权威清单 + 触发条件（ompDesktop） |
| [13-ui-iteration-workflow.md](./13-ui-iteration-workflow.md) | 界面改动验收：三档看效果（浏览器预览 / tauri dev / 测试包）与选档规则（ompDesktop） |
| [dynamic-workflows.md](./dynamic-workflows.md) | 动态工作流：DAG 编译成脚本、运行记录与产物、内置技能与排障（ompDesktop） |
| [flow-library.md](./flow-library.md) | 流程库：可复用任务的编目、运行链路、沉淀与回滚（ompDesktop） |
| [quota-extractor.md](./quota-extractor.md) | 配额提取脚本：安全模型（boa 沙箱边界与知情同意）、脚本 API、四家默认脚本与存量迁移（ompDesktop） |
| [remote-access.md](./remote-access.md) | 远程访问（手机/浏览器 → 桌面端）：拓扑、命令代理、三档白名单、构建部署 |
| [packing.md](./packing.md) | 打包发布流水线：触发词、确认门、令牌位置、步骤 |

## 框架分层总览

```
┌────────────────────────────────────────────────────────┐
│ views/        业务页面（每个项目自己写，按 04 骨架）      │
├────────────────────────────────────────────────────────┤
│ api/          业务接口模块（每项目自己写，按 03 规范）    │
│                └ index.ts = axios 封装（框架，直接复制） │
├────────────────────────────────────────────────────────┤
│ layouts/      AppShell 布局（框架）                     │
│ components/   通用组件 ECharts 封装/错误页（框架）        │
│ composables/  usePagination 等（框架）                  │
│ directives/   v-auth 权限指令（框架）                    │
│ stores/       auth/global/tabs/keepAlive（框架）         │
│ routers/      路由骨架+权限守卫+动态注册（框架）          │
│ utils/        format/version 等纯函数（框架）            │
│ config/ languages/  全局配置与 i18n（框架）              │
├────────────────────────────────────────────────────────┤
│ styles/       设计令牌体系（框架核心，见 02）            │
│   reset.scss → tokens.scss → element-theme.scss → utilities.scss │
└────────────────────────────────────────────────────────┘
```

**样式加载链固定为**（`main.ts`，顺序不可换）：

```ts
import '@/styles/reset.scss'        // 1. 浏览器样式重置
import '@/styles/tokens.scss'       // 2. 设计令牌（CSS 自定义属性，双主题）
import '@/styles/element-theme.scss' // 3. Element Plus 变量映射
import '@/styles/utilities.scss'    // 4. 通用工具类
```

## 新项目接入清单

### 第一步：从 MyUI 复制框架

| 复制项 | 说明 |
|--------|------|
| `package.json` 依赖清单 | 改 `name`；按需裁剪依赖 |
| `vite.config.ts` | 改 `base` 与 `/api` 代理，保留 alias/`additionalData`/versionPlugin |
| `tsconfig.json` + `tsconfig.app.json` + `tsconfig.node.json` | 原样复制 |
| `index.html` | 改标题；接 GeeTest 时再加 gt4.js 脚本 |
| `src/main.ts`、`src/App.vue`、`src/env.d.ts` | 原样复制 |
| `src/styles/` 全部 5 个文件 | 框架核心，见 02 |
| `src/composables/` | usePagination / useDateShortcuts / useTableDrag |
| `src/utils/` | format / version / index（菜单工具）/ echarts |
| `src/directives/` | v-auth 权限指令 |
| `src/layouts/` 整目录 | AppShell：侧边栏/顶栏/标签页/移动端响应式 |
| `src/routers/` | 守卫 + 动态注册骨架（staticRouter 换成新项目菜单） |
| `src/stores/` 整目录 | auth（先 mock，接后端时改三处）/ global / tabs / keepAlive |
| `src/api/index.ts` | axios 封装 + `PagedResponse` 类型 |
| `src/config/`、`src/languages/` | nprogress 配置、i18n 骨架 |
| `src/components/ECharts/`、`components/ErrorMessage/` | 图表封装、错误页 |
| `src/views/login/` | 登录页（先 mock，接后端时换真登录） |
| 可选：`src/views/demo/` | 组件演示页 + `staticRouter` 的 /demo 路由项 |

### 第二步：项目化定制（只改这几处）

1. `vite.config.ts` 的 `base`（部署子路径）与 proxy 目标端口。
2. `layouts/components/Sidebar/` 的 Logo 与产品名。
3. `package.json` 的 `name`/`version`（Sidebar 底部与版本检测都读它）。
4. `routers/modules/staticRouter.ts`：替换为新项目的菜单+路由（nameMap 登记新页面）。
5. 接后端：`stores/modules/auth.ts` 的 login / fetchMe / checkActivity 三处（见 06）。

### 第三步：起步验证

```bash
pnpm install
pnpm dev
pnpm typecheck    # 必须零错误
pnpm build
```

## 一致性红线（Review 必查）

1. **禁止页面直连 `http`**：所有请求必须走 `api/` 模块（见 03）。
2. **禁止硬编码色值/字号/间距**：一律用 `var(--xxx)` / `$xxx` 令牌（见 02）。
3. **分页一律 `usePagination`**：禁止页面自建 page/pageSize/total（见 04）。
4. **格式化一律 `utils/format`**：禁止组件内自写 formatDate（UTC 坑，见 04）。
5. **`defineOptions({ name })` 必须与路由 name 一致**：keepAlive 依赖它（见 06）。
6. **新增代码禁止 `as any` / `: any`**（存量逐步清，见 06）。
