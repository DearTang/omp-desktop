# 01 · 目录结构规范

## 总原则

- **按职责分层**：框架层（styles/layouts/composables/…）与业务层（views/api 业务模块）边界清晰，框架层可整体复制到新项目。
- **按业务域聚合**：api 一个域一个文件；views 一个特性一个目录。
- **只允许两种组件组织方式**：通用组件按"文件夹 + index.vue"，强业务组件放 `views/` 自己的目录里。

## 目录约定

```
src/
├── main.ts                 # 入口：样式链、EP 注册、router/pinia/i18n
├── App.vue                 # 根组件：主题 class 应用（html.dark/light）
├── api/                    # API 层（见 03）
│   ├── index.ts            #   axios 封装 + PagedResponse【框架】
│   └── <domain>.ts         #   一域一文件：users.ts / logs.ts / stocks.ts ...
├── components/             # 通用组件【框架 + 跨业务复用】
│   ├── ECharts/            #   index.vue + config/（暗色主题配色）
│   ├── ErrorMessage/       #   403.vue / 404.vue / 500.vue
│   └── CronHelper.vue      #   （示例）独立小组件直接平铺一个文件
├── composables/            # 组合式函数【框架】
│   ├── usePagination.ts    #   分页状态标准解
│   ├── useDateShortcuts.ts #   日期快捷选项
│   └── useTableDrag.ts     #   表格列拖拽
├── config/                 # nprogress 等全局配置
├── directives/             # v-auth 权限指令
├── languages/              # vue-i18n（当前仅 zh）
├── layouts/                # AppShell 唯一布局【框架】
│   ├── index.vue           #   布局出口（路由挂载点）
│   ├── AppShell.vue        #   唯一真实布局：终端暗色毛玻璃
│   ├── hooks/              #   useResponsive（<768 抽屉 / <1200 折叠）
│   └── components/         #   Sidebar / TopBar / TabsBar / AppMain / Footer
├── routers/
│   ├── index.ts            # 守卫 + 动态注册 + NProgress【框架】
│   └── modules/
│       └── staticRouter.ts # 登录/错误页等静态路由 + 兜底
├── stores/                 # Pinia【框架】
│   ├── modules/            #   auth / global / tabs / keepAlive
│   └── helper/persist.ts   #   持久化统一 key/storage
├── styles/                 # 设计令牌体系（见 02）【框架核心】
├── utils/                  # 纯函数【框架】
│   ├── format.ts           #   formatDate / formatCost / lastNDaysRange ...
│   └── version.ts          #   版本检测（version.json 轮询）
└── views/                  # 业务页面（见 04 页面骨架）
    ├── login/index.vue
    ├── home/index.vue
    ├── stocks/index.vue
    ├── stock/detail.vue    #   列表页与详情页分目录：stocks/ vs stock/
    ├── <feature>/index.vue #   业务页统一 index.vue
    └── admin/              #   管理页 PascalCase.vue（与菜单组件名对齐）
```

## views 命名规则

| 类型 | 形式 | 示例 |
|------|------|------|
| 业务列表页 | `<feature>/index.vue` | `recommendations/index.vue` |
| 业务详情页 | `<feature>/detail.vue` 或 `<singular>/detail.vue` | `stock/detail.vue` |
| 管理后台页 | `admin/<Feature>Manage.vue` / `admin/<Feature>Logs.vue` | `admin/UserManage.vue` |
| 页面子组件 | 放在**同特性目录**下，不放 `src/components/` | `alpha-factor/ICRanking.vue` |

**判断标准**：组件只有一个页面用 → 放页面目录；跨页面/跨项目复用 → `src/components/`。

## 巨型页面拆分约定

单文件超过 **500 行**（或 15KB）必须拆，拆法：

```
views/trade-book/
├── index.vue              # 只保留：状态编排 + 骨架布局（<300 行）
├── components/
│   ├── TradeFilter.vue    # 筛选区（toolbar）
│   ├── TradeTable.vue     # 表格区
│   └── TradeFormDialog.vue # 新增/编辑弹窗
└── types.ts               # 本页面共享类型（也可放 api 模块）
```

- 父子通信：`defineProps` + `defineEmits`，数据获取留在 index.vue。
- 现存超限页面（trade-book、stock/detail、strategy-backtest 等）在功能迭代时顺手拆，新页面严格执行。
