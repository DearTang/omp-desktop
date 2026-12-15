<script setup lang="ts">
/**
 * 远程控制设置与连接面板。
 *
 * 配置真身在 Rust（`app_data/remote.json`），与日志保留期同一套路：
 * 注册码属于凭据，不能落进 localStorage（应用会渲染不可信的工具输出）。
 * 本组件只做镜像与编辑，注册码留空即「保持原值」。
 *
 * 两把钥匙，界面上要分清：
 * - **注册码**（用户填）只在把本机登记到中转服务时用一次；
 * - **设备密钥**（relay 签发，本机持有）之后每次连接都自动使用。
 * 所以「设备密钥」这个旧标签现在对应的是注册码，界面上要改口。
 *
 * 状态与词条对齐 ZCode「移动端远程控制」的六态，见 i18n 的 `omp.remote.*`。
 */
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref } from 'vue'
import QRCode from 'qrcode'
import { useLocale } from '@/composables/useLocale'
import { MyAlert, MyButton, MyIcon, MyIconButton, MyToggle, confirmDialog, notify, toast } from '@/components/MyUI'
import { listenChannel } from '@/api/omp/bridge'
import {
  remoteRefresh,
  remoteResetEnrollment,
  remoteSetCode,
  remoteSetEnabled,
  remoteSetModelsSyncEnabled,
  remoteSetModelsSyncKey,
  remoteModelsPull,
  remoteModelsPush,
  remoteSetSessionSyncEnabled,
  remoteSetSessionSyncKey,
  remoteSnapshot,
  remoteUpdateConfig,
} from '@/api/omp/commands'
import type { RemoteCodeMode, RemotePhase, RemoteSnapshot } from '@/api/omp/types'
import { conflictOf, pullModels, pushModels } from '@/services/omp/model-sync'
import { compareVersions } from '@/services/omp/omp-version'
import { useOmpSessionSyncStore } from '@/stores/modules/omp-session-sync'
import { startSessionSyncLoop, stopSessionSyncLoop } from '@/services/omp/session-sync'
import { logError } from '@/services/logger'

defineOptions({ name: 'RemoteControlPanel' })

/** 会话同步弹窗按需加载：设置页本身就重，别把它的 chunk 再扩大。 */
const SessionSyncDialog = defineAsyncComponent(
  () => import('@/views/workbench/components/SessionSyncDialog.vue'),
)

const { t } = useLocale()

const snapshot = ref<RemoteSnapshot | null>(null)
const relayUrl = ref('')
/**
 * 注册码。Rust 侧原样回显用户填的值，所以这里**就是真身镜像**——
 * 直接编辑即可，不再有「留空保持不变」那套草稿语义。
 */
const secretDraft = ref('')
/** 注册码编号。明文回显，用户一眼能看出自己填的是哪一把码。 */
const enrollIdDraft = ref('')
/** 自定义验证码明文。同样直接编辑，回显即可核对。 */
const customCode = ref('')
/** 注册码是否以明文展示。默认隐藏，点眼睛图标才展开——肩窥/录屏场景下的常规做法。 */
const secretVisible = ref(false)
const qrDataUrl = ref('')
const busy = ref(false)
/** 用户改过地址输入框。置位后不再被 status 事件回填覆盖。 */
const relayUrlDirty = ref(false)
let unlisten: (() => void) | null = null
let unlistenLockout: (() => void) | null = null

const phase = computed<RemotePhase>(() => snapshot.value?.phase ?? 'idle')
const link = computed(() => snapshot.value?.link ?? null)
/**
 * 两端版本一致性。
 *
 * 桌面端版本来自构建期常量，远程端版本由它在握手时自报。两者不等意味着
 * 网页与桌面端的协议能力可能不同——最典型的是「网页新版、桌面旧版」：
 * 命令代理不存在，界面会挂上但每个按钮都超时。
 *
 * 只提示不阻断：桌面端这边能做的是告诉用户「该升级桌面端了」，
 * 是否继续由用户决定（他可能只是想看一眼会话）。
 */
const clientVersion = computed(() => snapshot.value?.clientVersion ?? '')
/** 桌面端自身版本（构建期常量）。放 script 里：模板中的全局常量会被 i18n 类型上下文吞掉 */
const appVersion = __APP_VERSION__
const versionMismatch = computed(() => {
  const client = clientVersion.value.trim()
  if (!client) return false
  return compareVersions(client, __APP_VERSION__) !== 0
})
/** 注册码已填（非空即视为已配，与后端 `missing_prerequisite` 同口径）。 */
const hasSecret = computed(() => (snapshot.value?.config.deviceSecret ?? '').trim().length > 0)
/** 是否已在本中转服务注册过（有设备密钥）。false = 下次连接会自动走注册流程。 */
const enrolled = computed(() => snapshot.value?.config.enrolled ?? false)
/** 当前房间的 6 位验证码。空 = 未启用二次确认。 */
const code = computed(() => snapshot.value?.code ?? '')
const codeMode = computed<RemoteCodeMode>(() => snapshot.value?.config.codeMode ?? 'auto')
/**
 * 验证码模式的本地草稿：切「自定义」但码还没填时先只展示输入框，
 * 不提交后端（立即提交会被「请先填写 6 位数字验证码」打回，输入框
 * 反而出不来）。提交成功后清；与 RemoteAccessDialog 同一套逻辑。
 */
