import { onBeforeUnmount, onMounted, shallowRef } from 'vue'
import { useGlobalStore } from '@/stores/modules/global'

/** 与栅格断点一致：移动端 < 768px，中等宽度 768px-1199.98px。 */
export const MOBILE_MEDIA_QUERY = '(max-width: 767.98px)'
export const COLLAPSED_SIDEBAR_MEDIA_QUERY = '(max-width: 1199.98px)'

/**
 * 响应式布局 hook。
 * 使用 matchMedia 作为唯一断点来源，保证 768//1200 边界与 CSS 完全一致。
 */
export function useResponsive() {
  const globalStore = useGlobalStore()
  const screenWidth = shallowRef(0)

  let mobileQuery: MediaQueryList | undefined
  let collapsedSidebarQuery: MediaQueryList | undefined

  function update() {
    if (!mobileQuery || !collapsedSidebarQuery) return

    screenWidth.value = window.innerWidth
    const isMobile = mobileQuery.matches
    globalStore.setGlobalState('isMobile', isMobile)
    globalStore.setGlobalState('isCollapse', collapsedSidebarQuery.matches)

    // 抽屉仅在移动端由用户主动打开；进入其他区间或区间切换时一律关闭。
    globalStore.setGlobalState('isDrawerOpen', false)
  }

  onMounted(() => {
    mobileQuery = window.matchMedia(MOBILE_MEDIA_QUERY)
    collapsedSidebarQuery = window.matchMedia(COLLAPSED_SIDEBAR_MEDIA_QUERY)
    mobileQuery.addEventListener('change', update)
    collapsedSidebarQuery.addEventListener('change', update)
    update()
  })

  onBeforeUnmount(() => {
    mobileQuery?.removeEventListener('change', update)
    collapsedSidebarQuery?.removeEventListener('change', update)
  })

  return { screenWidth }
}
