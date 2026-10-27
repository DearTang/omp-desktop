/**
 * z.ai 站 OAuth 登录取 Key 的**纯逻辑层**。
 *
 * 与组件分开的原因：轮询节奏（`setInterval` + 截止时间）是这个功能里唯一有状态的
 * 部分，混在 1700 行的 ModelsPanel 里没法脱离定时器测试。抽出来后组件只剩
 * 「按钮 + loading + toast」，而这里的起停/推进可以逐拍驱动。
 *
 * 安全姿态：API Key 明文只经 `onDone` 回调交给调用方（设置页草稿），不落盘、
 * 不进 localStorage、不写日志。Rust 侧已保证它只回主窗口。
 */
import { onBeforeUnmount, ref } from 'vue'
import { zaiOauthPoll, zaiOauthStart } from '@/api/omp/commands'
import { openExternalUrl } from '@/api/omp/commands'
import type { ZaiOauthPollResult, ZaiPlan } from '@/api/omp/types'

/** 授权轮询间隔：官方轮询语义下 2s 一次足够跟手，也不会把上游打紧 */
export const ZAI_POLL_INTERVAL_MS = 2000
/** 单次授权流程的总上限：与 CLI 流程有效期（10 分钟）对齐取一半，够用户走完浏览器授权 */
export const ZAI_POLL_MAX_MS = 300_000

/** 登录站点：国内版（bigmodel.cn）与国际版（z.ai）是两套 OAuth provider */
export type ZaiSite = 'bigmodel' | 'zai'

export interface ZaiOauthOutcome {
  /** done 时给出 `{apiKey}.{secretKey}`；明文，调用方自行处置 */
  apiKey: string
  /** 账号标识（邮箱 / user_id），仅供确认登录对了人 */
  account: string
  /** 可领取套餐；空 = 该账号当前无投放 */
  plans: ZaiPlan[]
}

export interface ZaiOauthSession {
  /** 是否正在等授权（按钮 loading 用） */
  busy: ReturnType<typeof ref<boolean>>
  /** 已拿到的 key（成功后保持，便于界面显示状态） */
  key: ReturnType<typeof ref<string>>
  /** 已拿到的可领取套餐 */
  plans: ReturnType<typeof ref<ZaiPlan[]>>
  /** 账号标识 */
  account: ReturnType<typeof ref<string>>
  /** 发起授权：打开浏览器并开始轮询 */
  start: (site?: ZaiSite) => Promise<void>
  /** 手动推进一轮（测试用；真实时序由内部定时器驱动） */
  tick: () => Promise<void>
  /** 中止轮询（组件卸载 / 用户取消时调用） */
  stop: () => void
}

/**
 * 建一次授权会话。
 *
 * **必须在 `setup()` 同步作用域里调用**：内部用 `onBeforeUnmount` 登记清理，
 * 组件卸载后还在轮询会把请求打到已销毁的上下文上。事件回调里调用会触发 Vue 的
 * 生命周期警告，也不要那么用。
 *
 * @param onDone   拿到 key 后的回调（回填草稿在这里做）
 * @param onFailed 流程失败（含超时）的中文原因回调
 */
export function useZaiOauth(
  onDone: (outcome: ZaiOauthOutcome) => void,
  onFailed: (reason: string) => void,
  /** 当前编辑的供应商 id：会话按它的账号档案落库（切换供应商后不会串味） */
  providerId: () => string,
): ZaiOauthSession {
  const busy = ref(false)
  const key = ref('')
  const plans = ref<ZaiPlan[]>([])
  const account = ref('')

  let timer: ReturnType<typeof setInterval> | null = null
  let deadline = 0

  function stop(): void {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    busy.value = false
  }

  async function tick(): Promise<void> {
    if (Date.now() > deadline) {
      stop()
      onFailed('timeout')
      return
    }
    let result: ZaiOauthPollResult
    try {
      result = await zaiOauthPoll()
    } catch {
      // 单次查询失败不判死整条流程：下一拍还会再问（Rust 侧已把网络抖动吞成 pending）
      return
    }
    if (result.status === 'pending') return
    stop()
    if (result.status === 'failed') {
      onFailed(result.error ?? '')
      return
    }
    key.value = result.apiKey ?? ''
    account.value = result.account
    plans.value = result.plans
    onDone({ apiKey: key.value, account: account.value, plans: result.plans })
  }

  async function start(site: ZaiSite = 'bigmodel'): Promise<void> {
    if (busy.value) return
    busy.value = true
    key.value = ''
    plans.value = []
    account.value = ''
    try {
      const started = await zaiOauthStart(site, providerId())
      await openExternalUrl(started.authorizeUrl)
    } catch (error) {
      stop()
      onFailed(error instanceof Error ? error.message : String(error))
      return
    }
    deadline = Date.now() + ZAI_POLL_MAX_MS
    if (timer) clearInterval(timer)
    timer = setInterval(() => {
      void tick()
    }, ZAI_POLL_INTERVAL_MS)
  }

  onBeforeUnmount(stop)

  return { busy, key, plans, account, start, tick, stop }
}