import { ElButton, ElNotification } from 'element-plus'
// 脚本层使用的 EP 组件不受模板 resolver 覆盖，样式需显式按需引入
import 'element-plus/es/components/button/style/css'
import 'element-plus/es/components/notification/style/css'
import { h } from 'vue'
import { i18n } from '@/languages'
import { isTauriRuntime } from '@/api/omp/bridge'
import {
  buildReloadUrl,
  buildVersionUrl,
  isBuildUpdate,
  versionStorageKeys,
  type BuildMetadata,
} from './version-core'

const CHECK_INTERVAL = 5 * 60 * 1000
const INITIAL_CHECK_DELAY = 10 * 1000
const REQUEST_TIMEOUT = 8 * 1000
const REMIND_DELAY = 30 * 60 * 1000

let initialTimer: ReturnType<typeof setTimeout> | null = null
let intervalTimer: ReturnType<typeof setInterval> | null = null
let requestTimeout: ReturnType<typeof setTimeout> | null = null
let activeRequest: AbortController | null = null
let checkInFlight = false
let started = false
let notificationOpen = false
let notificationCloseMode: 'snooze' | 'reload' = 'snooze'
let notificationInstance: ReturnType<typeof ElNotification> | null = null

function safeGet(storage: Storage, key: string): string | null {
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

function safeSet(storage: Storage, key: string, value: string): void {
  try {
    storage.setItem(key, value)
  } catch {
    // 隐私模式下存储可能不可用，版本轮询仍可继续。
  }
}

function canCheckNow(): boolean {
  return !notificationOpen && document.visibilityState !== 'hidden' && navigator.onLine !== false
}

function clearScheduledChecks(): void {
  if (initialTimer) {
    clearTimeout(initialTimer)
    initialTimer = null
  }
  if (intervalTimer) {
    clearInterval(intervalTimer)
    intervalTimer = null
  }
}

function scheduleChecks(includeInitialCheck: boolean): void {
  if (!started) return
  clearScheduledChecks()
  if (includeInitialCheck) {
    initialTimer = setTimeout(() => {
      initialTimer = null
      void checkVersion()
    }, INITIAL_CHECK_DELAY)
  }
  intervalTimer = setInterval(() => void checkVersion(), CHECK_INTERVAL)
}

function forceReload(buildId: string): void {
  window.location.replace(buildReloadUrl(window.location.href, buildId))
}

function snoozeAndResume(): void {
  const { remindUntil } = versionStorageKeys(import.meta.env.BASE_URL)
  safeSet(localStorage, remindUntil, String(Date.now() + REMIND_DELAY))
  scheduleChecks(false)
}

function showUpdateNotification(remote: BuildMetadata): void {
  notificationOpen = true
  notificationCloseMode = 'snooze'
  clearScheduledChecks()
  notificationInstance = ElNotification({
    title: i18n.global.t('version.title'),
    message: h('div', { class: 'version-update-notification__body' }, [
      h('p', { class: 'version-update-notification__message' }, i18n.global.t('version.body')),
      h('div', { class: 'version-update-notification__actions' }, [
        h(ElButton, {
          size: 'small',
          onClick: () => {
            notificationCloseMode = 'snooze'
            notificationInstance?.close()
          },
        }, () => i18n.global.t('version.snooze')),
        h(ElButton, {
          size: 'small',
          type: 'primary',
          onClick: () => {
            notificationCloseMode = 'reload'
            safeSet(localStorage, versionStorageKeys(import.meta.env.BASE_URL).buildId, remote.buildId)
            notificationInstance?.close()
            forceReload(remote.buildId)
          },
        }, () => i18n.global.t('version.reload')),
      ]),
    ]),
    customClass: 'version-update-notification',
    type: 'info',
    duration: 0,
    // 通知位置规则：更新类一律左下角（与桌面端更新卡片一致）
    position: 'bottom-left',
    onClose: () => {
      const shouldSnooze = notificationCloseMode === 'snooze'
      notificationOpen = false
      notificationInstance = null
      notificationCloseMode = 'snooze'
      if (started && shouldSnooze) snoozeAndResume()
    },
  })
}

async function checkVersion(): Promise<void> {
  if (!started || checkInFlight || !canCheckNow()) return
  checkInFlight = true
  const controller = new AbortController()
  activeRequest = controller
  requestTimeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT)

  try {
    const versionUrl = buildVersionUrl(
      window.location.href,
      import.meta.env.BASE_URL,
      __APP_BUILD_ID__,
      Date.now(),
    )
    const response = await fetch(versionUrl, {
      cache: 'no-store',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) return
    const remote: unknown = await response.json()
    if (!isBuildUpdate(__APP_BUILD_ID__, remote)) return

    const remindAt = Number(safeGet(localStorage, versionStorageKeys(import.meta.env.BASE_URL).remindUntil))
    if (Number.isFinite(remindAt) && Date.now() < remindAt) return
    showUpdateNotification(remote)
  } catch {
    // 网络失败与超时交给下一轮重试。
  } finally {
    if (requestTimeout) clearTimeout(requestTimeout)
    requestTimeout = null
    if (activeRequest === controller) activeRequest = null
    checkInFlight = false
  }
}

function checkAfterResume(): void {
  if (started && canCheckNow()) void checkVersion()
}

export function startVersionCheck(): void {
  if (!import.meta.env.PROD || started) return
  // 桌面端不适用：同源 version.json 就是当前这份构建自己的清单，比对恒等（永远「已是最新」）。
  // 桌面端的更新检查走发布平台 release（src/services/omp/app-update.ts，见「关于」对话框）。
  if (isTauriRuntime()) return
  started = true
  safeSet(localStorage, versionStorageKeys(import.meta.env.BASE_URL).buildId, __APP_BUILD_ID__)
  document.addEventListener('visibilitychange', checkAfterResume)
  window.addEventListener('online', checkAfterResume)
  scheduleChecks(true)
}

export function stopVersionCheck(): void {
  if (!started) return
  started = false
  clearScheduledChecks()
  if (requestTimeout) clearTimeout(requestTimeout)
  requestTimeout = null
  activeRequest?.abort()
  activeRequest = null
  checkInFlight = false
  document.removeEventListener('visibilitychange', checkAfterResume)
  window.removeEventListener('online', checkAfterResume)
  if (notificationInstance) {
    notificationCloseMode = 'reload'
    notificationInstance.close()
  }
  notificationOpen = false
  notificationInstance = null
}
