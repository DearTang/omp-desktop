/**
 * 错误码自动重试引擎：
 * - 错误码提取（omp errorStatus 优先，errorMessage 文本兜底）与清单匹配；
 * - 次数/间隔取值收敛（1-5 次、1-10 秒）；
 * - 拦截规则（关键字 / 正则）：命中报文则即使错误码在清单里也不重试；
 * - 调度行为：命中才重试、等待间隔后下发、超限停手、成功/打断清零。
 * 设置用真实 Pinia store；会话对象为轻量 fake；定时器驱动用假时钟。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@/components/MyUI', () => ({ toast: vi.fn() }))

const { repairMock } = vi.hoisted(() => ({ repairMock: vi.fn(async () => ({ repaired: false, applied: 0, selector: '' })) }))

vi.mock('@/services/omp/max-tokens-repair', () => ({ repairMaxTokens: repairMock }))

const { probeMock } = vi.hoisted(() => ({
  probeMock: vi.fn(
    async (): Promise<{
      ok: boolean
      kind: 'ok' | 'auth' | 'rate-limit' | 'transient' | 'unsupported'
      status: number | null
      latencyMs: number
      message: string
    }> => ({ ok: false, kind: 'transient', status: null, latencyMs: 0, message: '' }),
  ),
}))

vi.mock('@/api/omp/commands', () => ({ probeModelHealth: probeMock }))

import { toast } from '@/components/MyUI'
import { applyFrame, createTranscriptState, extractErrorStatus } from '@/services/omp/transcript'
import { isNetworkFailure } from '@/services/omp/error-explain'
import {
  attachAutoRetry,
  cancelAutoRetry,
  clampAttempts,
  clampIntervalSeconds,
  firstMatchingBlockRule,
  handleTurnEnd,
  matchBlockRule,
  normalizeBlockRules,
  normalizeErrorCodes,
  resetAutoRetryForTest,
  shouldRetryCode,
  shouldRetryFailure,
  skipAutoRetryForCurrentFailure,
  syncModelView,
  validateBlockRule,
} from '@/services/omp/auto-retry'
import { rankFallbackCandidates } from '@/services/omp/fallback-chain'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { OmpSession } from '@/services/omp/rpc-client'

/** 轻量会话替身：只带引擎读到的字段 */
interface FakeSession extends OmpSession {
  retryTurn: Mock<(...args: unknown[]) => Promise<boolean>>
  prompt: Mock<(...args: unknown[]) => Promise<void>>
  setModel: Mock<(selector: string) => Promise<void>>
  setThinkingLevel: Mock<(...args: unknown[]) => Promise<void>>
  refreshState: Mock<(...args: unknown[]) => Promise<void>>
  abort: Mock<() => Promise<void>>
  abortRetry: Mock<() => Promise<void>>
}

function fakeSession(tabId = 'tab-1', mirrored = false): FakeSession {
  const state = createTranscriptState()
  return {
    tabId,
    isDisposed: false,
    mirrored,
    state,
    retryTurn: vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true),
    prompt: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
    setModel: vi.fn<(selector: string) => Promise<void>>(async () => undefined),
    setThinkingLevel: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
    refreshState: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
    abort: vi.fn<() => Promise<void>>(async () => {
      state.status.streaming = false
    }),
    abortRetry: vi.fn<() => Promise<void>>(async () => {
      state.status.retrying = false
    }),
  } as unknown as FakeSession
}

/** 带模型清单与当前模型的会话（自动降级读这两项） */
function fallbackSession(current: string, ids: string[], provider = 'p'): FakeSession {
  const session = fakeSession()
  session.state.status.model = current
  session.state.models = ids.map((id) => ({ id, provider }))
  // 真实 setModel 会更新状态并触发 onModelSwitched：替身保持同一时序
  session.setModel.mockImplementation(async (selector: string) => {
    session.state.status.model = selector
    session.onModelSwitched?.()
  })
  return session
}

/** 让会话进入「刚以错误收尾」状态（引擎读 status 判定）；detail 为报文原文，供拦截规则匹配 */
function failTurn(session: FakeSession, code: number, at = Date.now(), detail = '') {
  session.state.status.lastRunFailed = true
  session.state.status.lastErrorStatus = code
  session.state.status.lastErrorFromExtension = false
  session.state.status.lastFailureAt = at
  session.state.status.lastErrorText = detail
  session.state.lastError = detail
}

describe('错误码提取', () => {
  it('优先用 omp 的 errorStatus 数值码', () => {
    expect(extractErrorStatus({ errorStatus: 429 })).toBe(429)
    expect(extractErrorStatus({ errorStatus: 402, errorMessage: '402 whatever' })).toBe(402)
  })

  it('缺 errorStatus 时从 errorMessage 文本兜底', () => {
    expect(extractErrorStatus({ errorMessage: '429 Rate limit reached for requests' })).toBe(429)
    expect(extractErrorStatus({ errorMessage: 'billing hard limit reached (status 402)' })).toBe(402)
    expect(extractErrorStatus({ errorMessage: 'request failed, status: 503' })).toBe(503)
    expect(extractErrorStatus({ errorMessage: 'upstream returned (504)' })).toBe(504)
  })

  it('无法识别时返回 0（引擎对 0 一律不重试）', () => {
    expect(extractErrorStatus({ errorMessage: 'Unable to connect' })).toBe(0)
    expect(extractErrorStatus({})).toBe(0)
    // 文本里的年份/端口不该被当成错误码
    expect(extractErrorStatus({ errorMessage: 'Invalid JSON at position 2026' })).toBe(0)
  })
})

