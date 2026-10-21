/**
 * keep-alive 视图的激活态：被 AppMain 缓存但已切走的视图里，定时器与
 * 全量重算仍在跑却没人看得见。用它把这类后台开销按视图可见性关掉。
 * 未包裹 keep-alive 时不会触发这两个钩子，恒为 true。
 */
import { onActivated, onDeactivated, ref, type Ref } from 'vue'

export function useViewActive(): Ref<boolean> {
  const active = ref(true)
  onActivated(() => {
    active.value = true
  })
  onDeactivated(() => {
    active.value = false
  })
  return active
}