const codeModeDraft = ref<RemoteCodeMode | null>(null)
const codeModeView = computed<RemoteCodeMode>(() => codeModeDraft.value ?? codeMode.value)

/** 未配齐时给出具体缺哪一项，而不是笼统的「开启失败」 */
const prerequisite = computed(() => {
  if (!relayUrl.value.trim()) return t('omp.remoteMissingUrl')
  if (!hasSecret.value && !secretDraft.value.trim()) return t('omp.remoteMissingSecret')
  return ''
})

/** 本机在中转服务里的登记状态 */
const enrollKey: Record<'yes' | 'no', string> = {
  yes: 'omp.remoteEnrolled',
  no: 'omp.remoteNotEnrolled',
}
const enrollText = computed(() => t(enrollKey[enrolled.value ? 'yes' : 'no']))

/**
 * 链接剩余有效时间。
 *
 * 必须有一个自��走动的 `now`。早先 computed 里直接 `Date.now()`，
 * 而 `Date.now()` 不是响应式源 —— computed 只在 snapshot 变化时重算，
 * 而 status 事件只在状态真的变了才发（会话表没变化时连 publish 都没有），
 * 于是这行字会一直停在「还剩 7 小时 59 分」，过了 8 小时也不会翻成「已过期」。
 * 30 秒一跳足够：这里要的是分钟级粒度，不是秒级倒计时。
 */
const now = ref(Date.now())
let expiryTimer: number | null = null

const linkExpiryText = computed(() => {
  const at = snapshot.value?.linkExpiresAt ?? 0
  if (!link.value || at <= 0) return ''
  const left = at - now.value
  if (left <= 0) return t('omp.remoteLinkExpired')
  const minutes = Math.ceil(left / 60_000)
  if (minutes < 60) return t('omp.remoteLinkExpiresIn', { minutes })
  const hours = Math.floor(minutes / 60)
  return t('omp.remoteLinkExpiresInHours', { hours, minutes: minutes % 60 })
})

const PHASE_KEY: Record<RemotePhase, string> = {
  idle: 'omp.remotePhaseIdle',
  starting: 'omp.remotePhaseStarting',
  running: 'omp.remotePhaseWaiting',
  connecting: 'omp.remotePhaseConnecting',
  active: 'omp.remotePhaseActive',
  error: 'omp.remotePhaseError',
}

const phaseText = computed(() => (snapshot.value?.message ? '' : t(PHASE_KEY[phase.value])))

/** 链接就绪后画二维码。每次链接变化都重画——刷新二维码换了密钥。 */
async function renderQr(url: string): Promise<void> {
  if (!url) {
    qrDataUrl.value = ''
    return
  }
  try {
    qrDataUrl.value = await QRCode.toDataURL(url, {
      width: 220,
      margin: 1,
      // 深色底浅色前景，与应用深色主题一致；纠错等级 M 够用且码更小
      color: { dark: '#111114', light: '#ffffff' },
    })
  } catch (error) {
    logError('remote', '生成二维码失败', { operation: 'qr_render', message: String(error) })
    qrDataUrl.value = ''
  }
}

function apply(next: RemoteSnapshot): void {
  snapshot.value = next
  // 地址以 Rust 为真值回填，但**不能盖掉用户正在敲的内容**：
  // `remote://status` 在活跃使用中相当频繁（会话标题一变就 publish 一次），
  // 无条件回填会把输入到一半的地址打回旧值，表现为「边打边自己变回去」。
  if (!relayUrlDirty.value) relayUrl.value = next.config.relayUrl
  secretDraft.value = next.config.deviceSecret
  enrollIdDraft.value = next.config.enrollId
  customCode.value = next.config.customCode
  void renderQr(next.link?.url ?? '')
}

async function load(): Promise<void> {
  try {
    apply(await remoteSnapshot())
  } catch (error) {
    logError('remote', '读取远程控制状态失败', { operation: 'status_read', message: String(error) })
  }
}

async function run(action: () => Promise<RemoteSnapshot>, successKey?: string): Promise<void> {
  if (busy.value) return
  busy.value = true
  try {
    apply(await action())
    if (successKey) toast(t(successKey))
  } catch (error) {
    // 失败归类在弹窗，toast 只给结果陈述（项目提示规范）
    toast(t('omp.remoteActionFailed', { error: error instanceof Error ? error.message : String(error) }), {
      type: 'warning',
    })
  } finally {
    busy.value = false
  }
}

/**
 * 失焦即存。地址 / 注册码 / 编号三项共用同一入口。
 *
 * 编号变更额外弹一次确认：换编号等于换到另一把注册码对应的配置组，
 * 之后拉到的、推上去的都是那一组的配置。注册码对用户是不可见的服务端概念，
 * 静默换组会让「我的供应商怎么少了」这类问题无从排查。
 */
