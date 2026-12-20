<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, shallowRef } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '@/stores/modules/auth'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { isTauriRuntime } from '@/api/omp/bridge'
import { pickFolder } from '@/api/omp/commands'
import { confirmDialog, toast } from '@/components/MyUI'
import {
  configMigrationBusy,
  configMigrationProgress,
  inspectConfigMigration,
  markConfigMigrationDismissed,
  markConfigMigrationNotified,
  migrateConfigDir,
  skippedLinksSummary,
} from '@/services/omp/config-dir-migration'
import { useLocale } from '@/composables/useLocale'
import { useOmpHealth } from '@/composables/useOmpHealth'
import { usePluginUpdates } from '@/composables/usePluginUpdates'
import { useTelemetry } from '@/composables/useTelemetry'
import { logError } from '@/services/logger'
import UiRequestDialog from '@/views/workbench/components/UiRequestDialog.vue'
import AppControlDialog from '@/components/AppControlDialog.vue'
import OmpInstallGuideDialog from '@/components/OmpInstallGuideDialog/index.vue'
import TelemetryConsentDialog from '@/components/TelemetryConsentDialog.vue'
import { uiCarrierSession } from '@/services/omp/session-registry'
import {
  dismissSessionNotice,
  installSessionNoticePresenter,
  openTaskFromNotice,
  setNoticeOpenHandler,
} from '@/services/omp/session-notice'

defineOptions({ name: 'MainWindowRuntime' })

const router = useRouter()
const { t } = useLocale()
const authStore = useAuthStore()
const settingsStore = useOmpSettingsStore()
const health = useOmpHealth()
const pluginUpdates = usePluginUpdates()
const telemetry = useTelemetry()

const AppUpdateNotice = defineAsyncComponent(() => import('@/components/AppUpdateNotice/index.vue'))
// omp 安装 / 修复的进度卡：安装一开始引导对话框就收起，进度由这张左下角常驻卡接管
const OmpInstallNotice = defineAsyncComponent(() => import('@/components/OmpInstallNotice/index.vue'))
type AppUpdateStore = ReturnType<(typeof import('@/stores/modules/app-update'))['useAppUpdateStore']>
const updateStore = shallowRef<AppUpdateStore | null>(null)
const updateNoticeVisible = computed(
  () =>
    updateStore.value?.noticeVisible === true ||
    (health.status.value === 'outdated' && !health.noticeDismissed.value) ||
    // 插件更新卡与 app / omp 更新卡同属左下角「更新类」常驻卡片，但在
    // AppUpdateNotice 内部才判显隐。不并入这个挂载门的话，omp 没 outdated 时
    // 整个组件不挂载 —— 插件更新提示永远不出现（全仓唯一挂载点）。
    pluginUpdates.visible.value,
)

/** 引导框显隐走 useOmpHealth 单例：启动检测与会话失败兜底都会打开它 */
const guideOpen = computed({
  get: () => health.guideVisible.value,
  set: (value: boolean) => {
    if (!value) health.closeGuide()
  },
})

const runtimeDisposers: Array<() => void> = []
let disposed = false

function reportFailure(scope: string, error: unknown): void {
  // operation 用后台任务名（静态标识）：不带它时同一 scope 的所有失败会塌缩成一个指纹。
  logError(
    'runtime',
    `主窗口后台任务失败：${scope}`,
    error instanceof Error
      ? { operation: scope, message: error.message, stack: error.stack }
      : { operation: scope, detail: String(error) },
  )
}

