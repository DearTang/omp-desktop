import type { RouteRecordRaw } from 'vue-router'
import { HOME_URL, LOGIN_URL } from '@/config'
import { showcaseManifest } from '@/showcase/manifest'

const views = import.meta.glob('@/views/**/*.vue')
const hasDocsViews = !!views['/src/views/docs/structure.vue'] && !!views['/src/views/docs/conventions.vue']

/**
 * 静态路由与菜单定义。
 *
 * MyUI 独立运行时菜单来自本文件（staticMenuRoutes）；接入真实后端时，
 * 按 docs/06-conventions.md 的"后端菜单适配点"把菜单源换成后端接口，
 * 守卫与注册逻辑（routers/index.ts 的 registerDynamicRoutes）无需改动。
 *
 * meta 字段说明:
 *   icon      - 菜单图标 (Element Plus Icons 组件名)
 *   title     - 菜单标题
 *   isHide    - 是否在菜单中隐藏 (详情页等)
 *   isKeepAlive - 是否缓存
 *   isAffix   - 是否固定在标签页
 *   isFull    - 是否全屏
 *   permission - 权限标识
 */
/** Showcase 文档站菜单（由 manifest 生成：分类目录 → 页面） */
const showcaseMenu: Menu.MenuOptions = {
  path: '/showcase',
  name: 'ShowcaseRoot',
  meta: { icon: 'Grid', title: '组件文档' },
  children: showcaseManifest.map((cat) => ({
    path: `/showcase/cat-${cat.slug}`,
    name: `ScCat-${cat.id}`,
    meta: { icon: cat.icon, title: cat.label },
    children: cat.pages.map((p) => ({
      path: p.path,
      name: p.name,
      meta: { icon: p.icon, title: p.title, isKeepAlive: true },
    })),
  })),
}

/**
 * 路由注册源：新侧栏为 ZCode 式自定义任务列表，不再渲染 el-menu；
 * 此清单仅负责动态路由注册（fetchMe → registerDynamicRoutes）。
 */
export const staticMenuRoutes: Menu.MenuOptions[] = [
  {
    path: '/workbench',
    name: 'WorkbenchHome',
    meta: { icon: 'ChatDotRound', title: '工作台', isAffix: true, isKeepAlive: true },
  } satisfies Menu.MenuOptions,
  {
    path: '/settings',
    name: 'OmpSettings',
    meta: { icon: 'Setting', title: '设置', isKeepAlive: true },
  } satisfies Menu.MenuOptions,
  showcaseMenu,
  ...(hasDocsViews
    ? [{
        path: '/docs',
        name: 'FrameDocs',
        meta: { icon: 'Collection', title: '开发规范' },
        children: [
          {
            path: '/docs/structure',
            name: 'DocStructure',
            meta: { icon: 'FolderOpened', title: '目录结构' },
          },
          {
            path: '/docs/conventions',
            name: 'DocConventions',
            meta: { icon: 'List', title: '通用约定' },
          },
        ],
      } satisfies Menu.MenuOptions]
    : []),
]

/**
 * Vue Router 路由记录
 */
export const staticRouter: RouteRecordRaw[] = [
  // 兼容旧演示链接；不再注册独立 demo 视图或菜单。
  { path: '/demo', redirect: '/showcase/foundations' },
  ...showcaseManifest.map((category): RouteRecordRaw => ({
    path: `/showcase/cat-${category.legacySlug}`,
    redirect: `/showcase/cat-${category.slug}`,
  })),
  {
    path: '/',
    redirect: HOME_URL,
  },
  {
    path: LOGIN_URL,
    name: 'login',
    component: () => import('@/views/login/index.vue'),
    meta: { title: '登录' },
  },
  {
    path: '/float-ball',
    name: 'FloatBall',
    component: () => import('@/views/float-ball/index.vue'),
    meta: { title: '悬浮球' },
  },
  {
    path: '/float-panel',
    name: 'FloatPanel',
    component: () => import('@/views/float-panel/index.vue'),
    meta: { title: '悬浮球面板' },
  },
  {
    path: '/desktop-pet',
    name: 'DesktopPet',
    component: () => import('@/views/desktop-pet/index.vue'),
    meta: { title: '桌宠' },
  },
  {
    path: '/desktop-activity',
    name: 'DesktopActivity',
    component: () => import('@/views/desktop-activity/index.vue'),
    meta: { title: '桌面操作提示' },
  },
  {
    path: '/desktop-notice',
    name: 'DesktopNotice',
    component: () => import('@/views/desktop-notice/index.vue'),
    meta: { title: '会话提醒' },
  },
  {
    path: '/layout',
    name: 'layout',
    component: () => import('@/layouts/index.vue'),
    redirect: HOME_URL,
    children: [],
  },
]

