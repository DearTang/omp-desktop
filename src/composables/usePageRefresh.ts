import { inject, type InjectionKey } from 'vue'

/** 强制销毁并重新挂载当前路由页面，而不是只触发 keep-alive activated。 */
export type RefreshCurrentPage = () => Promise<void>

export const PAGE_REFRESH_KEY: InjectionKey<RefreshCurrentPage> = Symbol('myui-page-refresh')

export function usePageRefresh() {
  const refreshCurrentPage = inject(PAGE_REFRESH_KEY, null)

  return {
    refresh: () => refreshCurrentPage?.() ?? Promise.resolve(),
    available: !!refreshCurrentPage,
  }
}
