/**
 * 粘性布尔：source 为真时立刻为真；source 转假后仍保持为真，直到 holdMs 耗尽。
 *
 * 用途是给「不可靠的否定信号」加宽限。典型场景是一轮之内的进行中判定：
 * 相邻两次工具调用之间、模型思考还没吐出首个 token 时，
 * `streaming` 与「有工具 running」会同时为假好几秒。直接采信这个假值，
 * 耗时展示就会先停表、下一帧到达时再把停顿一次性折进去（数字跳秒）。
 *
 * 与 useNow 的宽限期配套：那边保证定时器不停，这边保证 `live` 标记不掉，
 * 两者必须同时生效，只改其一会留下「表在走但不累计」或「累计了但不刷新」。
 *
 * source 重新变真会取消待执行的关闭；组件卸载自动清理定时器。
 */
import { getCurrentInstance, onBeforeUnmount, ref, watch, type Ref } from 'vue'

export function useSticky(source: () => boolean, holdMs: number): Ref<boolean> {
  const sticky = ref(false)
  let timer: ReturnType<typeof setTimeout> | null = null

  function cancel(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  watch(
    source,
    (on) => {
      cancel()
      if (on) {
        sticky.value = true
        return
      }
      if (holdMs <= 0) {
        sticky.value = false
        return
      }
      timer = setTimeout(() => {
        timer = null
        sticky.value = false
      }, holdMs)
    },
    { immediate: true },
  )

  // 也可能跑在 effectScope 里（单测、非组件的组合逻辑），那时没有卸载钩子可挂，
  // 由调用方负责 scope.stop()；无脑注册会刷 Vue 警告。
  if (getCurrentInstance()) onBeforeUnmount(cancel)
  return sticky
}