function run(scope: string, task: Promise<unknown>): void {
  void task.catch((error) => {
    if (!disposed) reportFailure(scope, error)
  })
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

/** 迁移阶段文案：复制阶段带已复制 / 总量，其余只显示阶段 */
const configMigrationText = computed(() => {
  const progress = configMigrationProgress.value
  switch (progress?.phase) {
    case 'copying':
      return t('omp.configDirPhaseCopying', {
        copied: formatBytes(progress.copiedBytes),
        total: formatBytes(progress.totalBytes),
      })
    case 'linking':
      return t('omp.configDirPhaseLinking')
    case 'verifying':
      return t('omp.configDirPhaseVerifying')
    case 'cleaning':
      return t('omp.configDirPhaseCleaning')
    case 'scanning':
      return t('omp.configDirPhaseScanning')
    default:
      return t('omp.configDirMigratingTitle')
  }
})

/** 复制阶段按字节算百分比；后续切换/校验/清理阶段保持满格，直到遮罩消失 */
const configMigrationPercent = computed(() => {
  const progress = configMigrationProgress.value
  if (!progress || progress.totalBytes <= 0) return null
  if (progress.phase === 'copying') {
    return Math.min(100, Math.round((progress.copiedBytes / progress.totalBytes) * 100))
  }
  if (progress.phase === 'linking' || progress.phase === 'verifying' || progress.phase === 'cleaning') {
    return 100
  }
  return null
})

/**
 * 首启建议迁移 omp 配置目录（只问一次，拒绝后不再自动问）。
 *
 * 延后 1.5s 再弹：启动瞬间健康检测、模型预热等多个异步任务都在跑，立刻弹
 * 模态会盖住首帧。已迁移过只给一次成功提示；没配置目录（未装 omp）不打扰。
 */
async function maybePromptConfigMigration(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1500))
  if (disposed) return
  const inspected = await inspectConfigMigration()
  if (disposed || !inspected) return
  if (inspected.decision === 'notice') {
    markConfigMigrationNotified()
    toast(t('omp.configDirMigratedNotice', { dir: inspected.status.target ?? '' }), {
      type: 'success',
    })
    return
  }
  if (inspected.decision !== 'prompt') return
  const confirmed = await confirmDialog({
    title: t('omp.configDirPromptTitle'),
    message: t('omp.configDirPromptBody', { path: inspected.status.ompDir }),
    confirmButtonText: t('omp.configDirMigrateNow'),
    cancelButtonText: t('omp.configDirLater'),
  })
  if (disposed) return
  if (!confirmed) {
    markConfigMigrationDismissed()
    return
  }
  const target = await pickFolder(t('omp.configDirPickTitle'))
  if (disposed) return
  if (!target) {
    // 确认过又放弃选目录：同样视为「问过了」，设置页仍可随时迁移
    markConfigMigrationDismissed()
    return
  }
  await runConfigMigration(target)
}

/** 执行迁移：设置页另有手动入口，两处共用同一套结果提示（遮罩由 service 状态驱动） */
async function runConfigMigration(target: string): Promise<void> {
  try {
    const outcome = await migrateConfigDir(target)
    markConfigMigrationNotified()
    toast(t('omp.configDirDone', { dir: outcome.target }), { type: 'success' })
    if (outcome.backupLeft) {
      toast(t('omp.configDirBackupLeft', { path: outcome.backupLeft }), { type: 'warning' })
    }
    const skipped = skippedLinksSummary(outcome.skippedLinks)
    if (skipped) {
      toast(t('omp.configDirLinksSkipped', skipped), { type: 'warning' })
    }
  } catch (error) {
    toast(t('omp.configDirFailed', { reason: errorText(error) }), { type: 'error' })
  }
}

function addRuntimeDisposer(dispose: () => void): void {
  if (disposed) dispose()
  else runtimeDisposers.push(dispose)
}