describe('网络失败识别（自动降级的触发条件）', () => {
  it('命中传输层措辞', () => {
    expect(isNetworkFailure("Couldn't connect to 127.0.0.1:3425 (connection refused)")).toBe(true)
    expect(isNetworkFailure('connect ECONNREFUSED 127.0.0.1:3425')).toBe(true)
    expect(isNetworkFailure('request failed: getaddrinfo ENOTFOUND api.example.com')).toBe(true)
    expect(isNetworkFailure('socket hang up')).toBe(true)
    expect(isNetworkFailure('network request failed')).toBe(true)
  })

  it('不把普通错误与空报文当网络失败', () => {
    expect(isNetworkFailure('')).toBe(false)
    expect(isNetworkFailure('Invalid API key')).toBe(false)
    expect(isNetworkFailure('context length exceeded')).toBe(false)
    expect(isNetworkFailure('something odd happened')).toBe(false)
    // 裸 timeout 可能是上游慢响应，不算传输层故障
    expect(isNetworkFailure('upstream took too long, timeout')).toBe(false)
  })
})

describe('错误码清单与取值收敛', () => {
  it('清单只保留合法三位码、去重升序', () => {
    expect(normalizeErrorCodes([503, 429, 429, 99, 600, 408])).toEqual([408, 429, 503])
    expect(normalizeErrorCodes(undefined)).toEqual([])
  })

  it('只对清单内的码判定重试，0 与未列出的一律不重试', () => {
    expect(shouldRetryCode(429, [429])).toBe(true)
    expect(shouldRetryCode(500, [429])).toBe(false)
    expect(shouldRetryCode(0, [429])).toBe(false)
  })

  it('次数收敛到 1-5、间隔收敛到 1-10 秒', () => {
    expect(clampAttempts(3)).toBe(3)
    expect(clampAttempts(0)).toBe(1)
    expect(clampAttempts(99)).toBe(5)
    expect(clampIntervalSeconds(2)).toBe(2)
    expect(clampIntervalSeconds(0)).toBe(1)
    expect(clampIntervalSeconds(60)).toBe(10)
  })
})

/** 用户实际遇到的那条报文：429 + 5 小时额度耗尽，重试无用 */
const QUOTA_429 =
  '本轮失败（HTTP 429）：429 已达到 5 小时的使用上限。您的限额将在 2026-09-23 12:54:20 重置。 已达到 5 小时的使用上限。您的限额将在 2026-09-23 12:54:20 重置。 (type=1308)'

describe('拦截规则（关键字 / 正则）', () => {
  it('清单口径：去空白、丢空串、大小写不敏感去重、保持录入顺序', () => {
    expect(normalizeBlockRules([' 已达到 ', '已达到', '已达到', '', '   ', '余额不足'])).toEqual(['已达到', '余额不足'])
    expect(normalizeBlockRules(undefined)).toEqual([])
  })

  it('关键字按子串匹配且忽略大小写', () => {
    expect(matchBlockRule(QUOTA_429, '已达到 5 小时的使用上限')).toBe(true)
    expect(matchBlockRule(QUOTA_429, '已达到')).toBe(true)
    expect(matchBlockRule(QUOTA_429, '请求过于频繁')).toBe(false)
    expect(matchBlockRule('Rate Limit Reached', 'rate limit')).toBe(true)
  })

  it('/pattern/flags 形式按正则匹配（默认忽略大小写）', () => {
    expect(matchBlockRule(QUOTA_429, '/限额将在\\s*\\d{4}-\\d{2}-\\d{2}/')).toBe(true)
    expect(matchBlockRule(QUOTA_429, '/usage limit/i')).toBe(false)
    expect(matchBlockRule('Usage Limit Reached', '/usage limit/i')).toBe(true)
    // 关键字里的正则元字符按字面处理，不该被当模式解释
    expect(matchBlockRule('cost is 5.5 usd', '5.5')).toBe(true)
  })

  it('非法正则与空文本一律不命中（不抛错）', () => {
    expect(matchBlockRule(QUOTA_429, '/([unclosed/')).toBe(false)
    expect(matchBlockRule('', '已达到')).toBe(false)
    expect(firstMatchingBlockRule('', ['已达到'])).toBe('')
  })

  it('带 g/y 的正则不会因 lastIndex 状态时灵时不灵', () => {
    const rule = '/已达到/g'
    expect(matchBlockRule(QUOTA_429, rule)).toBe(true)
    expect(matchBlockRule(QUOTA_429, rule)).toBe(true)
    expect(matchBlockRule(QUOTA_429, rule)).toBe(true)
  })

  it('返回首个命中的规则原文（按录入顺序）', () => {
    expect(firstMatchingBlockRule(QUOTA_429, ['余额不足', '已达到', '无权限'])).toBe('已达到')
    expect(firstMatchingBlockRule(QUOTA_429, ['余额不足'])).toBe('')
  })

  it('录入校验：空/非法正则算 invalid，重复算 duplicate', () => {
    expect(validateBlockRule('已达到', [])).toBe('')
    expect(validateBlockRule('  ', [])).toBe('invalid')
    expect(validateBlockRule('/([unclosed/', [])).toBe('invalid')
    expect(validateBlockRule('已达到', ['已达到'])).toBe('duplicate')
    // 重复判定忽略大小写与首尾空白
    expect(validateBlockRule(' 已达到 ', ['已达到'])).toBe('duplicate')
  })
})