function saveAndReset(): Promise<void> {
  return run(async () => {
    const nextEnrollId = enrollIdDraft.value.trim()
    const prevEnrollId = (snapshot.value?.config.enrollId ?? '').trim()
    if (nextEnrollId !== prevEnrollId) {
      const confirmed = await confirmDialog({
        title: t('omp.remoteEnrollSwitchTitle'),
        message: t('omp.remoteEnrollSwitchConfirm', {
          from: prevEnrollId || t('omp.remoteEnrollUnset'),
          to: nextEnrollId || t('omp.remoteEnrollUnset'),
        }),
        type: 'warning',
      })
      if (!confirmed) {
        // 放弃：把草稿拨回原值，否则界面显示的是没保存上去的新编号
        enrollIdDraft.value = prevEnrollId
        return snapshot.value as RemoteSnapshot
      }
    }
    const next = await saveConfig()
    onConfigSaved()
    return next
  })
}

function saveConfig(): Promise<RemoteSnapshot> {
  return remoteUpdateConfig({
    relayUrl: relayUrl.value,
    deviceSecret: secretDraft.value.trim(),
    // 编号空串就是「不指定」，与 Rust 的 None 语义一致（走兼容路径）
    enrollId: enrollIdDraft.value.trim(),
  })
}

/** 保存成功（或用户放弃）后重新交回服务端回填权，否则脏标记会一直挂着。 */
function onConfigSaved(): void {
  relayUrlDirty.value = false
}

/**
 * 重新登记会当场掐断正在用的房间：Rust 侧先销毁房间再重连，
 * 已连的手机立刻收到「链接已失效」。
 * 用户点它的意图只是「重新登记一下」，不是「把手机上的人踢掉」——
 * 按项目的提示规范，这是阻断性操作，要走居中确认框。
 */
async function confirmReenroll(): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.remoteReenrollTitle'),
    message: t('omp.remoteReenrollConfirm'),
    type: 'warning',
  })
  if (!confirmed) return
  await run(remoteResetEnrollment)
}

function toggle(enabled: boolean): Promise<RemoteSnapshot> {
  return remoteSetEnabled(enabled)
}

/**
 * 切换验证码方式。自定义码现在明文回显，所以没有「填了没填」的中间态：
 * 输入框有值就直接连同模式一起提交；被后端拒绝（弱口令）时保留输入让人改。
 */
function switchCodeMode(mode: RemoteCodeMode): void {
  const custom = mode === 'custom' ? customCode.value.trim() : ''
  if (mode === 'custom' && !custom) {
    // 没填码就切自定义，后端会拒「请先填写 6 位数字验证码」。
    // 这时只切界面，输入框立刻可用，用户填完失焦再真提交。
    codeModeDraft.value = 'custom'
    return
  }
  void run(() => remoteSetCode(mode, custom || undefined)).then(() => {
    if (snapshot.value?.config.codeMode === mode) codeModeDraft.value = null
  })
}

/**
 * 自定义码失焦即存。已经是自定义模式时不必再切一次模式，
 * 直接改码提交（Rust 侧 `set_code_mode` 同一入口）。
 */
function saveCustomCode(): void {
  const code = customCode.value.trim()
  if (!code || code === snapshot.value?.config.customCode) return
  void run(() => remoteSetCode('custom', code)).then(() => {
    if (snapshot.value?.config.codeMode === 'custom') codeModeDraft.value = null
  })
}

/** 链接有效期档位（天）。与 Rust 端 ROOM_TTL_DAY_OPTIONS 一致。 */
const TTL_OPTIONS = [1, 7, 15, 30]

function saveTtl(days: number): void {
  void run(() => remoteUpdateConfig({ roomTtlDays: days }))
}

function saveViewOnly(readOnly: boolean): void {
  void run(() => remoteUpdateConfig({ viewOnly: readOnly }))
}

/* ---------- 共享模型配置同步 ---------- */

/** 同步密钥输入框的本地草稿。失焦即存；已设置时留空表示「不变」。 */
const syncKeyDraft = ref('')
const syncKeyVisible = ref(false)
/** 同步进行中（拉取 / 推送各自置位，按钮据此禁用） */
const syncing = ref<'pull' | 'push' | null>(null)
/** 上次同步时间（毫秒；0 = 从未同步） */
const lastSyncAt = ref(0)

const modelsSyncEnabled = computed(() => snapshot.value?.config.modelsSyncEnabled ?? false)
const modelsSyncKeySet = computed(() => snapshot.value?.config.modelsSyncKeySet ?? false)

/**
 * 开启同步的一次性确认。
 *
 * 必须弹：这个开关会把供应商配置（含 API Key，加密后）推送到中转服务，
 * 凭据的存放位置从此多一处。静默开启等于替用户做了一个他不知道的安全决策。
 */
async function confirmEnableSync(): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.remoteModelsSyncEnableTitle'),
    message: t('omp.remoteModelsSyncEnableConfirm'),
    type: 'warning',
  })
  if (!confirmed) return
  await run(() => remoteSetModelsSyncEnabled(true), 'omp.remoteModelsSyncEnabledToast')
}

function toggleModelsSync(enabled: boolean): void {
  if (enabled) {
    void confirmEnableSync()
    return
  }
  void run(() => remoteSetModelsSyncEnabled(false))
}

