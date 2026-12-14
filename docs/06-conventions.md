# 06 · 通用约定

## 命名总表

| 对象 | 风格 | 示例 |
|------|------|------|
| 目录/文件（ts、非组件） | kebab-case | `exit-analysis.ts`、`use-date-shortcuts`（如拆文件） |
| Vue 组件文件 | PascalCase（平铺）/ index.vue（目录式） | `CronHelper.vue`、`ECharts/index.vue` |
| 组件 name / defineOptions | PascalCase 双词+ | `UserManage`、`PushLog` |
| 路由 name | 与组件 name **完全一致** | `UserManage` |
| api 文件 | kebab-case 一域一文件 | `push-log.ts` |
| api 函数 | `get/create/update/delete` + 资源 | `getPushLogs` |
| TS interface | 名词无 I 前缀 | `PushLog`、`TaskQuery` |
| ref/reactive 变量 | camelCase 名词 | `list`、`filter`、`dialogVisible` |
| 事件 handler | `handleXxx` / `onXxx` | `handleSearch`、`onPaginationChange` |
| 列表加载函数 | 统一 `fetchData`（复杂页面可 `fetchXxx`，但同一页面内统一） | `fetchData` |
| store id | `<app>-<name>` | `myui-auth` |
| 权限码 | `<domain>:<action>` | `admin:users`、`stock:view` |

历史包袱（strategyStats/stock_pool 等 camelCase/snake_case 文件名）已重命名为 kebab-case；新增一律按表执行。

## TypeScript 纪律

- **新增代码禁止 `as any` / 显式 `: any`**（存量 ~135 处在功能迭代时顺手清，不动纯类型清也没意义）。
- 列表行类型来自 api 模块 interface，禁止 `Record<string, any>[]`。
- api 函数显式返回类型；public util 显式入参出参。
- `pnpm typecheck`（vue-tsc --noEmit）零错误是合入门槛。

## 提交前检查清单

```bash
# 在应用仓库根目录执行
pnpm check       # 版本检查 + 前端构建 + 类型检查 + 前端/脚本测试 + Rust 测试 + bundle 预算
pnpm build       # 必须成功
pnpm dev         # 起本地 + 浏览器过一遍改动页面（暗/亮主题都看）
```

功能 checklist：

- [ ] 新页面/组件符合 04 骨架与 05 规范
- [ ] 无硬编码色值/字号/间距（02）
- [ ] 请求全部走 api 模块（03）
- [ ] `defineOptions name` = 路由 name（keepAlive）
- [ ] 无新增 `as any`
- [ ] 数字列 `.num`、涨跌列 `.up/.down`、空值 `-`

## 测试与诊断脚本的路径纪律

- 定位仓库内文件用 `process.cwd()` 或 `env!("CARGO_MANIFEST_DIR")` 推导；需要写盘时用
  `std::env::temp_dir()` / `os.tmpdir()` 加进程唯一目录，并在结束时清理。
- 禁止把开发机真实目录（当前用户名、个人项目目录、本机 Cargo 缓存等）写进源码、
  测试或诊断脚本；这类字面量由 `tests/path-portability.test.ts` 按当前机器环境检查。
- 绝对路径纯函数夹具改用中性样例（如 `F:/work/demo`）；允许系统路径样例与
  「文件不存在」的负向哨兵，但真实访问系统路径必须先验证存在，不能假装验证成功。
- 诊断脚本从用户配置目录读取数据时用 `os.homedir()` / `APPDATA` / `LOCALAPPDATA`，
  并允许命令行参数覆盖；缺少必要环境时明确报错退出，不靠换机器后崩栈提示。

## 权限三件套（新页面接权限要改的地方）

1. **后端**：`sys_permission` + `server/deps.py` 路由依赖 `require_permission('xxx:view')`。
2. **菜单**：`sys_menu`（或 seed）加菜单项，`meta.permission` 填权限码——前端动态路由从后端菜单生成。
3. **前端**：
   - 菜单未同步时页面会落 ComingSoon 占位（`routers/index.ts` 的 nameMap 按"路由路径→view 路径"解析，未迁移页面回退占位）；
   - 页面内按钮级控制用 `v-auth="'权限码'"`。

**菜单双源教训（来自 sanqikai 项目踩坑）**：后端存在双份菜单/字典 seed（seed 文件 + `init_db` 内硬编码），
漏改 `init_db` 那份会导致启动时不落库、前端下拉/菜单看不到——
在"前端菜单"上的映射是：改了菜单 seed 别忘了 `init_db` 里那份。

## 路由与布局约定

- Hash 路由（`createWebHashHistory`），`vite base` 按目标应用部署路径设置。
- 登录与辅助窗口页走 staticRouter；工作台和设置页动态注册到 `layouts/index.vue`（`WorkbenchShell`）。
- 独立运行：菜单来自 `staticRouter.ts` 的 staticMenuRoutes；接入后端：改 `stores/modules/auth.ts` 的 fetchMe 数据源，守卫与注册逻辑不动。
- 登录/登出流程只走 `authStore.login/logout`。
- 在线文档统一走 `/#/showcase`；`/#/demo` 只做兼容跳转，不再新增演示页。
- 工作台壳层状态（侧栏折叠、宽度、沉浸路由）由 `WorkbenchShell` 与 `ompSettings` store 负责；`layouts/AppShell.vue` 仅为遗留参考，不得新增接线。

## 版本与部署

- 构建注入 `__APP_VERSION__`（`v{pkg}@{时间戳}`），Sidebar 底部展示；`utils/version.ts` 轮询 `version.json` 检测发版并强制刷新（自动清 `_v` 参数）。
- `vite base` 按目标应用的部署路径设置；需要开发代理时由应用在 `vite.config.ts` 中自行配置，MyUI 安装本身不要求 `/api`。
- dev 环境验证：`pnpm dev`（:5173）+ 浏览器过一遍改动页面（暗/亮主题都看）。

## 包管理与工具链

- 包管理器 **pnpm**（禁 npm/yarn lock 混入）；Python 侧 uv。
- 依赖升级原则：跟随主版本锁文件统一升，不单独页面级 hack。
- **`vue-tsc` 钉死 3.3.11**（不是 `^` 范围）：3.3.12/3.3.13 的模板代码生成会把
  组件 prop 值里的 `//`（任何 URL）改写成块注释，生成的虚拟文件解析中断 ——
  整个文件的模板作用域随之塌缩，`v-for` 变量报「Cannot find name」，而报错位置
  与那处 URL 毫无关系（本仓 `LoginCaptureDialog.vue` 的 URL placeholder、
  `settings/index.vue` 的 URL prop 都会触发）。已知上游缺陷
  vuejs/language-tools#6264，暂无修复版；上游发新版后再放开。
- SCSS 全局注入：`@use "@/styles/_variables.scss" as *;`（vite additionalData）——组件里直接用 `$space-2` 等，无需 import；**也意味着 `_variables.scss` 里不能写 CSS 规则**。