describe('自动重试调度', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    resetAutoRetryForTest()
    vi.useFakeTimers()
  })

  afterEach(() => {
    resetAutoRetryForTest()
    vi.useRealTimers()
  })

  it('命中拦截规则时不重试，并留下系统提示（429 额度耗尽场景）', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 2
    settings.retryBlockRules = ['已达到 5 小时的使用上限']
    const session = fakeSession()
    failTurn(session, 429, Date.now(), QUOTA_429)

    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).not.toHaveBeenCalled()

    const lines = session.state.messages.filter((message) => message.role === 'system')
    const blocked = lines.find((message) => message.text.includes('不重试'))
    expect(blocked).toBeDefined()
    expect(blocked?.text).toContain('已达到 5 小时的使用上限')
    // 拦截不是「预算用尽」，不该报上限
    expect(lines.some((message) => message.text.includes('上限（'))).toBe(false)
  })

  it('正则形式的拦截规则同样生效', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryBlockRules = ['/限额将在\\s*\\d{4}-\\d{2}-\\d{2}/']
    const session = fakeSession()
    failTurn(session, 429, Date.now(), QUOTA_429)

    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).not.toHaveBeenCalled()
  })

  it('报文不命中拦截规则时照常重试', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 1
    settings.retryBlockRules = ['已达到 5 小时的使用上限']
    const session = fakeSession()
    // 普通限流：等一会儿就好，应当重试
    failTurn(session, 429, Date.now(), '本轮失败（HTTP 429）：429 请求过于频繁，请稍后重试 (type=1302)')

    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)
  })

  it('拦截只影响本次失败：报文变了（额度恢复）就重新可重试', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 1
    settings.retryBlockRules = ['已达到 5 小时的使用上限']
    const session = fakeSession()

    failTurn(session, 429, 1000, QUOTA_429)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).not.toHaveBeenCalled()

    // 下一次失败换了报文（普通限流）：拦截规则不该记住上一轮
    failTurn(session, 429, 2000, '429 请求过于频繁')
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)
  })

  it('拦截规则为空时不影响按码重试', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 1
    settings.retryBlockRules = []
    const session = fakeSession()
    failTurn(session, 429, Date.now(), QUOTA_429)

    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)
  })

  it('拦截规则不绕过错误码：码不在清单里本来就不重试', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryBlockRules = ['余额不足']
    const session = fakeSession()
    failTurn(session, 500, Date.now(), '500 余额不足')

    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).not.toHaveBeenCalled()
    // 码未命中 → 直接交给用户，不该写「命中拦截规则」的系统行
    const lines = session.state.messages.filter((message) => message.text.includes('不重试'))
    expect(lines).toEqual([])
  })

  it('开关关闭时不重试（默认关闭）', async () => {
    const settings = useOmpSettingsStore()
    expect(settings.autoRetryEnabled).toBe(false)
    const session = fakeSession()
    failTurn(session, 429)

    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).not.toHaveBeenCalled()
  })

  it('开关关闭时仍会按报文上界修配置（修复不是重试，不受开关约束）', async () => {
    const settings = useOmpSettingsStore()
    expect(settings.autoRetryEnabled).toBe(false)
    const session = fakeSession()
    failTurn(session, 400, Date.now(), 'Invalid max_tokens value, the valid range of max_tokens is [1, 393216]')
    session.state.status.model = 'wu-gateway/deepseek-v4.1-flash'

    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(0)
    // 开关默认关闭：修不了 models.yml 就等于「错误提示说已自动调低，实际什么都没做」
    expect(repairMock).toHaveBeenCalledTimes(1)
    expect(repairMock).toHaveBeenCalledWith('wu-gateway/deepseek-v4.1-flash', 393216)
    expect(session.retryTurn).not.toHaveBeenCalled()
  })

  it('同一失败多次收尾只修一次（不清已处理凭据）', async () => {
    const session = fakeSession()
    failTurn(session, 400, 1000, 'Invalid max_tokens value, the valid range of max_tokens is [1, 131072]')

    handleTurnEnd(session, true)
    handleTurnEnd(session, true)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(0)
    expect(repairMock).toHaveBeenCalledTimes(1)
  })

  it('排队后关闭自动重试会立即清掉 timer，到点也不会重试', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 5
    const session = fakeSession()
    failTurn(session, 429)

    handleTurnEnd(session, true)
    expect(vi.getTimerCount()).toBe(1)

    settings.autoRetryEnabled = false

    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).not.toHaveBeenCalled()
  })

  it('命中错误码时按设定间隔重试，并写入系统提示行', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 2
    const session = fakeSession()
    failTurn(session, 429)

    handleTurnEnd(session, true)
    // 间隔未到不下发
    expect(session.retryTurn).not.toHaveBeenCalled()
    const scheduled = session.state.messages.find((message) => message.role === 'system')
    expect(scheduled?.text).toContain('429')
    expect(scheduled?.text).toContain('第 1/3 次')

    await vi.advanceTimersByTimeAsync(2000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)
  })

  it('排定等待时写入 retryDeadline 占位，到点下发与用户取消都会收掉', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 2
    const session = fakeSession()
    failTurn(session, 429)

    handleTurnEnd(session, true)
    // 等待期消息流末尾要有「正在重试」倒计时占位：状态位 = 到期时刻
    expect(session.state.status.retryDeadline).toBeGreaterThan(Date.now())

    await vi.advanceTimersByTimeAsync(2000)
    // 到点下发后占位转成 awaitingResponse 的「思考中」，重试态必须收掉
    expect(session.retryTurn).toHaveBeenCalledTimes(1)
    expect(session.state.status.retryDeadline).toBe(0)

    // 用户接管：取消等待时占位同样要收，否则一直挂在消息流底部
    const session2 = fakeSession('tab-2')
    failTurn(session2, 429)
    handleTurnEnd(session2, true)
    expect(session2.state.status.retryDeadline).toBeGreaterThan(0)
    cancelAutoRetry(session2.tabId)
    expect(session2.state.status.retryDeadline).toBe(0)
  })

  it('未命中错误码时不重试', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    const session = fakeSession()
    failTurn(session, 500)

    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).not.toHaveBeenCalled()
  })

  it('达到次数上限后停手并提示', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryMaxAttempts = 2
    settings.retryIntervalSeconds = 1
    const session = fakeSession()

    // 第 1 次失败 → 重试 1
    failTurn(session, 429, 1000)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)

    // 第 2 次失败 → 重试 2
    failTurn(session, 429, 2000)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).toHaveBeenCalledTimes(2)

    // 第 3 次失败 → 预算用尽，不再重试
    failTurn(session, 429, 3000)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).toHaveBeenCalledTimes(2)
    const exhausted = session.state.messages.filter((message) => message.text.includes('上限'))
    expect(exhausted.length).toBe(1)
  })

  it('成功回合清空预算（下一轮失败重新从第 1 次计）', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryMaxAttempts = 3
    settings.retryIntervalSeconds = 1
    const session = fakeSession()

    failTurn(session, 429, 1000)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)

    // 回合成功 → 计数清零
    handleTurnEnd(session, false)

    failTurn(session, 429, 5000)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).toHaveBeenCalledTimes(2)
    // 重新从「第 1 次」开始提示
    const lines = session.state.messages.filter((message) => message.text.includes('自动重试（第'))
    expect(lines[lines.length - 1]?.text).toContain('第 1/3 次')
  })

  it('同一失败回合不重复安排（agent_end 可能多次收尾）', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 1
    const session = fakeSession()
    failTurn(session, 429, 1000)

    handleTurnEnd(session, true)
    handleTurnEnd(session, true)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)
  })

  it('引擎内部重试的暂停帧（非终态）不排程不计数，终态收尾才接管', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryMaxAttempts = 3
    settings.retryIntervalSeconds = 1
    const session = fakeSession()

    // 引擎 saga 的每一轮退避都以 isTerminal:false 收尾：本层按兵不动
    for (const at of [1000, 2000, 3000]) {
      failTurn(session, 429, at)
      handleTurnEnd(session, true, false)
    }
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).not.toHaveBeenCalled()

    // 引擎放弃后的终态收尾：此刻才排第 1 次（暂停帧没占「已处理」凭据）
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)
    const lines = session.state.messages.filter((message) => message.text.includes('自动重试（第'))
    expect(lines).toHaveLength(1)
    expect(lines[0]?.text).toContain('第 1/3 次')
  })

  it('非失败暂停不是回合结束：不清预算，次数接着算', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryMaxAttempts = 3
    settings.retryIntervalSeconds = 1
    const session = fakeSession()

    failTurn(session, 429, 1000)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)

    // 回合让出（自动压缩后续跑等）：不是回合结束，预算不能清
    handleTurnEnd(session, false, false)
    failTurn(session, 429, 3000)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).toHaveBeenCalledTimes(2)
    const lines = session.state.messages.filter((message) => message.text.includes('自动重试（第'))
    expect(lines[lines.length - 1]?.text).toContain('第 2/3 次')
  })

  it('无状态码的临时网关故障按设定间隔重试', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 2
    const session = fakeSession()
    failTurn(session, 0, Date.now(), 'The upstream model service is abnormal or unreachable. Please try again.')

    handleTurnEnd(session, true)
    expect(session.retryTurn).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)
    expect(session.state.messages.some((message) => message.text.includes('无状态码'))).toBe(true)
  })

  it('无状态码的未知错误不重试', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    const session = fakeSession()
    failTurn(session, 0, Date.now(), 'something odd happened')

    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).not.toHaveBeenCalled()
  })

  it('无状态码临时故障仍受开关与拦截规则约束', async () => {
    const settings = useOmpSettingsStore()
    const detail = 'The upstream model service is abnormal or unreachable. Please try again.'
    const session = fakeSession()
    failTurn(session, 0, Date.now(), detail)

    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).not.toHaveBeenCalled()

    settings.autoRetryEnabled = true
    settings.retryBlockRules = ['abnormal or unreachable']
    const blocked = fakeSession('tab-2')
    failTurn(blocked, 0, Date.now(), detail)
    handleTurnEnd(blocked, true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(blocked.retryTurn).not.toHaveBeenCalled()
    expect(blocked.state.messages.some((message) => message.text.includes('无状态码'))).toBe(true)
  })

  it('统一判定：有码按清单，无码只认临时故障', () => {
    expect(shouldRetryFailure(429, '', [429])).toBe(true)
    expect(shouldRetryFailure(500, 'server error', [429])).toBe(false)
    expect(shouldRetryFailure(0, 'The upstream model service is abnormal or unreachable. Please try again.', [429])).toBe(true)
    expect(shouldRetryFailure(0, 'connect ECONNREFUSED 127.0.0.1', [429])).toBe(false)
    expect(shouldRetryFailure(0, 'something odd happened', [429])).toBe(false)
  })

  it('扩展错误即使命中临时故障文案也不重试、不接管', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 1
    const detail = 'The upstream model service is abnormal or unreachable. Please try again.'
    const session = fakeSession()
    attachAutoRetry(session)

    applyFrame(session.state, { type: 'extension_error', message: detail })
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).not.toHaveBeenCalled()
    expect(session.shouldTakeOverEngineRetry?.()).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    applyFrame(session.state, {
      type: 'message_end',
      message: {
        id: 'model-failure',
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorStatus: 0,
        errorMessage: detail,
      },
    })
    expect(session.state.status.lastErrorFromExtension).toBe(false)
    expect(session.shouldTakeOverEngineRetry?.()).toBe(true)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)
  })

  it('扩展错误撤销上一轮待执行重试，随后模型失败从新预算开始', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 1
    const session = fakeSession()
    attachAutoRetry(session)

    failTurn(session, 429, Date.now(), 'rate limited')
    handleTurnEnd(session, true)
    applyFrame(session.state, { type: 'extension_error', message: 'upstream model service is abnormal or unreachable' })
    session.state.status.lastFailureAt = 2_000
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(session.retryTurn).not.toHaveBeenCalled()

    failTurn(session, 0, 2_000, 'The upstream model service is abnormal or unreachable. Please try again.')
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)
  })

  it('无状态码临时网关故障与清单内错误码一样接管引擎重试', () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    const session = fakeSession()
    attachAutoRetry(session)

    failTurn(session, 0, Date.now(), 'The upstream model service is abnormal or unreachable. Please try again.')
    expect(session.shouldTakeOverEngineRetry?.()).toBe(true)
    failTurn(session, 0, Date.now(), 'something odd happened')
    expect(session.shouldTakeOverEngineRetry?.()).toBe(false)
  })

  it('接管判定：只对清单内错误码、非镜像会话成立', () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    const session = fakeSession()
    attachAutoRetry(session)

    failTurn(session, 429)
    expect(session.shouldTakeOverEngineRetry?.()).toBe(true)
    failTurn(session, 500)
    expect(session.shouldTakeOverEngineRetry?.()).toBe(false)
    settings.autoRetryEnabled = false
    failTurn(session, 429)
    expect(session.shouldTakeOverEngineRetry?.()).toBe(false)

    // 镜像会话的重试归发起端：桌面端只中止不重试等于把失败吞掉
    settings.autoRetryEnabled = true
    const mirrored = fakeSession('tab-m', true)
    attachAutoRetry(mirrored)
    failTurn(mirrored, 429)
    expect(mirrored.shouldTakeOverEngineRetry?.()).toBe(false)
  })

  it('接管时引擎的退避文案与状态位不出现（auto_retry_start/end 静默）', () => {
    const state = createTranscriptState()
    state.status.retryTakeover = true
    applyFrame(state, { type: 'auto_retry_start', attempt: 1, maxAttempts: 10, delayMs: 500 })
    expect(state.status.retrying).toBe(false)
    expect(state.messages.filter((message) => message.text.includes('秒后自动重试'))).toHaveLength(0)
    applyFrame(state, { type: 'auto_retry_end', success: false, attempt: 1, finalError: 'Retry cancelled' })
    expect(state.messages.filter((message) => message.text.includes('取消'))).toHaveLength(0)
    expect(state.status.retryTakeover).toBe(false)

    // 没接管时照常出文案（清单外的错误码仍由引擎重试）
    applyFrame(state, { type: 'auto_retry_start', attempt: 1, maxAttempts: 10, delayMs: 500 })
    expect(state.status.retrying).toBe(true)
  })

  it('用户取消引擎重试后不再接手：终态失败不再排程', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 1
    const session = fakeSession()
    attachAutoRetry(session)
    failTurn(session, 429, 1000)

    // TranscriptPane 的「取消重试」：先记已处理再 abort，随后的失败终态不得再排一次
    skipAutoRetryForCurrentFailure(session)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).not.toHaveBeenCalled()
  })

  it('等待期间会话已退出/已被关闭则放弃重试', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 2
    const session = fakeSession()
    failTurn(session, 429)

    handleTurnEnd(session, true)
    session.state.status.exited = true
    await vi.advanceTimersByTimeAsync(2000)
    expect(session.retryTurn).not.toHaveBeenCalled()
  })

  it('omp 表示无可重试回合时停止链条（不刷报错）', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 1
    const session = fakeSession()
    session.retryTurn.mockResolvedValue(false)
    failTurn(session, 429)

    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)
    expect(toast).not.toHaveBeenCalled()
  })

  it('下发失败时报错并停止重试', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 1
    const session = fakeSession()
    session.retryTurn.mockRejectedValue(new Error('会话不可用'))

    failTurn(session, 429)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(toast).toHaveBeenCalledTimes(1)
  })

  it('cancelAutoRetry 取消等待中的重试（用户接管 / 会话关闭）', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 5
    const session = fakeSession()
    failTurn(session, 429)

    handleTurnEnd(session, true)
    expect(vi.getTimerCount()).toBe(1)
    cancelAutoRetry(session.tabId)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).not.toHaveBeenCalled()
  })

  it('次数用尽后，同一失败再收尾不会重开一轮', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryMaxAttempts = 1
    settings.retryIntervalSeconds = 1
    const session = fakeSession()

    failTurn(session, 429, 1000)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)

    // 第 2 次失败：预算已用尽 → 只提示，不重试
    failTurn(session, 429, 2000)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)

    // 同一失败（lastFailureAt 未变）再次收尾：仍不该重开
    handleTurnEnd(session, true)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)
  })

  it('attachAutoRetry 把回合结束接到引擎', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 1
    const session = fakeSession()

    attachAutoRetry(session)
    failTurn(session, 429)
    session.onTurnEnd?.(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)
  })

  it('用户接管（发消息 / 打断 / 插话）时撤销等待中的重试', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 5
    const session = fakeSession()

    attachAutoRetry(session)
    failTurn(session, 429)
    session.onTurnEnd?.(true)

    // 用户自己发了消息：等待中的重试作废
    session.onUserInput?.()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.retryTurn).not.toHaveBeenCalled()
  })
})

