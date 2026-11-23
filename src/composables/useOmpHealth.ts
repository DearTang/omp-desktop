/**
 * omp 健康检查：安装状态 + 最新版本比对。
 *
 * 状态机：unknown → checking → missing / outdated / latest / error，
 * 供设置页「OMP 环境」面板与启动提示共用同一份单例状态（避免重复起进程与重复联网）。
 */
import { computed, ref } from 'vue'
import { toast } from '@/components/MyUI'
import { i18n } from '@/languages'
import { checkOmpInstall, getOmpInfo, installOmp, updateOmp } from '@/api/omp/commands'
import { isTauriRuntime } from '@/api/omp/bridge'
import type { OmpInstallChannel, OmpPlatform } from '@/config/ompInstall'
import { guidesForPlatform, installCommandOf, resolveGuide } from '@/config/ompInstall'
import { fetchLatestOmpVersion, isVersionOutdated } from '@/services/omp/omp-version'

export type OmpHealthStatus =
  | 'unknown'
  | 'checking'
  | 'missing'
  | 'broken'
  /** 第三方管理器托管更新（如 Tern 把自己装的 omp 放进 PATH 首位）：桌面端的
   *  更新命令对这份安装一律无效，界面只引导用户去那个管理器里升级 */
  | 'managed'
  | 'outdated'
  | 'latest'
  | 'error'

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
/** 已定位到 omp 但 --version 起不来（如 bun 过旧）：broken 状态的诊断原文 */
const runtimeError = ref('')
/** omp 实际使用的那份 bun 的来源：npm_global / standalone / unknown */
const bunSource = ref('unknown')
/** 这份 omp 的更新由谁托管：空 = 桌面端自己的渠道；非空 = 第三方管理器名（Tern…） */
const managedBy = ref('')

/**
 * broken 状态的诊断文案：把 omp 的原始英文报错翻成可读的中文。
 *
 * 典型原文是 `Bun runtime must be >= 1.3.14 (found v1.3.13). Please upgrade: bun upgrade`
 * ——npm 渠道的 omp 依赖系统 bun，而 bun 版本低于 engines 要求时 omp 自检退出。
 * 「关于」面板与安装引导框共用这一份翻译：同一类信息只有一种呈现。
 */
const BUN_GATE = /Bun runtime must be >= ([\w.]+).*?found v?([\w.]+)/