/** 同步密钥失焦即存。留空 = 保持原值（与注册码同款语义）。 */
function saveSyncKey(): void {
  const key = syncKeyDraft.value.trim()
  if (!key) {
    syncKeyDraft.value = ''
    return
  }
  void run(() => remoteSetModelsSyncKey(key), 'omp.remoteModelsSyncKeySaved').then(() => {
    syncKeyDraft.value = ''
  })
}

/**
 * 拉取共享配置。先弹摘要确认——拉取会写本机 models.yml（凭据文件），
 * 且按 provider 段整体替换，本机在该 provider 下的手写键会被推送方那份覆盖。
 */
async function confirmPull(): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.remoteModelsSyncPullTitle'),
    message: t('omp.remoteModelsSyncPullConfirm'),
  })
  if (!confirmed) return
  syncing.value = 'pull'
  try {
    const report = await pullModels()
    lastSyncAt.value = report.updatedAt
    toast(t('omp.remoteModelsSyncPullDone', { n: report.imported }), { type: 'success' })
  } catch (error) {
    toast(t('omp.remoteModelsSyncFailed', { error: error instanceof Error ? error.message : String(error) }), {
      type: 'warning',
    })
  } finally {
    syncing.value = null
  }
}

/**
 * 推送本机配置。先弹确认（含 API Key、将覆盖全组共享配置），
 * 撞乐观锁时再弹一次覆盖确认——两次分别是「要不要推」和「要不要抹掉别人那份」。
 */
async function confirmPush(): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.remoteModelsSyncPushTitle'),
    message: t('omp.remoteModelsSyncPushConfirm'),
    type: 'warning',
  })
  if (!confirmed) return
  syncing.value = 'push'
  try {
    const report = await pushModels(false)
    const conflict = conflictOf(report)
    if (conflict) {
      const override = await confirmDialog({
        title: t('omp.remoteModelsSyncConflictTitle'),
        message: t('omp.remoteModelsSyncConflictConfirm', {
          revision: conflict.revision,
          device: conflict.updatedBy || t('omp.remoteModelsSyncUnknownDevice'),
          at: formatSyncTime(conflict.updatedAt),
        }),
        type: 'warning',
      })
      if (!override) return
      const forced = await pushModels(true)
      if (conflictOf(forced)) {
        toast(t('omp.remoteModelsSyncConflictAgain'), { type: 'warning' })
        return
      }
      lastSyncAt.value = forced.at
      toast(t('omp.remoteModelsSyncPushDone', { revision: forced.revision }), { type: 'success' })
      return
    }
    lastSyncAt.value = report.at
    toast(t('omp.remoteModelsSyncPushDone', { revision: report.revision }), { type: 'success' })
  } catch (error) {
    toast(t('omp.remoteModelsSyncFailed', { error: error instanceof Error ? error.message : String(error) }), {
      type: 'warning',
    })
  } finally {
    syncing.value = null
  }
}

/** 同步时间 → 可读文本。0 = 从未同步。 */
function formatSyncTime(at: number): string {
  if (!at) return t('omp.remoteModelsSyncNever')
  const date = new Date(at)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/* ---------- 会话同步 ---------- */

const sessionSyncTool = useOmpSessionSyncStore()
const sessionKeyDraft = ref('')
const sessionKeyVisible = ref(false)
/** 自动间隔的本地草稿。失焦即存，最小 5 分钟（服务层也钳了下限）。 */
const autoIntervalDraft = ref(sessionSyncTool.autoIntervalMinutes)

const sessionSyncEnabled = computed(() => snapshot.value?.config.sessionSyncEnabled ?? false)
const sessionSyncKeySet = computed(() => snapshot.value?.config.sessionSyncKeySet ?? false)

/**
 * 开启会话同步的一次性确认。
 *
 * 必须弹：这个开关会把**会话内容**（含你的全部对话与工具输出，加密后）
 * 推送到中转服务。它比模型配置更私密，静默开启等于替用户做了一个
 * 他不知道的安全决策。
 */
async function confirmEnableSessionSync(): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.sessionSyncEnableTitle'),
    message: t('omp.sessionSyncEnableConfirm'),
    type: 'warning',
  })
  if (!confirmed) return
  await run(() => remoteSetSessionSyncEnabled(true), 'omp.sessionSyncEnabledToast')
}

function toggleSessionSync(enabled: boolean): void {
  if (enabled) {
    void confirmEnableSessionSync()
    return
  }
  void run(() => remoteSetSessionSyncEnabled(false))
}

/** 会话同步密钥失焦即存。留空 = 保持原值。 */
function saveSessionKey(): void {
  const key = sessionKeyDraft.value.trim()
  if (!key) {
    sessionKeyDraft.value = ''
    return
  }
  void run(() => remoteSetSessionSyncKey(key), 'omp.sessionSyncKeySaved').then(() => {
    sessionKeyDraft.value = ''
  })
}

/** 自动同步开关：开启即拉起循环，关闭即停。 */
function toggleSessionAuto(enabled: boolean | string | number): void {
  const next = enabled === true
  sessionSyncTool.autoEnabled = next
  if (next) startSessionSyncLoop()
  else stopSessionSyncLoop()
}

