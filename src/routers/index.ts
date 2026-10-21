import { createRouter, createWebHashHistory } from 'vue-router'
import { useAuthStore } from '@/stores/modules/auth'
import { useKeepAliveStore } from '@/stores/modules/keepAlive'
import { HOME_URL, LOGIN_URL, ROUTER_WHITE_LIST } from '@/config'
import { staticRouter, errorRouter } from '@/routers/modules/staticRouter'
import { setRouter, registerDynamicRoutes, isDynamicRegistered } from '@/routers/dynamic'
import NProgress from '@/config/nprogress'
import { buildReloadUrl, claimChunkReload, isChunkLoadError } from '@/utils/version-core'

const router = createRouter({
  history: createWebHashHistory(import.meta.env.BASE_URL),
  routes: [...staticRouter, ...errorRouter],
  strict: false,
  scrollBehavior: () => ({ left: 0, top: 0 }),
})

setRouter(router)

router.beforeEach(async (to) => {
  const authStore = useAuthStore()

  NProgress.start()

  // 设置标题
  const title = 'OMP Desktop'
  document.title = to.meta.title ? `${to.meta.title} - ${title}` : title

  // 访问登录页：有 token 则跳转首页，无 token 则放行
  if (to.path.toLocaleLowerCase() === LOGIN_URL) {
    if (authStore.token) return { path: HOME_URL, replace: true }
    return true
  }

  // 白名单直接放行
  if (ROUTER_WHITE_LIST.includes(to.path)) return true

  // 无 token 时保留原访问地址，登录成功后恢复深链。
  if (!authStore.token) {
    return {
      path: LOGIN_URL,
      query: { redirect: to.fullPath },
      replace: true,
    }
  }

  // 记录用户原始请求路径（动态路由注册前捕获，避免被 catch-all 覆盖）
  const originalPath = to.path

  // 加载用户信息与菜单（独立运行：本地菜单；接入后端：换 authStore 数据源即可）
  if (!authStore.menusLoaded) {
    await authStore.fetchMe()
  }

  if (!isDynamicRegistered()) {
    registerDynamicRoutes(authStore.authMenuList)
    // 跳转到原始请求路径，让新注册的动态路由正确匹配；
    // { path } 形式会丢弃 query/hash——带参深链（如 #/settings?section=basic）刷新后必须原样带回
    return { path: originalPath, query: to.query, hash: to.hash, replace: true }
  }

  // 权限检查
  const required = to.meta.permission as string | undefined
  if (required && !authStore.permissions.includes(required) && !authStore.is_admin) {
    return { path: HOME_URL, replace: true }
  }

  // 存储 routeName 做按钮权限筛选
  authStore.setRouteName(to.name as string)

  return true
})

/**
 * ★ Keep-Alive 三件套之一：afterEach 写入缓存名
 *
 * 导航成功后，若目标路由标记了 isKeepAlive 且有组件名，就把组件名写入 keepAlive store。
 * <keep-alive :include="keepAliveName"> 据此真正缓存组件实例，切回来时不会重新挂载/重跑 onMounted。
 */
router.afterEach((to) => {
  NProgress.done()
  const routeName = to.name as string | undefined
  const isKeepAlive = (to.meta.isKeepAlive ?? to.meta.keepAlive) as boolean | undefined
  if (routeName && isKeepAlive) {
    const keepAliveStore = useKeepAliveStore()
    keepAliveStore.addKeepAliveName(routeName)
  }
})

router.onError((error) => {
  NProgress.done()

  if (isChunkLoadError(error)) {
    const shouldReload = claimChunkReload(sessionStorage, import.meta.env.BASE_URL, __APP_BUILD_ID__)
    if (shouldReload) {
      window.location.replace(buildReloadUrl(window.location.href, __APP_BUILD_ID__))
      return
    }
  }

  console.warn('路由错误', error.message)
})

export default router