async function installTauriListeners(): Promise<void> {
  const [{ listen }, { listenChannel }] = await Promise.all([
    import('@tauri-apps/api/event'),
    import('@/api/omp/bridge'),
  ])

  addRuntimeDisposer(
    await listen<string>('tray://navigate', (event) => {
      if (typeof event.payload === 'string') void router.push(event.payload)
    }),
  )
  addRuntimeDisposer(
    await listen<{ slug?: unknown; name?: unknown }>('pet://slug-changed', (event) => {
      const { slug, name } = event.payload ?? {}
      if (typeof slug === 'string') {
        settingsStore.desktopPetSlug = slug
        settingsStore.desktopPetName = typeof name === 'string' ? name : ''
      }
    }),
  )
  addRuntimeDisposer(
    await listen('pet://hidden', () => {
      settingsStore.desktopPetEnabled = false
      void import('@/services/omp/pet-bridge')
        .then(({ stopPetStateBridge }) => stopPetStateBridge())
        .catch((error) => reportFailure('pet-hidden', error))
    }),
  )
  // 悬浮球右键菜单「隐藏」：开关跟着关，否则下次启动球又冒出来（与桌宠同一条路径）
  addRuntimeDisposer(
    await listen('float://hidden', () => {
      settingsStore.floatBallEnabled = false
    }),
  )
  addRuntimeDisposer(
    await listen<{ ok?: unknown; path?: unknown; files?: unknown; error?: unknown }>(
      'log-export://result',
      async (event) => {
        const payload = event.payload ?? {}
        if (payload.ok === true) {
          toast(t('omp.trayExportLogsDone', { n: Number(payload.files) || 0 }), { type: 'success' })
          return
        }
        const reason =
          typeof payload.error === 'string' && payload.error ? payload.error : t('omp.trayExportLogsUnknown')
        toast(t('omp.trayExportLogsFailed', { reason }), { type: 'error' })
      },
    ),
  )
  addRuntimeDisposer(
    await listenChannel('quota://refresh-requested', () => {
      run('quota-refresh', import('@/stores/modules/quota').then(({ useQuotaStore }) => useQuotaStore().refreshAll()))
    }),
  )
  // 悬浮面板点星标设主供应商：真源在主窗口的 settings store，面板只回传意图。
  // 改完必须 broadcast()——托盘菜单与悬浮球/面板都只吃广播载荷，不广播就只有设置页变。
  // 桌面提醒窗（卡片/操作提示）点击与关闭：桌面窗只做显示，队列与路由都在主窗口
  addRuntimeDisposer(
    await listen<{ taskId?: unknown; noticeId?: unknown }>('notice://open-task', (event) => {
      const { taskId, noticeId } = event.payload ?? {}
      if (typeof noticeId === 'string' && noticeId) dismissSessionNotice(noticeId)
      if (typeof taskId === 'string' && taskId) openTaskFromNotice(taskId)
    }),
  )
  addRuntimeDisposer(
    await listen<{ noticeId?: unknown }>('notice://dismiss', (event) => {
      const noticeId = event.payload?.noticeId
      if (typeof noticeId === 'string' && noticeId) dismissSessionNotice(noticeId)
    }),
  )
  addRuntimeDisposer(
    await listenChannel('quota://set-primary-requested', (payload) => {
      const providerId = (payload as { providerId?: unknown } | null)?.providerId
      if (typeof providerId !== 'string' || !providerId) return
      run(
        'quota-set-primary',
        import('@/stores/modules/quota').then(({ useQuotaStore }) => {
          settingsStore.setDefaultQuotaProvider(providerId)
          const quotaStore = useQuotaStore()
          quotaStore.broadcast()
        }),
      )
    }),
  )
}

async function restoreAuxiliaryWindows(): Promise<void> {
  const { floatBallSet, petSet } = await import('@/api/omp/commands')
  if (settingsStore.floatBallEnabled) await floatBallSet(true)
  if (settingsStore.desktopPetEnabled) {
    await petSet(true)
    const { startPetStateBridge } = await import('@/services/omp/pet-bridge')
    // 卸载钩子已 stopPetStateBridge；这里在途 await 回来再 start 就成了永不停止的桥
    if (disposed) return
    startPetStateBridge()
  }
}

async function detectTerminalFont(): Promise<void> {
  const { readWindowsTerminalFont } = await import('@/api/omp/commands')
  const windowsTerminal = await readWindowsTerminalFont().catch(() => null)
  settingsStore.terminalFontSource = windowsTerminal?.source ?? ''
  const { readShellFontStack } = await import('@/services/omp/terminal-font')
  const fontStack = await readShellFontStack()
  if (fontStack) settingsStore.terminalFontFamily = fontStack
}

/**
 * 应用启动即预热模型目录。
 *
 * `omp models --json` 是秒级冷启动（本机实测 14.5s），此前只在欢迎页/设置页挂载时
 * 才发起——新建会话的头几秒里模型选择器必然空着（用户看到的是「没有匹配的模型」）。
 * 预热与用户是否进过设置页无关：等用户点开选择器时，清单多半已经在途或就位。
 *
 * 与 providers（models.yml 声明清单，选择器过滤要用）一并预热；两者都是
 * 「打开界面就该有」的数据。失败静默：真取不到时仍由页面自身的补拉兜底。
 */
async function preheatModelCatalog(): Promise<void> {
  await settingsStore.ensureProviders()
  if (disposed) return
  const { ensureModelCatalogFresh } = await import('@/services/omp/model-catalog')
  if (disposed) return
  await ensureModelCatalogFresh()
}

