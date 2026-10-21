/**
 * omp 健康检查：安装状态 + 最新版本比对。
 *
 * 状态机：unknown → checking → missing / outdated / latest / error，
 * 供设置页「OMP 环境」面板与启动提示共用同一份单例状态（避免重复起进程与重复联网）。
 */
import { computed, ref } from 'vue'
import { confirmDialog, toast } from '@/components/MyUI'
import { i18n } from '@/languages'
import { checkOmpInstall, getOmpInfo, openExternalUrl, updateOmp } from '@/api/omp/commands'
import { isTauriRuntime } from '@/api/omp/bridge'
import type { OmpInstallChannel, OmpPlatform } from '@/config/ompInstall'
import { OMP_DOC_URL, guidesForPlatform, installCommandOf, resolveGuide } from '@/config/ompInstall'
import { fetchLatestOmpVersion, isVersionOutdated } from '@/services/omp/omp-version'

export type OmpHealthStatus = 'unknown' | 'checking' | 'missing' | 'outdated' | 'latest' | 'error'

/** 两次真实检测之间的最小间隔（毫秒），避免设置页与启动提示重复请求 */
const CHECK_THROTTLE = 30 * 1000

const installed = ref(false)
const current = ref('')
const latest = ref('')
const latestSource = ref('')
/** 上游（GitHub）已发布、但当前安装渠道尚未收录的版本；不领先时为空 */
const upstream = ref('')
const binPath = ref('')
const configDir = ref('')
const channel = ref<OmpInstallChannel>('unknown')
const platform = ref<OmpPlatform>('windows')
const error = ref('')
/** 当前 error 是否可通过 check(true) 重试；确认未安装不算错误 */
const retryable = ref(false)
const checking = ref(false)
const checkedAt = ref(0)
/** 在飞检测期间收到的强制复检请求：本次结束后补跑一次 */
let pendingForce = false

/** 静默更新过程状态：updating 期间禁用按钮，输出与错误留给面板展示 */
const updating = ref(false)
const updateOutput = ref('')
const updateError = ref('')

/** 用户在面板上手动切换的渠道（留空 = 跟随检测结果） */
const manualChannel = ref<OmpInstallChannel | ''>('')

const preview = !isTauriRuntime()

const status = computed<OmpHealthStatus>(() => {
  if (checking.value) return 'checking'
  if (!checkedAt.value) return 'unknown'
  if (error.value) return 'error'
  if (!installed.value) return 'missing'
  if (!latest.value) return 'error'
  return isVersionOutdated(current.value, latest.value) ? 'outdated' : 'latest'
})

const availableGuides = computed(() => guidesForPlatform(platform.value))

const activeChannel = computed<OmpInstallChannel>(() => {
  const picked = manualChannel.value || channel.value
  return availableGuides.value.some((guide) => guide.channel === picked) ? picked : 'script'
})

const activeGuide = computed(() => resolveGuide(activeChannel.value, platform.value))

const installCommand = computed(() => installCommandOf(activeGuide.value, platform.value))
const updateCommand = computed(() => activeGuide.value.update)

function translate(key: string, named?: Record<string, unknown>): string {
  return i18n.global.t(key, named ?? {})
}

/** 版本号来自远端（npm/GitHub），展示前做一次字符集白名单；缺字段按「取不到」处理而非抛错 */
function sanitizeVersion(value: string | undefined): string {
  const trimmed = (value ?? '').trim()
  return /^[0-9][0-9A-Za-z.+-]{0,31}$/.test(trimmed) ? trimmed : ''
}

/**
 * 只有「未定位到可执行文件」且原因明确是找不到命令时才算 missing。
 * 已找到路径却无法执行、权限拒绝、IPC 失败等都属于检测错误，不能诱导用户重新安装。
 */
function isConfirmedMissing(path: string, detail: string): boolean {
  if (path.trim()) return false
  const reason = detail.trim()
  if (!reason) return true
  return /not found|cannot find|not recognized|no such file|enoent|找不到|未找到|不是内部或外部命令|不是可执行/i.test(reason)
}

async function check(force = false): Promise<void> {
  if (checking.value) {
    // 已有在飞请求：force 的调用方（update() 收尾的强制复检）不能被静默吞掉，
    // 否则刚更新完 omp 就等着一次「已经检测过了」的旧结论。记下待补跑。
    if (force) pendingForce = true
    return
  }
  if (!force && checkedAt.value && Date.now() - checkedAt.value < CHECK_THROTTLE && status.value !== 'unknown') {
    return
  }
  checking.value = true
  error.value = ''
  retryable.value = false
  try {
    const [installState, info] = await Promise.all([
      checkOmpInstall(),
      getOmpInfo().catch(() => null),
    ])
    installed.value = installState.installed
    current.value = installState.version
    binPath.value = installState.path
    channel.value = installState.channel || 'unknown'
    platform.value = installState.platform || platform.value
    configDir.value = info?.configDir ?? ''

    if (installState.installed) {
      // 版本天花板按渠道取：npm / bun 装的那份只能升到 npm registry 上的版本，
      // 拿 GitHub 的版本判它「过期」会造出永远升不上的更新提示。
      // registry / 平台 / 架构一并下发：检查必须与用户 npm 实际安装同源，且天花板
      // 要与原生二进制包版本对齐（主包先行、二进制未跟上时，装到的 omp 必坏）。
      const result = await fetchLatestOmpVersion(installState.channel || 'unknown', {
        registry: installState.npmRegistry,
        platform: installState.platform,
        arch: installState.arch,
      })
      latest.value = sanitizeVersion(result.latest)
      latestSource.value = result.source
      upstream.value = sanitizeVersion(result.upstream)
      if (!latest.value) {
        error.value = translate('omp.updateCheckFailed')
        retryable.value = true
      }
    } else {
      latest.value = ''
      latestSource.value = ''
      upstream.value = ''
      if (isConfirmedMissing(installState.path, installState.error)) {
        error.value = ''
      } else {
        error.value = installState.error || translate('omp.detectFail')
        retryable.value = true
      }
    }
  } catch (cause) {
    // 抛错只说明本次检测失败，并不证明 omp 已卸载；保留上次已知的 installed 值。
    error.value = cause instanceof Error ? cause.message : String(cause ?? '') || translate('omp.detectFail')
    retryable.value = true
  } finally {
    checkedAt.value = Date.now()
    checking.value = false
    // 在飞期间攒下了强制复检：补跑一次，否则那次请求的等待方永远等不到结果
    if (pendingForce) {
      pendingForce = false
      void check(true)
    }
  }
}