describe('换模型接管失败的回合', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    resetAutoRetryForTest()
    vi.useFakeTimers()
  })

  afterEach(() => {
    resetAutoRetryForTest()
    vi.useRealTimers()
  })

  it('切模型后用新模型继续上次失败的回合', async () => {
    const session = fakeSession()
    attachAutoRetry(session)
    failTurn(session, 429)
    session.retryTurn.mockImplementation(async () => {
      session.state.status.streaming = true
      return true
    })

    session.onModelSwitched?.()
    await vi.advanceTimersByTimeAsync(60)
    expect(session.retryTurn).toHaveBeenCalledTimes(1)
    // 回合真的起来了：不再补发消息
    await vi.advanceTimersByTimeAsync(10_000)
    expect(session.prompt).not.toHaveBeenCalled()
  })

  it('引擎接受 /retry 却没起回合时补发「继续」，并留下系统行', async () => {
    const session = fakeSession()
    attachAutoRetry(session)
    failTurn(session, 429)
    // agentInvoked=true，但始终没有 agent_start（omp 19.2 恢复会话的实测形态）
    session.retryTurn.mockResolvedValue(true)

    session.onModelSwitched?.()
    await vi.advanceTimersByTimeAsync(11_000)
    expect(session.prompt).toHaveBeenCalledTimes(1)
    expect(String(session.prompt.mock.calls[0][0])).toBe('继续')
    expect(session.state.messages.some((message) => message.text.includes('没有启动回合'))).toBe(true)
  })

  it('没有可继续的失败回合时如实提示，不补发消息', async () => {
    const session = fakeSession()
    attachAutoRetry(session)
    failTurn(session, 429)
    session.retryTurn.mockResolvedValue(false)

    session.onModelSwitched?.()
    await vi.advanceTimersByTimeAsync(11_000)
    expect(session.prompt).not.toHaveBeenCalled()
    expect(toast).toHaveBeenCalledTimes(1)
  })

  it('切模型会撤掉旧模型等待中的重试，不会到点偷跑一次', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryIntervalSeconds = 5
    const session = fakeSession()
    attachAutoRetry(session)
    failTurn(session, 429)
    session.onTurnEnd?.(true)
    expect(vi.getTimerCount()).toBe(1)
    session.retryTurn.mockImplementation(async () => {
      session.state.status.streaming = true
      return true
    })

    session.onModelSwitched?.()
    await vi.advanceTimersByTimeAsync(10_000)
    // 旧链条（5 秒后）作废，只有切模型交接的那一次
    expect(session.retryTurn).toHaveBeenCalledTimes(1)
  })

  it('失败已久（超过 30 分钟）换模型不翻旧账重跑', async () => {
    const session = fakeSession()
    attachAutoRetry(session)
    failTurn(session, 429, Date.now() - 31 * 60_000)

    session.onModelSwitched?.()
    await vi.advanceTimersByTimeAsync(60)
    expect(session.retryTurn).not.toHaveBeenCalled()
  })

  it('上一回合正常结束（lastRunFailed=false）换模型不动作', async () => {
    const session = fakeSession()
    attachAutoRetry(session)

    session.onModelSwitched?.()
    await vi.advanceTimersByTimeAsync(60)
    expect(session.retryTurn).not.toHaveBeenCalled()
  })
})

