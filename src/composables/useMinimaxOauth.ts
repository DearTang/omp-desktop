/**
 * MiniMax Code 通道的**自建 OAuth 登录**（设备码流程）纯逻辑层。
 *
 * 与组件分开的原因同 `useZaiOauth`：轮询节奏是这个功能里唯一有状态的部分，
 * 混在 3500 行的 ModelsPanel 里没法脱离定时器测试。抽出来后组件只剩
 * 「按钮 + loading + 状态徽标」。
 *
 * 安全姿态：access/refresh token 只在 Rust 侧落盘（应用私有目录），不经前端、
 * 不进 localStorage、不写日志；前端只拿状态（none / valid / expired）与到期时间。
 */
import { onBeforeUnmount, ref, type Ref } from 'vue'
import {
  minimaxCodeAuthStatus,
  minimaxCodeLoginPoll,
  minimaxCodeLoginStart,
  openExternalUrl,
} from '@/api/omp/commands'
import type { MinimaxCodeAuthStatus } from '@/api/omp/types'

/** 轮询间隔下限：上游给的 interval 更密时也不跟着打太狠 */
export const MINIMAX_POLL_MIN_MS = 2000
/** 轮询间隔上限 */
export const MINIMAX_POLL_MAX_MS = 10_000
/** 单次授权流程的总上限：设备码有效期通常 10 分钟，取 9 分钟够用户走完 */
export const MINIMAX_FLOW_MAX_MS = 540_000

/** 登录态状态（Rust 侧 `minimax_code_auth_status` 的 state） */
export type MinimaxLoginState = MinimaxCodeAuthStatus['state']

/** 登录站点：国内版（minimax.cn）与国际版（minimax.io）是两套 OAuth 网关 */
export type MinimaxLoginSite = 'cn' | 'en'

export interface MinimaxOauthSession {
  /** 是否正在等授权（按钮 loading 用） */
  busy: Ref<boolean>
  /** 授权页地址（start 后有值，供界面展示「去授权」链接） */
  verificationUri: Ref<string>
  /** 用户码：授权页要求输入时展示 */
  userCode: Ref<string>
  /** 登录态状态（none / valid / expired） */
  state: Ref<MinimaxLoginState>
  /** 登录态到期时间（毫秒时间戳；0 = 未知） */
  expiresAtMs: Ref<number>
  /** 发起授权：打开浏览器并开始轮询 */
  start: (site?: MinimaxLoginSite) => Promise<void>
  /** 手动推进一轮（测试用；真实时序由内部定时器驱动） */
  tick: () => Promise<void>
  /** 重新读取登录态 */
  refresh: () => Promise<void>
  /** 中止轮询（组件卸载 / 用户取消时调用） */
  stop: () => void
}

/**
 * 建一次登录会话。
 *
 * **必须在 `setup()` 同步作用域里调用**：内部用 `onBeforeUnmount` 登记清理，
 * 组件卸载后还在轮询会把请求打到已销毁的上下文上。
 *
 * @param onDone   授权成功后的回调（Rust 侧已落盘，这里只刷新状态）
 * @param onFailed 流程失败（含超时）的中文原因回调
 */
export function useMinimaxOauth(
  onDone: () => void,
  onFailed: (reason: string) => void,
  /** 当前编辑的供应商 id：登录态与凭据按它的账号档案存取 */
  providerId: () => string,
): MinimaxOauthSession {
  const busy = ref(false)
  const verificationUri = ref('')
  const userCode = ref('')
  const state = ref<MinimaxLoginState>('none')
  const expiresAtMs = ref(0)

  let timer: ReturnType<typeof setInterval> | null = null
  let deadline = 0
  let intervalMs = MINIMAX_POLL_MIN_MS

  function stop(): void {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    busy.value = false
  }

  /** 撤下授权码与授权页地址：流程结束（成功/失败/超时）后它们就作废了。 */
  function clearPrompt(): void {
    verificationUri.value = ''
    userCode.value = ''
  }

  async function refresh(): Promise<void> {
    // 供应商 id 还没填：没有账号档案可读，直接按未登录展示（不发 IPC）
    if (!providerId().trim()) {
      state.value = 'none'
      expiresAtMs.value = 0
      return
    }
    try {
      const status = await minimaxCodeAuthStatus(providerId())
      state.value = status.state
      expiresAtMs.value = status.expiresAtMs
    } catch {
      // 读不到状态按「未登录」展示，不打断用户
      state.value = 'none'
      expiresAtMs.value = 0
    }
  }

  async function tick(): Promise<void> {
    if (Date.now() > deadline) {
      stop()
      clearPrompt()
      onFailed('timeout')
      return
    }
    let result
    try {
      result = await minimaxCodeLoginPoll()
    } catch {
      // 单次查询失败不判死整条流程：下一拍还会再问
      return
    }
    if (result.status === 'pending') return
    stop()
    // 流程结束（成功或失败）后授权码就作废了：留着会让用户拿废码去授权页再试。
    clearPrompt()
    if (result.status === 'failed') {
      onFailed(result.error ?? '')
      return
    }
    await refresh()
    onDone()
  }

  async function start(site: MinimaxLoginSite = 'cn'): Promise<void> {
    if (busy.value) return
    busy.value = true
    clearPrompt()
    try {
      const started = await minimaxCodeLoginStart(site, providerId())
      verificationUri.value = started.verificationUri
      userCode.value = started.userCode
      intervalMs = Math.min(
        Math.max(started.pollIntervalMs || MINIMAX_POLL_MIN_MS, MINIMAX_POLL_MIN_MS),
        MINIMAX_POLL_MAX_MS,
      )
      await openExternalUrl(started.verificationUri)
    } catch (error) {
      stop()
      onFailed(error instanceof Error ? error.message : String(error))
      return
    }
    deadline = Date.now() + MINIMAX_FLOW_MAX_MS
    if (timer) clearInterval(timer)
    timer = setInterval(() => {
      void tick()
    }, intervalMs)
  }

  onBeforeUnmount(stop)

  return { busy, verificationUri, userCode, state, expiresAtMs, start, tick, refresh, stop }
}
