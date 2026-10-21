/**
 * 每秒跳动的当前时间戳：驱动「已运行 4 分 15 秒」这类相对时长展示。
 *
 * 传入 enabled 时按需启停：只有真正需要实时刷新的时刻（回合进行中 / 工具在跑 /
 * 视图处于激活态）才启动定时器。空闲会话里常驻一堆 1s 定时器会让整条消息流
 * 每秒重算一次（见 TranscriptPane 的 messageRows），是空闲 CPU 的主要来源。
 * 组件卸载自动清理定时器。
 *
 * holdMs —— 关闭前的宽限期（毫秒，默认 0 = 立即停）：
 * 「没有正在进行的轮」不是一个可靠的停止信号。一轮之内相邻两次工具调用之间、
 * 模型思考尚未吐出首个 token 时，streaming / 工具 running 会同时为假好几秒。
 * 此时立刻停表，UI 上表现为耗时先变灰、停住，等下一个帧到达再一次性跳掉
 * 停顿的那几秒（实测长会话里反复出现，看着像卡顿）。
 * 宽限期内定时器继续走，重新变 true 时也不会重新对齐时刻（见 start），
 * 于是停顿被平滑地吸收掉，数字连续。
 */
import { onBeforeUnmount, ref, watch, type Ref } from 'vue'

export function useNow(intervalMs = 1000, enabled?: () => boolean, holdMs = 0): Ref<number> {
  const now = ref(Date.now())
  let timer: ReturnType<typeof setInterval> | null = null
  let holdTimer: ReturnType<typeof setTimeout> | null = null

  function stop(): void {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  function cancelHold(): void {
    if (holdTimer !== null) {
      clearTimeout(holdTimer)
      holdTimer = null
    }
  }

  function start(): void {
    // 宽限期内恢复：不重新对齐时刻。now 由一直在跑的定时器负责，
    // 这里再赋一次 Date.now() 不会更准，只会把停顿折进耗时里。
    cancelHold()
    if (timer !== null) return
    now.value = Date.now()
    timer = setInterval(() => {
      now.value = Date.now()
    }, intervalMs)
  }

  function scheduleStop(): void {
    if (holdMs <= 0) {
      stop()
      return
    }
    cancelHold()
    holdTimer = setTimeout(() => {
      holdTimer = null
      stop()
    }, holdMs)
  }

  if (enabled) {
    watch(enabled, (on) => (on ? start() : scheduleStop()), { immediate: true })
  } else {
    start()
  }

  onBeforeUnmount(() => {
    cancelHold()
    stop()
  })
  return now
}
