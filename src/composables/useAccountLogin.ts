/**
 * 控制台账号登录（配额 / 积分 / 重置券的凭据）的纯逻辑层。
 *
 * 与「模型调用」凭据（API Key / z.ai OAuth / MiniMax Code OAuth）是两套东西：
 * 配额数据读的是登录抓取得到的控制台会话（`auth_capture` 的 `_token` Cookie）。
 * 档案 id 与登录页模板全部由 Rust 的 `quota_login_profile` 解析——前端不复制
 * 映射表（复制出来的第二份必然与取数侧漂移，登录成功却仍按另一条档案取数）。
 */
import { computed, ref } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import { accountTokenStatus, openLoginCapture, quotaLoginProfile } from '@/api/omp/commands'
import { canInvokeCommands } from '@/api/omp/bridge'
import { supportsMinimaxChannel, supportsZcodeParity } from '@/config/ompProviders'

/** 供应商里判断归属与档案所需的三个字段 */
export interface AccountLoginTarget {
  id: string
  baseUrl: string
  api: string
}

export type AccountLoginPreset = 'minimax-coding-plan' | 'zhipu-coding-plan'

/** 一次会话的只读状态与动作（供组件与测试共同引用，不靠 ReturnType 反推） */
export interface AccountLoginSession {
  preset: ComputedRef<AccountLoginPreset | null>
  state: ComputedRef<'valid' | 'none'>
  account: ComputedRef<string>
  capturedAt: ComputedRef<string>
  busy: Ref<boolean>
  refresh: () => Promise<void>
  start: () => Promise<boolean>
  reset: () => void
}

/** 登录时刻的本地可读形式（跨天带上日期） */
function formatStamp(raw: string): string {
  if (!raw) return ''
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return ''
  const hh = String(date.getHours()).padStart(2, '0')
  const mi = String(date.getMinutes()).padStart(2, '0')
  return `${date.getMonth() + 1}-${date.getDate()} ${hh}:${mi}`
}

export function useAccountLogin(
  target: () => AccountLoginTarget,
  onError: (reason: string) => void,
): AccountLoginSession {
  const status = ref<Record<string, { source?: string; capturedAt?: string; accountLabel?: string }>>({})
  const profile = ref('')
  const busy = ref(false)

  /** 该供应商的配额线预设：决定账号档案与登录页模板 */
  const preset = computed<AccountLoginPreset | null>(() => {
    const provider = target()
    if (supportsMinimaxChannel(provider)) return 'minimax-coding-plan'
    if (supportsZcodeParity(provider)) return 'zhipu-coding-plan'
    return null
  })

  const entry = computed(() => status.value[profile.value] ?? null)
  const state = computed<'valid' | 'none'>(() => (entry.value ? 'valid' : 'none'))
  const account = computed(() => entry.value?.accountLabel ?? '')
  const capturedAt = computed(() => formatStamp(entry.value?.capturedAt ?? ''))

  /** 切换供应商时立刻失效旧结论，别把上一家的账号显示在新供应商上 */
  function reset(): void {
    refreshSeq += 1
    profile.value = ''
    status.value = {}
  }

  /** 刷新代数：切供应商后旧响应不得写回新供应商的状态行 */
  let refreshSeq = 0

  async function refresh(): Promise<void> {
    const providerId = target().id.trim()
    const line = preset.value
    const run = ++refreshSeq
    profile.value = ''
    if (!line || !providerId || !canInvokeCommands()) {
      status.value = {}
      return
    }
    try {
      const resolved = await quotaLoginProfile(line, providerId, '')
      if (run !== refreshSeq) return
      profile.value = resolved.profile
      const next = (await accountTokenStatus()) ?? {}
      if (run !== refreshSeq) return
      status.value = next
    } catch {
      if (run !== refreshSeq) return
      // 读不到就按「未登录」展示：这是状态提示，不是阻断性错误
      status.value = {}
    }
  }

  /**
   * 打开登录窗口；返回是否真的打开了（调用方据此决定要不要提示）。
   *
   * 每次都是全新的一次性 WebView2 数据目录，抓取成功后按同一条档案覆盖旧凭据——
   * 这就是「换账号」：不需要先清除，也不该清除（清完用户还得再登一次）。
   */
  async function start(): Promise<boolean> {
    if (busy.value) return false
    // 登录取到档案后要写 profile：作废在途的 refresh，避免旧响应把新档案冲掉
    refreshSeq += 1
    const line = preset.value
    const providerId = target().id.trim()
    if (!line || !providerId) return false
    busy.value = true
    try {
      const resolved = await quotaLoginProfile(line, providerId, '')
      profile.value = resolved.profile
      await openLoginCapture(resolved.profile, resolved.template || undefined)
      return true
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error))
      return false
    } finally {
      busy.value = false
    }
  }

  return { preset, state, account, capturedAt, busy, refresh, start, reset }
}
