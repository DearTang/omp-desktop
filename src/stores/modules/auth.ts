/**
 * 认证 store（独立运行版）。
 *
 * MyUI 框架独立运行时使用本地 mock 登录（任意非空账号密码），
 * 菜单来自 staticRouter 的 staticMenuRoutes。
 *
 * ★ 接入真实后端的适配点（三处，其余消费方零改动）：
 *   1. login()     → 换成 POST /auth/login（JWT），参考 Sequoia-X 仓库 web/src/api/auth.ts
 *   2. fetchMe()   → 换成 GET /auth/me + 菜单接口，参考 api/menus.ts 的 getUserMenus
 *   3. checkActivity() → 需要无操作过期时实现（参考 sanqikai 实现）
 * 消费方（Sidebar/Breadcrumb/SearchMenu/UserMenu/v-auth/api 层）只依赖本 store 的
 * state/getters/actions 命名，替换数据源后无需改动。
 */
import { defineStore } from 'pinia'
import { getFlatMenuList, getShowMenuList, getAllBreadcrumbList } from '@/utils'
import { staticMenuRoutes } from '@/routers/modules/staticRouter'
import { resetDynamicRoutes } from '@/routers/dynamic'
import piniaPersistConfig from '@/stores/helper/persist'
import { useTabsStore } from '@/stores/modules/tabs'
import { useKeepAliveStore } from '@/stores/modules/keepAlive'

const ACTIVITY_KEY = 'myui-token-activity'
const REMEMBER_ME_KEY = 'myui-rememberMe'

/** 桌面单机应用：无远程认证，启动即持本地身份（保留框架 token 契约） */
const LOCAL_TOKEN = 'ompdesktop-local'

export const useAuthStore = defineStore('myui-auth', {
  state: () => ({
    // 登录态的真源是 pinia persist（myui-auth JSON），不在这里另读裸 key
    token: LOCAL_TOKEN,
    username: '',
    userId: 0,
    email: '',
    avatarUrl: '',
    is_admin: true,
    permissions: [] as string[],
    expiresAt: null as string | null,
    authMenuList: [] as Menu.MenuOptions[],
    menusLoaded: false,
    routeName: '',
  }),
  getters: {
    isLoggedIn: (state): boolean => !!state.token,
    authMenuListGet: (state): Menu.MenuOptions[] => state.authMenuList,
    showMenuListGet: (state): Menu.MenuOptions[] => getShowMenuList(state.authMenuList),
    flatMenuListGet: (state): Menu.MenuOptions[] => getFlatMenuList(state.authMenuList),
    breadcrumbListGet: (state): Map<string, Menu.MenuOptions[]> => getAllBreadcrumbList(state.authMenuList),
  },
  actions: {
    touchActivity() {
      localStorage.setItem(ACTIVITY_KEY, String(Date.now()))
    },

    /** mock 登录：任意非空用户名 + 任意非空密码即可成功 */
    async login(username: string, password: string, rememberMe = false): Promise<{ ok: boolean; error?: string }> {
      if (!username.trim()) return { ok: false, error: '请输入用户名' }
      if (!password) return { ok: false, error: '请输入密码' }

      this.token = `myui-demo-${Date.now()}`
      this.username = username.trim()
      this.userId = 1
      this.email = ''
      this.avatarUrl = ''
      this.is_admin = true
      this.permissions = []
      this.expiresAt = null
      this.menusLoaded = false
      this.authMenuList = []
      // token 只由 pinia persist（myui-auth）落盘，这里不再另写一份 myui-token：
      // 那样会多出第二个真源，两边不同步时登录态会飘。全仓没有其它地方读它。
      localStorage.setItem(REMEMBER_ME_KEY, String(rememberMe))
      this.touchActivity()
      return { ok: true }
    },

    async fetchMe() {
      if (!this.token) return
      // 独立运行：菜单来自本地静态定义（接入后端时换成接口返回）
      this.authMenuList = staticMenuRoutes
      this.menusLoaded = true
      if (!this.username) this.username = 'local'
      this.touchActivity()
    },

    logout() {
      this.token = ''
      this.username = ''
      this.userId = 0
      this.email = ''
      this.avatarUrl = ''
      this.is_admin = false
      this.permissions = []
      this.expiresAt = null
      this.menusLoaded = false
      this.authMenuList = []
      // 顺带清掉历史版本可能留下的裸 key（现在已经不再写入）
      localStorage.removeItem('myui-token')
      localStorage.removeItem(ACTIVITY_KEY)
      localStorage.removeItem(REMEMBER_ME_KEY)
      // 清理动态路由，防止切换用户后残留上一用户的菜单路由
      resetDynamicRoutes()
      // 清除标签页和缓存状态
      const tabsStore = useTabsStore()
      tabsStore.$reset()
      const keepAliveStore = useKeepAliveStore()
      keepAliveStore.$reset()
      localStorage.removeItem('myui-tabs')
      localStorage.removeItem('myui-keepAlive')
    },

    /** 独立运行恒为 true；接入后端需要无操作过期时替换实现 */
    checkActivity(): boolean {
      this.touchActivity()
      return true
    },

    setRouteName(name: string) {
      this.routeName = name
    },
  },
  persist: {
    ...piniaPersistConfig('myui-auth'),
    // pinia-plugin-persistedstate v4 使用 pick；菜单、权限和运行态由 fetchMe 重新获取。
    pick: ['token', 'username', 'userId', 'email', 'avatarUrl'],
  },
})