/** 间隔失焦保存。下限 5 分钟由服务层兜住，这里同步钳一次以便界面回显正确值。 */
function saveAutoInterval(): void {
  const raw = Number(autoIntervalDraft.value)
  const next = Number.isFinite(raw) ? Math.max(5, Math.round(raw)) : 15
  autoIntervalDraft.value = next
  sessionSyncTool.autoIntervalMinutes = next
  if (sessionSyncTool.autoEnabled) startSessionSyncLoop()
}

/** 打开同步弹窗（与侧栏右键同一个组件，这里不带预选项目）。 */
const syncDialogOpen = ref(false)
function openSyncDialog(): void {
  syncDialogOpen.value = true
}

function copyLink(): void {
  const url = link.value?.url
  if (!url) return
  navigator.clipboard
    .writeText(url)
    .then(() => toast(t('omp.remoteLinkCopied')))
    .catch(() => toast(t('omp.remoteLinkCopyFailed'), { type: 'warning' }))
}

onMounted(async () => {
  await load()
  // 状态由 Rust 侧事件驱动：房间就绪、手机接入、连接失败都会推
  unlisten = await listenChannel('remote://status', (payload) => {
    apply(payload as unknown as RemoteSnapshot)
  })
  // 锁定是安全事件，必须弹出来让人知道「有人在试我的链接」
  unlistenLockout = await listenChannel('remote://lockout', (payload) => {
    const reason = String((payload as { reason?: unknown }).reason ?? '')
    // 按项目提示规范：需要用户关注但无需其做决定的异步事件 → 右上角通知
    notify({
      title: t('omp.remoteLockoutTitle'),
      message: reason || t('omp.remoteLockoutDefault'),
      type: 'warning',
    })
  })
  // 倒计时的钟。设置分区切走时组件会卸载，忘了清就是每进出一次留一个定时器
  if (expiryTimer !== null) clearInterval(expiryTimer)
  expiryTimer = window.setInterval(() => {
    now.value = Date.now()
  }, 30_000)
})

onUnmounted(() => {
  unlisten?.()
  unlistenLockout?.()
  if (expiryTimer !== null) {
    clearInterval(expiryTimer)
    expiryTimer = null
  }
})
</script>

