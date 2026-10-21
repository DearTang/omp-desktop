import type { Directive, DirectiveBinding } from 'vue'
import { useAuthStore } from '@/stores/modules/auth'

/**
 * v-auth 按钮权限指令
 * 用法: v-auth="'admin:users'" 或 v-auth="['admin:users', 'admin:roles']"
 */
const auth: Directive = {
  mounted(el: HTMLElement, binding: DirectiveBinding<string | string[]>) {
    const authStore = useAuthStore()
    if (authStore.is_admin) return

    const required = Array.isArray(binding.value) ? binding.value : [binding.value]
    const hasPermission = required.some(p => authStore.permissions.includes(p))

    if (!hasPermission) {
      el.parentNode?.removeChild(el)
    }
  },
}

export default auth
