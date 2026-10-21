/**
 * 动态路由注册表。
 *
 * 独立于 store（避免与 auth store 循环依赖），由 routers/index.ts 注入 router 实例。
 * 登出/切换用户时调用 resetDynamicRoutes() 清理已注册路由，防止上一用户的菜单残留。
 */
import type { Router } from 'vue-router'
import { buildRouteChildren } from './modules/staticRouter'

let routerInstance: Router | null = null
const dynamicRouteNames: string[] = []

export function setRouter(router: Router) {
  routerInstance = router
}

/** 是否已注册动态路由 */
export function isDynamicRegistered(): boolean {
  return dynamicRouteNames.length > 0
}

/** 把菜单列表注册为 layout 下的子路由（先清空旧的） */
export function registerDynamicRoutes(menus: Menu.MenuOptions[]) {
  if (!routerInstance) return
  resetDynamicRoutes()
  const children = buildRouteChildren(menus)
  children.forEach((route) => {
    if (route.name) {
      routerInstance!.addRoute('layout', route)
      dynamicRouteNames.push(route.name as string)
    }
  })
}

/** 移除全部动态路由并重置注册状态（登出时调用） */
export function resetDynamicRoutes() {
  if (!routerInstance) return
  for (const name of dynamicRouteNames) {
    routerInstance.removeRoute(name)
  }
  dynamicRouteNames.length = 0
}