/** 取输出首行作为错误摘要（npm/bun 报错通常在第一行） */
function firstLine(text: string): string {
  const line = text.split('\n').map((item) => item.trim()).find(Boolean) ?? ''
  return line.length > 160 ? `${line.slice(0, 160)}…` : line
}

/**
 * 后台静默更新：按当前渠道交给 Rust 隐藏窗口执行，不打开终端；
 * 完成后自动重新检测（版本 + 最新版），并按「命令是否真的换掉了版本」如实提示。
 *
 * 顺序上先重新检测、再下结论：解释「为什么没升上去」要用刚查到的渠道天花板与上游
 * 版本，用更新前的旧快照只会让用户更困惑 —— 他刚被告知有更新，点完却什么都没发生。
 */
async function update(): Promise<void> {
  if (updating.value) return
  updating.value = true
  updateOutput.value = ''
  updateError.value = ''
  let result: Awaited<ReturnType<typeof updateOmp>> | null = null
  let failed = false
  try {
    // 钉住检查时验证过二进制对齐的版本安装，而不是 @latest：检查与安装之间
    // registry 内容可能漂移（镜像同步窗口），@latest 会把未验证的版本装进来
    result = await updateOmp(activeChannel.value, latest.value)
    updateOutput.value = result.output
    if (!result.ok) {
      failed = true
      updateError.value = result.error || firstLine(result.output) || translate('omp.updateFailedShort')
    }
  } catch (cause) {
    failed = true
    updateError.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    updating.value = false
    await check(true)
  }

  if (failed || !result) {
    toast(translate('omp.updateFailed', { error: updateError.value }), { type: 'error' })
    return
  }

  const after = sanitizeVersion(result.versionAfter)
  if (after && after !== result.versionBefore) {
    current.value = after
    toast(translate('omp.updateSuccess', { version: after }), { type: 'success' })
  } else if (!after) {
    // 版本读不出来 ≠ 已是最新：这是检测失败，不能拿「无需更新」把失败说成成功
    toast(translate('omp.updateVersionUnknown', { command: result.command }), { type: 'warning' })
  } else if (upstream.value) {
    // 上游已发布更高版本，但本渠道的仓库还没同步到 —— 这才是「点更新没反应」的
    // 真实原因，重试多少次都一样，得让用户看见而不是反复空转。
    toast(
      translate('omp.updateChannelBehind', {
        command: result.command,
        version: after,
        upstream: upstream.value,
      }),
      { type: 'warning' },
    )
  } else {
    // 命令退出码 0、版本却没动。已排除「上游领先」后仍发生，多半是更新器没管到当前
    // 这份安装（PATH 上有第二份 omp、或渠道识别错）。此前一律提示「改换更新渠道」，
    // 可界面上根本没有渠道可改，纯属误导。
    toast(translate('omp.updateNoVersionChange', { command: result.command, version: after }), {
      type: 'warning',
    })
  }
}

/** omp CLI 更新卡片的忽略状态（仅本会话：下次启动仍会提示） */
const noticeDismissed = ref(false)

function dismissNotice(): void {
  noticeDismissed.value = true
}

/** 启动检测：未安装弹窗引导（打开 omp.sh）；有更新交给左下角更新卡片（AppUpdateNotice） */
let noticed = false
async function ensureNotified(): Promise<void> {
  if (noticed || preview) return
  await check()
  noticed = true
  if (status.value === 'missing') {
    const confirmed = await confirmDialog({
      message: translate('omp.notInstalledMessage'),
      title: translate('omp.notInstalledTitle'),
      type: 'warning',
      confirmButtonText: translate('omp.notInstalledOpenDoc'),
      cancelButtonText: translate('omp.later'),
    })
    if (confirmed) {
      try {
        await openExternalUrl(OMP_DOC_URL)
      } catch {
        // 浏览器打不开时无兜底可做
      }
    }
  }
}

export function useOmpHealth() {
  return {
    status,
    checking,
    installed,
    current,
    latest,
    latestSource,
    upstream,
    path: binPath,
    configDir,
    channel,
    activeChannel,
    platform,
    error,
    retryable,
    checkedAt,
    preview,
    updating,
    updateOutput,
    updateError,
    availableGuides,
    activeGuide,
    installCommand,
    updateCommand,
    manualChannel,
    noticeDismissed,
    check,
    update,
    dismissNotice,
    ensureNotified,
  }
}