<template>
  <div class="remote-panel">
    <section class="settings-block">
      <h3 class="block-title">{{ t('omp.remoteTitle') }}</h3>

      <!-- 字段说明一律收进标签右侧的 ? 图标：七段 .block-hint 段落会把面板
           顶到必须滚动，收进悬浮层后一屏装得下，说明也还在。 -->
      <div class="field-row">
        <span class="field-label">
          {{ t('omp.remoteRelayUrl') }}
          <el-tooltip :content="t('omp.remoteRelayUrlHint')" placement="top">
            <MyIconButton name="Guide" :label="t('omp.remoteHintLabel')" :box-size="20" :size="13" />
          </el-tooltip>
        </span>
        <div class="field-control">
          <el-input
            v-model="relayUrl"
            class="url-input"
            placeholder="wss://remote.example.com/ws"
            @input="relayUrlDirty = true"
            @blur="saveAndReset"
            @keyup.enter="saveAndReset"
          />
        </div>
      </div>

      <!-- 注册码与编号同一行：两者都是「这把码是谁」的一部分，
           拆两行只是把同一件事说两遍，还各占一条 120px 标签。 -->
      <div class="field-row">
        <span class="field-label">
          {{ t('omp.remoteDeviceSecret') }}
          <el-tooltip :content="`${t('omp.remoteSecretHint')} ${t('omp.remoteEnrollIdHint')}`" placement="top">
            <MyIconButton name="Guide" :label="t('omp.remoteHintLabel')" :box-size="20" :size="13" />
          </el-tooltip>
        </span>
        <div class="field-control">
          <el-input
            v-model="secretDraft"
            class="url-input"
            :type="secretVisible ? 'text' : 'password'"
            :placeholder="t('omp.remoteSecretPlaceholder')"
            @blur="saveAndReset"
            @keyup.enter="saveAndReset"
          >
            <template #suffix>
              <MyIconButton
                :name="secretVisible ? 'Hide' : 'View'"
                :label="secretVisible ? t('omp.remoteSecretHide') : t('omp.remoteSecretShow')"
                :active="secretVisible"
                :box-size="22"
                :size="14"
                @click="secretVisible = !secretVisible"
              />
            </template>
          </el-input>
          <el-input
            v-model="enrollIdDraft"
            class="id-input"
            placeholder="omp-1a2b3c4d"
            @blur="saveAndReset"
            @keyup.enter="saveAndReset"
          >
            <template #prepend>{{ t('omp.remoteEnrollIdShort') }}</template>
          </el-input>
        </div>
      </div>

      <div class="field-row">
        <span class="field-label">
          {{ t('omp.remoteEnrollment') }}
          <el-tooltip :content="t('omp.remoteEnrollmentHint')" placement="top">
            <MyIconButton name="Guide" :label="t('omp.remoteHintLabel')" :box-size="20" :size="13" />
          </el-tooltip>
        </span>
        <div class="field-control">
          <span class="enroll-state" :class="{ ok: enrolled }">{{ enrollText }}</span>
          <MyButton size="small" variant="secondary" outline :disabled="busy" @click="confirmReenroll">
            <MyIcon name="Refresh" />
            <span>{{ t('omp.remoteReenroll') }}</span>
          </MyButton>
        </div>
      </div>

      <!-- 验证码：模式 + 自定义码同一行。自定义码明文回显，不再藏「已设置」。 -->
      <div class="field-row">
        <span class="field-label">
          {{ t('omp.remoteCodeMode') }}
          <el-tooltip :content="`${t('omp.remoteCodeHint')} ${t('omp.remoteCustomCodeHint')}`" placement="top">
            <MyIconButton name="Guide" :label="t('omp.remoteHintLabel')" :box-size="20" :size="13" />
          </el-tooltip>
        </span>
        <div class="field-control">
          <el-radio-group
            :model-value="codeModeView"
            :disabled="busy"
            @update:model-value="(value: unknown) => switchCodeMode(value as RemoteCodeMode)"
          >
            <el-radio value="auto">{{ t('omp.remoteCodeModeAuto') }}</el-radio>
            <el-radio value="custom">{{ t('omp.remoteCodeModeCustom') }}</el-radio>
          </el-radio-group>
          <el-input
            v-if="codeModeView === 'custom'"
            v-model="customCode"
            maxlength="6"
            class="code-input"
            placeholder="246813"
            @blur="saveCustomCode"
            @keyup.enter="saveCustomCode"
          />
        </div>
      </div>

      <!-- 有效期 / 只读 / 启用：三个小控件挤一行。它们都是「建房间时按什么算」，
           各自单开一行的话纵向至少多占三格，而一屏要留给二维码区。 -->
      <div class="field-row">
        <span class="field-label">
          {{ t('omp.remoteRoomOptions') }}
          <el-tooltip
            :content="`${t('omp.remoteLinkTtlHint')} ${t('omp.remoteViewOnlyHint')} ${t('omp.remoteSinglePageNote')}`"
            placement="top"
          >
            <MyIconButton name="Guide" :label="t('omp.remoteHintLabel')" :box-size="20" :size="13" />
          </el-tooltip>
        </span>
        <div class="field-control">
          <el-select
            :model-value="snapshot?.config.roomTtlDays ?? 30"
            :disabled="busy"
            class="ttl-select"
            @change="(value: unknown) => saveTtl(Number(value))"
          >
            <el-option
              v-for="days in TTL_OPTIONS"
              :key="days"
              :value="days"
              :label="t('omp.remoteLinkTtlOption', { days })"
            />
          </el-select>
          <span class="inline-label">{{ t('omp.remoteViewOnly') }}</span>
          <MyToggle
            :model-value="snapshot?.config.viewOnly ?? true"
            :disabled="busy"
            @update:model-value="(value) => saveViewOnly(value === true)"
          />
          <span class="inline-label">{{ t('omp.remoteEnabled') }}</span>
          <MyToggle
            :model-value="snapshot?.config.enabled ?? false"
            :disabled="busy || Boolean(prerequisite)"
            @update:model-value="(value) => run(() => toggle(value === true))"
          />
        </div>
      </div>

      <p v-if="prerequisite" class="block-hint warn">{{ prerequisite }}</p>
    </section>

    <!-- 模型配置同步：多台电脑共用一套供应商配置。默认关，开启前有一次确认 -->
    <section v-if="snapshot?.config.enabled" class="settings-block">
      <h3 class="block-title">{{ t('omp.remoteModelsSyncTitle') }}</h3>

      <div class="field-row">
        <span class="field-label">
          {{ t('omp.remoteModelsSyncEnabled') }}
          <el-tooltip :content="t('omp.remoteModelsSyncHint')" placement="top">
            <MyIconButton name="Guide" :label="t('omp.remoteHintLabel')" :box-size="20" :size="13" />
          </el-tooltip>
        </span>
        <div class="field-control">
          <MyToggle
            class="models-sync-toggle"
            :model-value="modelsSyncEnabled"
            :disabled="busy"
            @update:model-value="(value) => toggleModelsSync(value === true)"
          />
        </div>
      </div>

      <template v-if="modelsSyncEnabled">
        <!-- 同步密钥：口令本身，Rust 侧不回显，留空即「保持原值」 -->
        <div class="field-row">
          <span class="field-label">
            {{ t('omp.remoteModelsSyncKey') }}
            <el-tooltip :content="t('omp.remoteModelsSyncKeyHint')" placement="top">
              <MyIconButton name="Guide" :label="t('omp.remoteHintLabel')" :box-size="20" :size="13" />
            </el-tooltip>
          </span>
          <div class="field-control">
            <el-input
              v-model="syncKeyDraft"
              class="url-input sync-key-input"
              :type="syncKeyVisible ? 'text' : 'password'"
              :placeholder="
                modelsSyncKeySet ? t('omp.remoteModelsSyncKeySet') : t('omp.remoteModelsSyncKeyPlaceholder')
              "
              @blur="saveSyncKey"
              @keyup.enter="saveSyncKey"
            >
              <template #suffix>
                <MyIconButton
                  :name="syncKeyVisible ? 'Hide' : 'View'"
                  :label="syncKeyVisible ? t('omp.remoteSecretHide') : t('omp.remoteSecretShow')"
                  :active="syncKeyVisible"
                  :box-size="22"
                  :size="14"
                  @click="syncKeyVisible = !syncKeyVisible"
                />
              </template>
            </el-input>
          </div>
        </div>

        <!-- 上次同步时间 + 两个按钮。分开而不是一个「同步」：
             拉取写本机、推送覆盖全组，两者的确认内容不同 -->
        <div class="field-row">
          <span class="field-label">{{ t('omp.remoteModelsSyncLast') }}</span>
          <div class="field-control">
            <span class="enroll-state">{{ formatSyncTime(lastSyncAt) }}</span>
            <MyButton size="small" variant="secondary" outline :disabled="syncing !== null" @click="confirmPull">
              <MyIcon name="Download" />
              <span>{{ syncing === 'pull' ? t('omp.remoteModelsSyncPulling') : t('omp.remoteModelsSyncPull') }}</span>
            </MyButton>
            <MyButton size="small" variant="secondary" outline :disabled="syncing !== null" @click="confirmPush">
              <MyIcon name="Upload" />
              <span>{{ syncing === 'push' ? t('omp.remoteModelsSyncPushing') : t('omp.remoteModelsSyncPush') }}</span>
            </MyButton>
          </div>
        </div>

        <p class="block-hint">{{ t('omp.remoteModelsSyncNote') }}</p>
      </template>
    </section>

    <!-- 会话同步：把会话归档推到远端，供另一台电脑拉取。默认关 -->
    <section v-if="snapshot?.config.enabled" class="settings-block">
      <h3 class="block-title">{{ t('omp.sessionSyncSettingsTitle') }}</h3>

      <div class="field-row">
        <span class="field-label">
          {{ t('omp.sessionSyncEnabled') }}
          <el-tooltip :content="t('omp.sessionSyncHint')" placement="top">
            <MyIconButton name="Guide" :label="t('omp.remoteHintLabel')" :box-size="20" :size="13" />
          </el-tooltip>
        </span>
        <div class="field-control">
          <MyToggle
            :model-value="sessionSyncEnabled"
            :disabled="busy"
            @update:model-value="(value) => toggleSessionSync(value === true)"
          />
        </div>
      </div>

      <template v-if="sessionSyncEnabled">
        <!-- 会话同步密钥：与模型同步分开，两组数据各自一套密钥 -->
        <div class="field-row">
          <span class="field-label">
            {{ t('omp.sessionSyncKey') }}
            <el-tooltip :content="t('omp.sessionSyncKeyHint')" placement="top">
              <MyIconButton name="Guide" :label="t('omp.remoteHintLabel')" :box-size="20" :size="13" />
            </el-tooltip>
          </span>
          <div class="field-control">
            <el-input
              v-model="sessionKeyDraft"
              class="url-input sync-key-input"
              :type="sessionKeyVisible ? 'text' : 'password'"
              :placeholder="
                sessionSyncKeySet ? t('omp.sessionSyncKeySet') : t('omp.sessionSyncKeyPlaceholder')
              "
              @blur="saveSessionKey"
              @keyup.enter="saveSessionKey"
            >
              <template #suffix>
                <MyIconButton
                  :name="sessionKeyVisible ? 'Hide' : 'View'"
                  :label="sessionKeyVisible ? t('omp.remoteSecretHide') : t('omp.remoteSecretShow')"
                  :active="sessionKeyVisible"
                  :box-size="22"
                  :size="14"
                  @click="sessionKeyVisible = !sessionKeyVisible"
                />
              </template>
            </el-input>
          </div>
        </div>

        <!-- 自动同步：按间隔扫描参与同步的项目，把不在运行的会话推上去 -->
        <div class="field-row">
          <span class="field-label">
            {{ t('omp.sessionSyncAuto') }}
            <el-tooltip :content="t('omp.sessionSyncAutoHint')" placement="top">
              <MyIconButton name="Guide" :label="t('omp.remoteHintLabel')" :box-size="20" :size="13" />
            </el-tooltip>
          </span>
          <div class="field-control">
            <MyToggle
              :model-value="sessionSyncTool.autoEnabled"
              :disabled="busy"
              @update:model-value="toggleSessionAuto"
            />
            <el-input
              v-model.number="autoIntervalDraft"
              class="interval-input"
              type="number"
              :min="5"
              :disabled="!sessionSyncTool.autoEnabled"
              @blur="saveAutoInterval"
            />
            <span class="enroll-state">{{ t('omp.sessionSyncMinutes') }}</span>
          </div>
        </div>

        <div class="field-row">
          <span class="field-label">{{ t('omp.sessionSyncAction') }}</span>
          <div class="field-control">
            <MyButton size="small" variant="secondary" outline :disabled="busy" @click="openSyncDialog">
              <MyIcon name="Upload" />
              <span>{{ t('omp.sessionSyncOpen') }}</span>
            </MyButton>
          </div>
        </div>

        <p class="block-hint">{{ t('omp.sessionSyncNote') }}</p>
      </template>
    </section>

    <section v-if="snapshot?.config.enabled" class="settings-block">
      <div class="status-row">
        <span class="status-dot" :class="phase" />
        <span class="status-text">{{ phaseText || t('omp.remotePhaseError') }}</span>
        <span v-if="link" class="status-tag">{{ link.key ? (snapshot?.viewOnly ? t('omp.remoteTagView') : t('omp.remoteTagControl')) : '' }}</span>
      </div>

      <p v-if="snapshot?.message" class="block-hint warn">{{ snapshot.message }}</p>

      <!--
        版本一致性：远程端（网页）与桌面端版本不同时提示。
        用 MyAlert 而不是普通提示文字——它与桌面端「关于」里的版本提示同一套
        视觉语言，用户在两处看到的是同一种东西。
      -->
      <MyAlert v-if="versionMismatch" tone="warning" compact class="version-alert">
        {{ t('omp.remoteVersionMismatch', { client: clientVersion, desktop: appVersion }) }}
      </MyAlert>

      <div v-if="link" class="link-box">
        <div class="link-main">
          <img v-if="qrDataUrl" :src="qrDataUrl" class="qr" :alt="t('omp.remoteQrAlt')" />
          <!-- 二维码右侧一栏：验证码、链接、按钮组全塞进来，省三截纵向空间 -->
          <div class="link-side">
            <div v-if="code" class="code-box">
              <span class="code-label">{{ t('omp.remoteCodeLabel') }}</span>
              <span class="code-value">{{ code }}</span>
              <span v-if="linkExpiryText" class="code-hint">{{ linkExpiryText }}</span>
            </div>
            <p class="link-text">{{ link.url }}</p>
            <p class="code-hint">{{ t('omp.remoteCodePanelHint') }}</p>
            <div class="actions">
              <MyButton size="small" variant="secondary" outline @click="copyLink">
                <MyIcon name="CopyDocument" />
                <span>{{ t('omp.remoteCopyLink') }}</span>
              </MyButton>
              <MyButton size="small" variant="secondary" outline @click="run(remoteRefresh)">
                <MyIcon name="Refresh" />
                <span>{{ t('omp.remoteRefresh') }}</span>
              </MyButton>
            </div>
          </div>
        </div>
      </div>

      <!-- 房间还在建：没有按钮可点，启停由上面的总开关负责 -->
      <div v-else class="link-box">
        <p class="block-hint">{{ t('omp.remoteLinkPending') }}</p>
      </div>
    </section>

    <!-- 会话同步面板：与侧栏右键「同步到远程」打开的是同一个组件 -->
    <SessionSyncDialog v-if="syncDialogOpen" v-model="syncDialogOpen" />
  </div>
