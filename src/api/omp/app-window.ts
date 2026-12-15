/**
 * 主窗口 chrome 操作：自绘标题栏的缩小 / 最大化-还原 / 关闭，以及最大化状态订阅。
 *
 * 主窗口在 tauri.conf.json 里 `decorations: false`（原生标题栏整行去掉，窗口按钮
 * 改挂在内容顶排最右），因此三键只能由前端发起，对应权限见
 * `src-tauri/capabilities/default.json`。
 *
 * 全部走动态 import：浏览器预览（`pnpm dev` 直接开浏览器）没有 `__TAURI_INTERNALS__`，
 * 静态 import 会把 `@tauri-apps/api/window` 拖进首屏 chunk。
 */
import { isTauriRuntime } from './bridge'
import { logError } from '@/services/logger'

/** 窗口操作失败一律吞掉并记日志：标题栏按钮点不动不该连带抛到调用方 */
function reportFailure(operation: string, action: string, error: unknown): void {
  // operation 用静态 ASCII 标识进遥测指纹；中文动作文案只进日志消息（非 ASCII 会被
  // 动作白名单丢弃，等于没区分调用点）。
  logError('window', `${action}失败`, {
    operation,
    message: error instanceof Error ? error.message : error,
  })
}

async function currentWindow(): Promise<import('@tauri-apps/api/window').Window | null> {
  if (!isTauriRuntime()) return null
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  return getCurrentWindow()
}

export async function minimizeWindow(): Promise<void> {
  try {
    await (await currentWindow())?.minimize()
  } catch (error) {
    reportFailure('window_minimize', '最小化窗口', error)
  }
}

export async function closeWindow(): Promise<void> {
  try {
    await (await currentWindow())?.close()
  } catch (error) {
    reportFailure('window_close', '关闭窗口', error)
  }
}

/**
 * 切换最大化并回传切换后的状态。
 *
 * 返回值给调用方直接更新图标，省掉一次 isMaximized 往返；查询失败时返回 null，
 * 调用方保持原状态不动。
 */
export async function toggleMaximizeWindow(): Promise<boolean | null> {
  try {
    const appWindow = await currentWindow()
    if (!appWindow) return null
    await appWindow.toggleMaximize()
    return await appWindow.isMaximized()
  } catch (error) {
    reportFailure('window_toggle_maximize', '切换最大化', error)
    return null
  }
}


/**
 * 订阅最大化状态：先同步一次当前值，再跟随窗口尺寸变化刷新。
 *
 * 尺寸变化是唯一可靠的信号源——用户在任务栏双击、拖到另一块屏、Win+↑ 都会改状态，
 * 只靠自己点的那个按钮记录，图标必然和实际窗口对不上。
 *
 * @returns 解除订阅函数
 */
export async function watchWindowMaximized(onChange: (maximized: boolean) => void): Promise<() => void> {
  const appWindow = await currentWindow().catch((error) => {
    reportFailure('window_get_handle', '获取窗口句柄', error)
    return null
  })
  if (!appWindow) return () => {}

  const sync = async () => {
    try {
      onChange(await appWindow.isMaximized())
    } catch (error) {
      reportFailure('window_read_maximized', '读取最大化状态', error)
    }
  }

  void sync()
  try {
    return await appWindow.onResized(() => {
      void sync()
    })
  } catch (error) {
    reportFailure('window_watch_resize', '监听窗口尺寸', error)
    return () => {}
  }
}