async function startRuntimeServices(): Promise<void> {
  // 每次 await 之后都要重新确认没被卸载：卸载钩子已经 stop 过了，
  // 在途的 import 回来再 start 就把定时器/监听留在进程里空转到退出
  const autoSwitch = await import('@/services/omp/auto-switch')
  if (disposed) return
  autoSwitch.startAutoSwitchEngine()
  const { useQuotaStore } = await import('@/stores/modules/quota')
  if (disposed) {
    autoSwitch.stopAutoSwitchEngine()
    return
  }
  // 配额源配置（含凭据）不进 localStorage，启动时从应用私有配置目录读回
  await useQuotaStore().loadSources()
  if (disposed) {
    autoSwitch.stopAutoSwitchEngine()
    useQuotaStore().stopPolling()
    return
  }
  useQuotaStore().startPolling()
  // 以下后台引擎是「本机守护进程」语义：自进化、专家市场刷新、共享模型同步、
  // 定时任务都必须由持有 omp 进程与本地配置的桌面端跑一份。远程胖客户端再跑
  // 一遍会重复触发写盘与同步（两边各存一份日期戳，谁都以为是首次）。
  if (!isTauriRuntime()) return
  const schedules = await import('@/services/omp/schedule-runner')
  if (disposed) {
    schedules.stopScheduleEngine()
    return
  }
  schedules.startScheduleEngine()
  const { startEvolutionEngine, stopEvolutionEngine } = await import('@/services/omp/evolution-engine')
  if (disposed) return
  // 每天首次启动跑一次自进化（内部先查 due，未启用或今天跑过就什么都不做）
  startEvolutionEngine()
  runtimeDisposers.push(stopEvolutionEngine)
  const { startPersonaMarketEngine, stopPersonaMarketEngine } = await import('@/services/omp/persona-market-engine')
  if (disposed) {
    stopEvolutionEngine()
    return
  }
  // 每天首次启动刷一次专家市场清单（内部查日期戳，失败静默且保留旧缓存）
  startPersonaMarketEngine()
  runtimeDisposers.push(stopPersonaMarketEngine)
  const { startModelSyncEngine, stopModelSyncEngine } = await import('@/services/omp/model-sync')
  if (disposed) {
    stopEvolutionEngine()
    stopPersonaMarketEngine()
    return
  }
  // 每天首次启动拉一次共享模型配置（内部查日期戳与同步开关，失败静默）
  startModelSyncEngine()
  runtimeDisposers.push(stopModelSyncEngine)
  const { startCrossSessionBridge } = await import('@/services/omp/cross-session')
  if (disposed) return
  const stopCrossSession = await startCrossSessionBridge({
    openSession: (taskId, cwd) => {
      void router.push({
        path: '/workbench',
        query: { task: taskId, ...(cwd ? { cwd } : {}), t: String(Date.now()) },
      })
    },
  })
  if (disposed) {
    stopCrossSession()
    return
  }
  runtimeDisposers.push(stopCrossSession)
  await autoInstallOmpUpdate()
}

/**
 * omp 后台自更新（`update.auto`）的桌面端代跑。
 *
 * omp 自己的 `update.auto` 只在交互式启动链路里执行，而桌面端会话一律走
 * `--mode rpc-ui`（agent.rs），那条分支连版本检查都不做——开关开了也没有
 * 进程会执行它。这里在启动时代跑：读一次开关，命中「已开 + 已装 + 有新版本」
 * 就走 health.update()（Rust 侧隐藏窗口执行，含 bun 预升级与失败回滚）。
 *
 * 放在 health.ensureNotified() 之后串行调用：启动检测必须先出结果，
 * 否则 status 还是 unknown，判定永远不成立。
 */
async function autoInstallOmpUpdate(): Promise<void> {
  await health.ensureNotified()
  if (disposed || !isTauriRuntime()) return
  const { useOmpAutoUpdate, shouldAutoInstallOmp } = await import('@/composables/useOmpAutoUpdate')
  const autoUpdate = useOmpAutoUpdate()
  try {
    await autoUpdate.load()
  } catch {
    return
  }
  // ensureNotified 与 load 都可能等了真实耗时（共享在飞的那次检测/读盘），
  // 期间组件可能已卸载：起更新前再查一次，避免向已卸载的壳里拉更新
  if (disposed) return
  if (
    !shouldAutoInstallOmp({
      enabled: autoUpdate.enabled.value,
      installed: health.installed.value,
      status: health.status.value,
      busy: health.updating.value || health.installing.value,
    })
  ) {
    return
  }
  await health.update()
}