</template>

<style scoped lang="scss">
.remote-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.url-input {
  width: 300px;
}

/* 编号跟在注册码右侧同一行（prepend 是「编号」两字，本身就是标签的一部分） */
.id-input {
  width: 180px;
}

.enroll-state {
  color: var(--text-tertiary);
  font-size: $fs-sm;

  /* 已注册是好事：用成功色区分，让「填了注册码但没注册上」一眼能看出来 */
  &.ok {
    color: var(--success);
  }
}

.code-input {
  width: 132px;
  /* 验证码是照着敲的，等宽 + 宽字距才不会看错位 */
  font-family: $font-mono;
  letter-spacing: 4px;
}

/* 挤在同一行的小开关的文字标签 */
.inline-label {
  color: var(--text-secondary);
  font-size: $fs-sm;
}

/* 面板上的验证码：这是用户在手机上要照着敲的那串，必须一眼看到 */
.code-box {
  display: flex;
  align-items: baseline;
  gap: $space-2;
}

.code-label {
  color: var(--text-secondary);
  font-size: $fs-xs;
}

.code-value {
  color: var(--text-primary);
  font-family: $font-mono;
  font-size: 28px;
  font-weight: 600;
  line-height: 1.1;
  letter-spacing: 8px;
}

.code-hint {
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.status-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-bottom: $space-2;
}