/** 诊断文案（已翻译）；无法识别时回落到原始报错 */
const diagnosis = computed(() => {
  const raw = runtimeError.value
  const hit = raw.match(BUN_GATE)
  if (hit) return translate('omp.installGuideBunLow', { required: hit[1], found: hit[2] })
  return raw
})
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
  if (!installed.value) return runtimeError.value ? 'broken' : 'missing'
  // 托管优先于 outdated/latest：有更新也升不了，显示成「有更新」只会诱导用户
  // 点一个注定无效的按钮
  if (managedBy.value) return 'managed'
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
    bunSource.value = installState.bunSource || 'unknown'
    managedBy.value = installState.managedBy || ''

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
      runtimeError.value = installState.runtimeError || ''
      if (runtimeError.value) {
        // 已定位到可执行文件却起不来（bun 过旧 / 安装损坏）：这是「装坏了」，
        // 交给修复引导；不当成检测失败，也不能诱导用户重新安装掩盖原因。
        error.value = ''
      } else if (isConfirmedMissing(installState.path, installState.error)) {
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
  // 托管安装：桌面端的渠道命令对这份 omp 一律无效（Rust 侧同样会拒绝），
  // 不空跑一次命令再让人重试 —— 直接说清「去 X 里升」。
  // 这里的判定是保险：正常路径下托管时 status 已是 managed，按钮根本不出现。
  if (managedBy.value) {
    toast(translate('omp.updateManagedBy', { manager: managedBy.value }), { type: 'warning' })
    return
  }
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

/** 一键安装/修复的过程状态：与更新通道分开（两者的输出与错误文案不同） */
const installing = ref(false)
const installOutput = ref('')
const installError = ref('')

function dismissNotice(): void {
  noticeDismissed.value = true
}

/** 安装 / 修复引导对话框的显隐：启动检测与会话失败兜底共用一个入口（一种信息一个位置） */
const guideVisible = ref(false)

function openGuide(): void {
  guideVisible.value = true
}

function closeGuide(): void {
  guideVisible.value = false
}

/**
 * 安装结果卡片的「已处理」标记：成功后常驻到用户点「稍后再说」，之后不再自动弹出
 * （成功也不自动收起——已开的会话仍跑旧 omp 进程，卡片要把状态与重启按钮留在眼前）
 */
const installNoticeHandled = ref(false)

function dismissInstallNotice(): void {
  installNoticeHandled.value = true
}

/**
 * 本次会话是否刚跑完一次成功的安装 / 修复（一次性标志）。
 *
 * 不能拿 `installed` 代替：启动健康检测就会把它置 true，已装用户每次开应用都会
 * 误弹「已安装、请重启」卡片。只有 install() 真跑完并成功才置位，开始下一次安装
 * 时清零。
 */
const installSucceeded = ref(false)

/** 启动检测：未安装 / 装了起不来弹安装引导对话框；有更新交给左下角更新卡片（AppUpdateNotice） */
let noticed = false
/** 在飞的启动检测：并发调用共享同一次结果（见 ensureNotified 内注释） */
let notifying: Promise<void> | null = null
function ensureNotified(): Promise<void> {
  if (noticed || preview) return Promise.resolve()
  // 并发调用共享在飞的那一次：旧版每次都各自 await check()，而 check() 在
  // checking 期间立即返回——第二次调用（自更新链）等到的 status 停在
  // 'checking'，shouldAutoInstallOmp 永不成立，真有新版本的那次启动静默跳过。
  if (!notifying) {
    notifying = (async () => {
      await check()
      noticed = true
      if (status.value === 'missing' || status.value === 'broken') {
        openGuide()
      }
    })().finally(() => {
      notifying = null
    })
  }
  return notifying
}

/**
 * 一键安装 / 修复：交给 Rust 白名单执行官方脚本（install 走 omp.sh；repair 按
 * bun 的来源先升 bun 再跑 omp.sh，治「npm 装了但系统 bun 过旧」）。返回结果供
 * 引导框展示。
 *
 * Rust 侧动手前先做网络连通性预检（按设置里的代理选路）：三个探测目标全不通时
 * 直接以 errorKind=network 失败，不再空跑数分钟的重试链。
 *
 * 与 update 分开状态：两条通道的进度与错误文案不同（安装的失败原因在引导框里
 * 展示，更新的在设置面板里），共用一个 updating 会互相覆盖对方的输出。
 */
async function install(mode: 'install' | 'repair') {
  // 并发时明确拒绝并说明原因：静默返回 null 会让调用方以为「点了没反应」
  if (installing.value) {
    installError.value = translate('omp.installBusy')
    return null
  }
  installing.value = true
  installOutput.value = ''
  installError.value = ''
  // 安装一开始就把引导对话框收起来：进度改由左下角常驻卡片（OmpInstallNotice）
  // 展示。留着对话框的话，用户点一下其他位置它就消失（dismissable），
  // 而安装要跑约 1 分钟，界面没了就完全不知道后台还在不在动。
  installNoticeHandled.value = false
  installSucceeded.value = false
  closeGuide()
  try {
    const result = await installOmp(mode)
    installSucceeded.value = result.ok
    installOutput.value = result.output
    if (!result.ok) {
      // 预检判定的网络不通：给「去设置里配代理」的明确指引，而不是把退出码
      // 甩给用户——否则他只会反复重试同一个必败动作（2026-10-29 用户实测反馈）
      if (result.errorKind === 'network') {
        installError.value = translate('omp.installNetworkFailed')
      } else {
        installError.value = result.error || firstLine(result.output) || translate('omp.installFailedShort')
      }
    }
    return result
  } catch (cause) {
    installError.value = cause instanceof Error ? cause.message : String(cause)
    return null
  } finally {
    installing.value = false
    await check(true)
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
    runtimeError,
    diagnosis,
    bunSource,
    managedBy,
    retryable,
    checkedAt,
    preview,
    updating,
    updateOutput,
    updateError,
    installing,
    installOutput,
    installError,
    installNoticeHandled,
    installSucceeded,
    availableGuides,
    activeGuide,
    installCommand,
    updateCommand,
    manualChannel,
    noticeDismissed,
    guideVisible,
    check,
    update,
    install,
    openGuide,
    closeGuide,
    dismissInstallNotice,
    dismissNotice,
    ensureNotified,
  }
}
