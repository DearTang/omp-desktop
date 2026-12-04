/**
 * 「远程访问是否已启用」的轻量共享标志（单向依赖：Rust 事件写，壳层读）。
 *
 * 为什么不直接依赖 `RemoteAccessDialog`：页脚手机图标常驻在入口 chunk（工作台壳层），
 * 而完整的配置/二维码/验证码都在弹窗里。让壳层只依赖这一个布尔值，弹窗就可以
 * `v-if` 按需加载，不为「一个图标」把整份面板拖进首屏。
 *
 * 与 `app-update-flag` 同一套路：写侧订阅 `remote://status`，读侧只有一个 ref。
 */
import { shallowRef } from 'vue'
import { listenChannel } from '@/api/omp/bridge'
import { remoteSnapshot } from '@/api/omp/commands'
import { logWarn } from '@/services/logger'

/** 远程访问总开关（页脚图标着色条件：灰=未启用，绿=已启用） */
export const remoteEnabled = shallowRef(false)
/** 当前是否有手机/浏览器控制器；用于桌面提示，不锁桌面输入。 */
export const remoteControlled = shallowRef(false)

export function setRemoteControlled(controlled: boolean): void {
  remoteControlled.value = controlled
}

export function setRemoteEnabled(enabled: boolean): void {
  remoteEnabled.value = enabled
}

/**
 * 订阅 `remote://status` 同步图标状态。
 *
 * remote-index 的 2 秒轮询也会写这个 ref，但它同时承担 index 发布，
 * 开关拨动后要等下一拍图标才变色——用户拨了开关却看不到页脚反馈。
 * 事件是实时的，开关一落盘图标就跟着变。
 *
 * 先订阅再取一次快照：事件只在状态「真变了」时发，光订阅的话首屏图标得等
 * 第一次状态变化才会对上（开着远程启动时会一直灰着）。事件代数挡住旧快照。
 */
export async function startRemoteEnabledSync(): Promise<() => void> {
  let generation = 0
  // 先订阅再拉快照；快照返回时已收到的事件代数更新，旧快照不得覆盖新事件。
  const unsubscribe = listenChannel('remote://status', (payload) => {
    generation += 1
    // 事件载荷来自 Rust，形状不可信：用 in 做运行时收窄再读，不做内联断言
    if (!('config' in payload)) return
    const config = payload.config
    if (typeof config !== 'object' || config === null || !('enabled' in config)) return
    if (typeof config.enabled === 'boolean') setRemoteEnabled(config.enabled)
    if ('phones' in payload && typeof payload.phones === 'number') setRemoteControlled(payload.phones > 0)
  })
  const snapshotGeneration = generation
  try {
    const snapshot = await remoteSnapshot()
    if (generation !== snapshotGeneration) return unsubscribe
    setRemoteEnabled(snapshot.config.enabled)
    setRemoteControlled(snapshot.phones > 0)
  } catch (error) {
    logWarn('remote', '读取远程控制开关状态失败，图标先按未启用显示', {
      message: String(error),
    })
  }
  return unsubscribe
}
