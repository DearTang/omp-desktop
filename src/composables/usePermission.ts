/**
 * 权限判断组合式函数（页面/组件与 v-auth 指令共用一套逻辑）。
 */
import { computed } from 'vue'
import { useAuthStore } from '@/stores/modules/auth'

export function usePermission() {
  const authStore = useAuthStore()

  /** 是否拥有指定权限码（管理员直通） */
  const hasPermission = (code: string | string[]) => {
    if (authStore.is_admin) return true
    const required = Array.isArray(code) ? code : [code]
    return required.some((p) => authStore.permissions.includes(p))
  }

  const isAdmin = computed(() => authStore.is_admin)

  return { hasPermission, isAdmin }
}