.status-dot {
  width: 8px;
  height: 8px;
  border-radius: $radius-full;
  background: var(--text-disabled);

  &.running,
  &.active {
    background: var(--success);
  }

  &.connecting,
  &.starting {
    background: var(--accent);
  }

  &.error {
    background: var(--danger);
  }
}

.status-text {
  flex: 1;
  font-size: $fs-sm;
}

.status-tag {
  padding: 1px $space-2;
  border-radius: $radius-full;
  background: var(--bg-overlay);
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.link-box {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: $space-2;
}

/* 二维码与右栏并排：右栏吃掉剩余宽度，整体高度只剩二维码一格 */
.link-main {
  display: flex;
  gap: $space-4;
  align-items: stretch;
  width: 100%;
}

/* 二维码缩到 168：面板要先装得下字段区，码在手机上扫得到的余量很大 */
.qr {
  flex-shrink: 0;
  width: 168px;
  height: 168px;
  border-radius: $radius-md;
  background: #fff;
}

.link-side {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.link-text {
  margin: 0;
  color: var(--text-tertiary);
  font-family: $font-mono;
  font-size: $fs-xs;
  word-break: break-all;
}

.actions {
  display: flex;
  gap: $space-2;
}

.block-hint.warn {
  color: var(--warning);
}

/* 有效期下拉、验证码输入与地址输入框同宽：字段右缘对齐 */
.ttl-select {
  width: 110px;
}
</style>