/**
 * 错误页面路由
 */
export const errorRouter: RouteRecordRaw[] = [
  {
    path: '/403',
    name: '403',
    component: () => import('@/components/ErrorMessage/403.vue'),
    meta: { title: '403页面' },
  },
  {
    path: '/404',
    name: '404',
    component: () => import('@/components/ErrorMessage/404.vue'),
    meta: { title: '404页面' },
  },
  {
    path: '/500',
    name: '500',
    component: () => import('@/components/ErrorMessage/500.vue'),
    meta: { title: '500页面' },
  },
  {
    path: '/:pathMatch(.*)*',
    component: () => import('@/components/ErrorMessage/404.vue'),
  },
]

/** 路由路径 → 组件路径映射（普通页面在此登记；showcase 页面由 manifest 生成） */
const nameMap: Record<string, string> = Object.fromEntries([
  ['/workbench', '/workbench/index'],
  ['/settings', '/settings/index'],
  ['/docs/structure', '/docs/structure'],
  ['/docs/conventions', '/docs/conventions'],
  ['/cases/unified-ui', '/cases/unified-ui/index'],
  ...showcaseManifest.flatMap((c) => c.pages.map((p) => [p.path, p.view] as const)),
])

const notFoundView = () => import('@/components/ErrorMessage/404.vue')

/**
 * 按路径或组件路径动态加载 view 组件；未登记的回退到 404（显式暴露配置错误）。
 *
 * 键名不能写死 `/src/views/...`：`import.meta.glob` 的键是**相对构建 root** 的
 * 路径（桌面 root 是仓库根 → `/src/views/x.vue`；远程端 root 是 `src/mobile`
 * → `../views/x.vue`）。统一截到 `views/` 之后比较，两种构建共用一张表——
 * 否则远程端整壳渲染成 404，而组件本身加载是好的（不报错，最难查）。
 */
const viewBySuffix = new Map<string, () => unknown>(
  Object.entries(views).map(([key, loader]) => [key.slice(key.lastIndexOf('/views/') + '/views/'.length), loader]),
)

export function loadView(pathOrComponent: string) {
  const mapped = nameMap[pathOrComponent]
  const rel = `${(mapped ?? pathOrComponent).replace(/^\//, '')}.vue`
  return viewBySuffix.get(rel) ?? notFoundView
}

/** 从菜单列表构建 router children（展平所有叶子路由，挂到 layout 下） */
export function buildRouteChildren(menus: Menu.MenuOptions[]): RouteRecordRaw[] {
  const routes: RouteRecordRaw[] = []
  for (const menu of menus) {
    const isDirectory = menu.menu_type === 'directory' || (!menu.meta.component && menu.children?.length)
    if (isDirectory && menu.children?.length) {
      // 目录节点：提取叶子路由（Vue Router 嵌套路由不支持绝对路径）
      routes.push(...buildRouteChildren(menu.children))
    } else {
      routes.push({
        path: menu.path,
        name: menu.name,
        component: loadView(menu.meta.component || menu.path),
        redirect: menu.redirect || undefined,
        meta: {
          ...menu.meta,
          keepAlive: menu.meta.isKeepAlive,
        },
      } as unknown as RouteRecordRaw)
    }
  }
  return routes
}
