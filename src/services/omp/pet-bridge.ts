/**
 * 桌宠状态桥（主窗口侧）：把全部会话的聚合运行状态广播给桌宠窗口。
 *
 * - idle：没有会话在干活；
 * - waiting：任一会话有未应答的 UI 请求（omp 在等用户确认，桌宠切 waiting 行）；
 * - running：任一会话在流式输出（桌宠切到 running 精灵行）；
 * - failed：最近一问失败且已不在跑（切 failed 行）。
 *
 * 状态变化才 emit（1s 聚合一次），桌宠窗口经 listenChannel('pet://state') 接收。
 * 另有即时通道 pet://tool：rpc-client 每收到一个 tool_execution_begin 帧就转发，
 * 桌宠在 agent 干活期间闪一个 jumping 小动作——相当于 petdex 官方桌面端
 * hook 服务器的内置版（我们是 omp 事件流的宿主，无需本地 HTTP 回调）。
 * 仅桌面运行时生效；浏览器预览里是空操作。
 */
import { isTauriRuntime } from '@/api/omp/bridge'
import { allSessions } from '@/services/omp/session-registry'

let timer: ReturnType<typeof setInterval> | null = null
let lastState = ''

function sample(): 'idle' | 'running' | 'failed' | 'waiting' {
  const sessions = allSessions().filter((session) => !session.isDisposed)
  // 等用户确认优先于 running：流式输出会因 UI 请求暂停，此时桌宠应该看着用户
  const waiting = sessions.some((session) => session.state.uiRequests.length > 0)
  if (waiting) return 'waiting'
  const running = sessions.some((session) => session.state.status.streaming)
  if (running) return 'running'
  const failed = sessions.some((session) => session.state.status.lastRunFailed)
  return failed ? 'failed' : 'idle'
}

export function startPetStateBridge(): void {
  if (timer !== null || !isTauriRuntime()) return
  timer = setInterval(() => {
    const state = sample()
    if (state === lastState) return
    lastState = state
    void import('@tauri-apps/api/event')
      .then(({ emit }) => emit('pet://state', { state }))
      .catch(() => undefined)
  }, 1000)
}

/** 停表（桌宠关闭时调用：没有接收方就不必每秒采样全部会话） */
export function stopPetStateBridge(): void {
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
  lastState = ''
}

/**
 * 桌宠窗口可见性：隐藏时停表。
 * 桌宠窗口 hide 后精灵不再出帧，状态桥继续跑只会每秒空采一遍全部会话。
 */
export function setPetBridgeActive(active: boolean): void {
  if (active) startPetStateBridge()
  else stopPetStateBridge()
}

/** 通知桌宠窗口按新 slug 重载宠物（设置页切换宠物后调用；slug 为空 = 随机） */
export async function notifyPetReload(slug: string): Promise<void> {
  if (!isTauriRuntime()) return
  try {
    const { emit } = await import('@tauri-apps/api/event')
    await emit('pet://reload', { slug })
  } catch {
    // 桌宠窗口没开时广播无人接收，属正常
  }
}

/**
 * 桌宠窗口侧通知主窗口同步当前宠物（右键菜单「随机换一只」改了 slug 后调用；
 * 两个 webview 各持一份 pinia 内存，localStorage 已持久化但主窗口内存不会自动跟）。
 */
export async function notifyPetSlugChanged(slug: string, name: string): Promise<void> {
  if (!isTauriRuntime()) return
  try {
    const { emitTo } = await import('@tauri-apps/api/event')
    await emitTo('main', 'pet://slug-changed', { slug, name })
  } catch {
    // 主窗口不在（理论不会）时无人接收，属正常
  }
}

/** 桌宠窗口请求打开主窗口的宠物管理（复用托盘导航通道，直达设置页外观分区的桌宠小节） */
export async function notifyPetManageRequest(): Promise<void> {
  if (!isTauriRuntime()) return
  try {
    const { emitTo } = await import('@tauri-apps/api/event')
    await emitTo('main', 'tray://navigate', '/settings?section=appearance')
  } catch {
    // 主窗口不在时无人接收，属正常
  }
}

/**
 * 桌宠窗口侧关闭桌宠（右键菜单「隐藏」）后通知主窗口停掉状态桥。
 * 设置页的开关路径由设置页自己调 setPetBridgeActive，这里只补桌宠侧那条路径。
 */
export async function notifyPetHidden(): Promise<void> {
  if (!isTauriRuntime()) return
  try {
    const { emitTo } = await import('@tauri-apps/api/event')
    await emitTo('main', 'pet://hidden', {})
  } catch {
    // 主窗口不在时无人接收，属正常
  }
}

/** 工具调用开始的即时通知（rpc-client 的 tool_execution_begin 帧；name 供调试） */
export async function notifyPetTool(name: string): Promise<void> {
  if (!isTauriRuntime()) return
  try {
    const { emit } = await import('@tauri-apps/api/event')
    await emit('pet://tool', { name })
  } catch {
    // 桌宠窗口没开时广播无人接收，属正常
  }
}