onMounted(() => {
  // 会话提醒：队列 → 应用内右上角 / 桌面右上角卡片窗；点击回到对应会话
  setNoticeOpenHandler((taskId) => {
    void router.push({ path: '/workbench', query: { task: taskId, t: String(Date.now()) } })
  })
  installSessionNoticePresenter()
  if (isTauriRuntime() || import.meta.env.DEV) run('telemetry-status', telemetry.load())
  if (authStore.token) run('auth-fetch-me', authStore.fetchMe())
  run('omp-health', health.ensureNotified())
  run('plugin-updates', pluginUpdates.ensureNotified())
  run(
    'app-update',
    import('@/stores/modules/app-update').then(async ({ useAppUpdateStore }) => {
      const store = useAppUpdateStore()
      updateStore.value = store
      await store.checkOnce()
    }),
  )

  if (isTauriRuntime()) {
    run('tauri-listeners', installTauriListeners())
    run('aux-window-restore', restoreAuxiliaryWindows())
    run('omp-config-dir', maybePromptConfigMigration())
  }
  if (settingsStore.terminalFontAuto) run('terminal-font', detectTerminalFont())
  run('model-catalog-preheat', preheatModelCatalog())
  run('runtime-services', startRuntimeServices())
})

onBeforeUnmount(() => {
  disposed = true
  for (const dispose of runtimeDisposers.splice(0)) {
    try {
      dispose()
    } catch (error) {
      reportFailure('listener-dispose', error)
    }
  }
  void import('@/services/omp/auto-switch')
    .then(({ stopAutoSwitchEngine }) => stopAutoSwitchEngine())
    .catch(() => undefined)
  void import('@/stores/modules/quota')
    .then(({ useQuotaStore }) => useQuotaStore().stopPolling())
    .catch(() => undefined)
  void import('@/services/omp/pet-bridge')
    .then(({ stopPetStateBridge }) => stopPetStateBridge())
    .catch(() => undefined)
  void import('@/services/omp/schedule-runner')
    .then(({ stopScheduleEngine }) => stopScheduleEngine())
    .catch(() => undefined)
})
</script>

<template>
  <Teleport to="body">
    <component :is="AppUpdateNotice" v-if="updateNoticeVisible" />
    <!-- installSucceeded 是一次性标志（install() 真跑完并成功才置位）；不能用
         installed——启动健康检测就把它置 true，已装用户每次开应用都会误弹这张卡 -->
    <OmpInstallNotice v-if="health.installing.value || (!health.installNoticeHandled.value && (health.installError.value || health.installSucceeded.value))" />
  </Teleport>
  <UiRequestDialog :session="uiCarrierSession" />
  <AppControlDialog />
  <OmpInstallGuideDialog v-model="guideOpen" />
  <TelemetryConsentDialog />
  <!-- 迁移中全屏遮罩：阻塞交互，明确告诉用户别关应用 -->
  <Teleport to="body">
    <div v-if="configMigrationBusy" class="omp-config-migrating-mask" role="status" aria-live="assertive">
      <div class="omp-config-migrating-card">
        <p class="title">{{ t('omp.configDirMigratingTitle') }}</p>
        <p class="hint">{{ configMigrationText }}</p>
        <div
          v-if="configMigrationPercent !== null"
          class="progress"
          role="progressbar"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-valuenow="configMigrationPercent"
        >
          <span :style="{ width: `${configMigrationPercent}%` }" />
        </div>
        <p class="hint">{{ t('omp.configDirMigratingHint') }}</p>
      </div>
    </div>
  </Teleport>
</template>

<style scoped lang="scss">
.omp-config-migrating-mask {
  position: fixed;
  inset: 0;
  z-index: 4000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: oklch(0.1 0.01 250 / 0.55);
}

.omp-config-migrating-card {
  min-width: 320px;
  max-width: 420px;
  padding: 24px 28px;
  border: 1px solid var(--glass-border);
  border-radius: $radius-lg;
  background: var(--bg-surface);
  box-shadow: 0 18px 48px oklch(0 0 0 / 0.35);
  text-align: center;

  .title {
    margin: 0 0 8px;
    font-size: $fs-md;
    color: var(--text-primary);
  }

  .hint {
    margin: 0;
    font-size: $fs-sm;
    line-height: 1.6;
    color: var(--text-secondary);
  }

  .progress {
    height: 6px;
    margin: 14px 0 10px;
    border-radius: $radius-full;
    background: var(--border-subtle);
    overflow: hidden;

    span {
      display: block;
      height: 100%;
      background: var(--accent);
      transition: width 0.3s ease;
    }
  }
}
</style>