describe('降级候选链（按模型偏好排序）', () => {
  it('按选择次数降序、最近使用平手，过滤当前与已试模型', () => {
    const stats = {
      'p/a': { count: 9, lastAt: 1 },
      'p/b': { count: 5, lastAt: 2 },
      'p/c': { count: 5, lastAt: 3 },
      'gone/x': { count: 99, lastAt: 4 },
    }
    const available = [
      { id: 'a', provider: 'p' },
      { id: 'b', provider: 'p' },
      { id: 'c', provider: 'p' },
    ]
    expect(rankFallbackCandidates(stats, available, 'p/a')).toEqual(['p/c', 'p/b'])
    expect(rankFallbackCandidates(stats, available, 'p/a', ['p/c'])).toEqual(['p/b'])
  })

  it('偏好里存裸 id 也能对应到带 provider 的清单项', () => {
    expect(
      rankFallbackCandidates(
        { b: { count: 1, lastAt: 1 } },
        [
          { id: 'a', provider: 'p' },
          { id: 'b', provider: 'p' },
        ],
        'p/a',
      ),
    ).toEqual(['p/b'])
  })
})

describe('自动降级到偏好模型', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    resetAutoRetryForTest()
    vi.useFakeTimers()
    // 持久化插件会把上一个用例写的字段带回新 store（localStorage），降级相关字段必须显式复位
    const settings = useOmpSettingsStore()
    settings.modelFallbackMode = 'preference'
    settings.customFallbackChain = []
    settings.autoRetryRecoverOriginal = true
    settings.disabledProviders = []
  })

  afterEach(() => {
    resetAutoRetryForTest()
    vi.useRealTimers()
  })

  /** 让当前模型把重试预算用尽：失败 → 到点重试 → 再失败 */
  async function exhaustBudget(session: FakeSession, startAt: number): Promise<number> {
    failTurn(session, 429, startAt)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(1000)
    failTurn(session, 429, startAt + 1)
    handleTurnEnd(session, true)
    // 降级是异步的：setModel → 思考档 → 续跑（continueFailedTurn 先等 50ms）
    await vi.advanceTimersByTimeAsync(60)
    return startAt + 2
  }

  it('默认关闭：重试预算用尽只提示，不切模型', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.retryErrorCodes = [429]
    settings.retryMaxAttempts = 1
    settings.retryIntervalSeconds = 1
    settings.modelChoiceStats = {
      'p/a': { count: 5, lastAt: 1 },
      'p/b': { count: 1, lastAt: 1 },
    }
    expect(settings.autoRetryModelFallback).toBe(false)
    const session = fallbackSession('p/a', ['a', 'b'])

    await exhaustBudget(session, 1000)

    expect(session.setModel).not.toHaveBeenCalled()
    expect(session.state.messages.some((message) => message.text.includes('上限'))).toBe(true)
  })

  it('按偏好顺序逐级降级，最后一个也失败后停手', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.autoRetryModelFallback = true
    settings.retryErrorCodes = [429]
    settings.retryMaxAttempts = 1
    settings.retryIntervalSeconds = 1
    settings.modelChoiceStats = {
      'p/a': { count: 9, lastAt: 1 },
      'p/b': { count: 5, lastAt: 2 },
      'p/c': { count: 1, lastAt: 3 },
    }
    const session = fallbackSession('p/a', ['a', 'b', 'c'])
    attachAutoRetry(session)
    // 第 1、3、5… 次是「预算内重试」→ true；降级后的续跑（偶数次）返回 false，
    // 立即结束而不进入「等回合真的起来」的 10 秒轮询。
    let retryCalls = 0
    session.retryTurn.mockImplementation(async () => {
      retryCalls += 1
      return retryCalls % 2 === 1
    })

    // A 用尽 → B
    await exhaustBudget(session, 1000)
    expect(session.setModel).toHaveBeenLastCalledWith('p/b')
    expect(session.retryTurn).toHaveBeenCalledTimes(2)

    // B 用尽 → C
    await exhaustBudget(session, 3000)
    expect(session.setModel).toHaveBeenLastCalledWith('p/c')

    // C 用尽 → 没有候选，提示降级链到底
    await exhaustBudget(session, 5000)
    expect(session.setModel).toHaveBeenCalledTimes(2)
    const lines = session.state.messages.filter((message) => message.role === 'system').map((message) => message.text)
    expect(lines.some((text) => text.includes('模型降级'))).toBe(true)
    expect(lines.some((text) => text.includes('最后一个模型'))).toBe(true)
    // 最后一个模型失败仍然走原有「重试已达上限」收尾
    expect(lines.some((text) => text.includes('自动重试已达上限'))).toBe(true)
  })

  it('命中不重试规则（额度耗尽）时立即降级', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.autoRetryModelFallback = true
    settings.retryErrorCodes = [429]
    settings.retryBlockRules = ['使用上限']
    settings.modelChoiceStats = {
      'p/a': { count: 5, lastAt: 1 },
      'p/b': { count: 1, lastAt: 1 },
    }
    const session = fallbackSession('p/a', ['a', 'b'])
    attachAutoRetry(session)
    session.retryTurn.mockResolvedValue(false)

    failTurn(session, 429, 1000, '429 已达到 5 小时的使用上限')
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(60)

    expect(session.setModel).toHaveBeenCalledWith('p/b')
    expect(session.state.messages.some((message) => message.text.includes('不重试'))).toBe(true)
  })

  it('跳过被禁用供应商与不在会话清单里的模型', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.autoRetryModelFallback = true
    settings.retryErrorCodes = [429]
    settings.retryMaxAttempts = 1
    settings.retryIntervalSeconds = 1
    settings.disabledProviders = ['p']
    settings.modelChoiceStats = {
      'p/a': { count: 5, lastAt: 1 },
      'p/b': { count: 1, lastAt: 1 },
      'other/c': { count: 2, lastAt: 1 },
    }
    const session = fallbackSession('p/a', ['a', 'b'])
    attachAutoRetry(session)

    await exhaustBudget(session, 1000)

    // 偏好里只有被禁用的 p 家与不在清单里的 other/c：没有可降级候选
    expect(session.setModel).not.toHaveBeenCalled()
    expect(session.state.messages.some((message) => message.text.includes('自动重试已达上限'))).toBe(true)
    // 一次都没切过模型时不得写「降级到最后一个模型」（修前 triedModels 只含起点，
    // 仍会误报「已尝试 1 个模型」，与上面的「已达上限」互相矛盾）
    expect(session.state.messages.some((message) => message.text.includes('最后一个模型'))).toBe(false)
  })

  it('无 HTTP 码的网络连接失败直接降级（开关开启）', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.autoRetryModelFallback = true
    settings.retryErrorCodes = [429]
    settings.modelChoiceStats = {
      'p/a': { count: 5, lastAt: 1 },
      'p/b': { count: 1, lastAt: 1 },
    }
    const session = fallbackSession('p/a', ['a', 'b'])
    attachAutoRetry(session)
    session.retryTurn.mockResolvedValue(false)

    const detail = "Couldn't connect to 127.0.0.1:3425 (connection refused). Check that the server is running and reachable."
    failTurn(session, 0, 1000, detail)
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(60)

    expect(session.setModel).toHaveBeenCalledWith('p/b')
    // 降级后的续跑会调用 retryTurn，但原模型不应先排自动重试
    expect(session.state.messages.some((message) => message.text.includes('自动重试（第'))).toBe(false)
  })

  it('网络失败但降级开关关闭：不切模型也不排重试', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.autoRetryModelFallback = false
    settings.retryErrorCodes = [429]
    const session = fakeSession()

    failTurn(session, 0, 1000, 'connect ECONNREFUSED 127.0.0.1:3425')
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(60)

    expect(session.setModel).not.toHaveBeenCalled()
    expect(session.retryTurn).not.toHaveBeenCalled()
  })

  it('无码但非网络错误不降级', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.autoRetryModelFallback = true
    settings.retryErrorCodes = [429]
    settings.modelChoiceStats = {
      'p/a': { count: 5, lastAt: 1 },
      'p/b': { count: 1, lastAt: 1 },
    }
    const session = fallbackSession('p/a', ['a', 'b'])

    failTurn(session, 0, 1000, 'something odd happened')
    handleTurnEnd(session, true)
    await vi.advanceTimersByTimeAsync(60)

    expect(session.setModel).not.toHaveBeenCalled()
  })

  it('自定义模式按用户配置的链顺序降级，忽略常用偏好', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.autoRetryModelFallback = true
    settings.modelFallbackMode = 'custom'
    settings.customFallbackChain = [
      { selector: 'p/b', windows: [] },
      { selector: 'p/c', windows: [] },
    ]
    settings.retryErrorCodes = [429]
    settings.retryMaxAttempts = 1
    settings.retryIntervalSeconds = 1
    // 偏好里 c 排第一：自定义模式不应采用它
    settings.modelChoiceStats = { 'p/c': { count: 99, lastAt: 2 } }
    const session = fallbackSession('p/a', ['a', 'b', 'c'])
    attachAutoRetry(session)

    await exhaustBudget(session, 1000)
    // 降级后的续跑不再起回合：避免进入 10 秒「等回合开始」轮询
    session.retryTurn.mockResolvedValue(false)

    expect(session.setModel).toHaveBeenCalledWith('p/b')
  })

  it('自定义链为空时不降级并提示', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.autoRetryModelFallback = true
    settings.modelFallbackMode = 'custom'
    settings.customFallbackChain = []
    settings.retryErrorCodes = [429]
    settings.retryMaxAttempts = 1
    settings.retryIntervalSeconds = 1
    const session = fallbackSession('p/a', ['a', 'b'])

    await exhaustBudget(session, 1000)

    expect(session.setModel).not.toHaveBeenCalled()
    expect(session.state.messages.some((message) => message.text.includes('没有可用的降级模型'))).toBe(true)
  })

  it('降级后探测原模型恢复，自动切回', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.autoRetryModelFallback = true
    settings.autoRetryRecoverOriginal = true
    settings.retryErrorCodes = [429]
    settings.retryMaxAttempts = 1
    settings.retryIntervalSeconds = 1
    settings.modelChoiceStats = {
      'p/a': { count: 9, lastAt: 1 },
      'p/b': { count: 5, lastAt: 1 },
    }
    const session = fallbackSession('p/a', ['a', 'b'])
    attachAutoRetry(session)

    await exhaustBudget(session, 1000)
    // 降级后的续跑不再起回合：避免进入 10 秒「等回合开始」轮询
    session.retryTurn.mockResolvedValue(false)
    expect(session.setModel).toHaveBeenLastCalledWith('p/b')

    probeMock.mockResolvedValue({ ok: true, kind: 'ok', status: 200, latencyMs: 12, message: 'HTTP 200' })
    await vi.advanceTimersByTimeAsync(180_000)
    await vi.advanceTimersByTimeAsync(100)

    expect(session.setModel).toHaveBeenLastCalledWith('p/a')
    expect(session.state.messages.some((message) => message.text.includes('已恢复'))).toBe(true)
  })

  it('探测仍限流时继续退避，不切回', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.autoRetryModelFallback = true
    settings.autoRetryRecoverOriginal = true
    settings.retryErrorCodes = [429]
    settings.retryMaxAttempts = 1
    settings.retryIntervalSeconds = 1
    settings.modelChoiceStats = {
      'p/a': { count: 9, lastAt: 1 },
      'p/b': { count: 5, lastAt: 1 },
    }
    const session = fallbackSession('p/a', ['a', 'b'])
    attachAutoRetry(session)
    probeMock.mockResolvedValue({ ok: false, kind: 'rate-limit', status: 429, latencyMs: 8, message: 'HTTP 429' })

    await exhaustBudget(session, 1000)
    // 降级后的续跑不再起回合：避免进入 10 秒「等回合开始」轮询
    session.retryTurn.mockResolvedValue(false)
    await vi.advanceTimersByTimeAsync(180_000)
    expect(probeMock).toHaveBeenCalledTimes(1)
    expect(session.setModel).toHaveBeenCalledTimes(1)

    // 固定 3 分钟后再探一次
    await vi.advanceTimersByTimeAsync(180_000)
    expect(probeMock).toHaveBeenCalledTimes(2)
    expect(session.setModel).toHaveBeenCalledTimes(1)
  })

  it('探测凭据失败后停止，不再重试', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.autoRetryModelFallback = true
    settings.autoRetryRecoverOriginal = true
    settings.retryErrorCodes = [429]
    settings.retryMaxAttempts = 1
    settings.retryIntervalSeconds = 1
    settings.modelChoiceStats = {
      'p/a': { count: 9, lastAt: 1 },
      'p/b': { count: 5, lastAt: 1 },
    }
    const session = fallbackSession('p/a', ['a', 'b'])
    attachAutoRetry(session)
    probeMock.mockResolvedValue({ ok: false, kind: 'auth', status: 401, latencyMs: 5, message: 'HTTP 401' })

    await exhaustBudget(session, 1000)
    // 降级后的续跑不再起回合：避免进入 10 秒「等回合开始」轮询
    session.retryTurn.mockResolvedValue(false)
    await vi.advanceTimersByTimeAsync(180_000)
    expect(session.state.messages.some((message) => message.text.includes('停止探测'))).toBe(true)

    await vi.advanceTimersByTimeAsync(1_800_000)
    expect(probeMock).toHaveBeenCalledTimes(1)
  })

  it('探测恢复时正在跑 B 的回合：主动中断、切回并续跑', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.autoRetryModelFallback = true
    settings.autoRetryRecoverOriginal = true
    settings.retryErrorCodes = [429]
    settings.retryMaxAttempts = 1
    settings.retryIntervalSeconds = 1
    settings.modelChoiceStats = {
      'p/a': { count: 9, lastAt: 1 },
      'p/b': { count: 5, lastAt: 1 },
    }
    const session = fallbackSession('p/a', ['a', 'b'])
    attachAutoRetry(session)

    await exhaustBudget(session, 1000)
    session.retryTurn.mockResolvedValue(false)
    probeMock.mockResolvedValue({ ok: true, kind: 'ok', status: 200, latencyMs: 12, message: 'HTTP 200' })
    // 探测到点时 B 正在跑一个回合
    session.state.status.streaming = true

    await vi.advanceTimersByTimeAsync(180_000)
    await vi.advanceTimersByTimeAsync(500)

    expect(session.abort).toHaveBeenCalledTimes(1)
    expect(session.setModel).toHaveBeenLastCalledWith('p/a')
    expect(session.state.messages.some((message) => message.text.includes('中断'))).toBe(true)
  })

  it('恢复开关关闭时不探测', async () => {
    const settings = useOmpSettingsStore()
    settings.autoRetryEnabled = true
    settings.autoRetryModelFallback = true
    settings.autoRetryRecoverOriginal = false
    settings.retryErrorCodes = [429]
    settings.retryMaxAttempts = 1
    settings.retryIntervalSeconds = 1
    settings.modelChoiceStats = {
      'p/a': { count: 9, lastAt: 1 },
      'p/b': { count: 5, lastAt: 1 },
    }
    const session = fallbackSession('p/a', ['a', 'b'])
    attachAutoRetry(session)

    await exhaustBudget(session, 1000)
    // 降级后的续跑不再起回合：避免进入 10 秒「等回合开始」轮询
    session.retryTurn.mockResolvedValue(false)
    await vi.advanceTimersByTimeAsync(400_000)

    expect(probeMock).not.toHaveBeenCalled()
  })
})

describe('切模型后的界面状态同步', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    resetAutoRetryForTest()
    vi.useFakeTimers()
  })

  afterEach(() => {
    resetAutoRetryForTest()
    vi.useRealTimers()
  })

  it('状态晚到时轮询刷新，直到与目标模型一致', async () => {
    const session = fakeSession()
    session.state.status.model = 'p/a'
    let calls = 0
    session.refreshState.mockImplementation(async () => {
      calls += 1
      if (calls >= 3) session.state.status.model = 'p/b'
    })

    const pending = syncModelView(session, 'p/b')
    await vi.advanceTimersByTimeAsync(2_000)

    expect(await pending).toBe(true)
    expect(session.refreshState).toHaveBeenCalledTimes(3)
  })

  it('始终不同步时返回 false 并提示', async () => {
    const session = fakeSession()
    session.state.status.model = 'p/a'

    const pending = syncModelView(session, 'p/b')
    await vi.advanceTimersByTimeAsync(5_000)

    expect(await pending).toBe(false)
    expect(toast).toHaveBeenCalled()
  })
})
