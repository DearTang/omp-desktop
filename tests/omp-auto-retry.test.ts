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

import { toast } from '@/components/MyUI'
import { createTranscriptState, extractErrorStatus } from '@/services/omp/transcript'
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
  validateBlockRule,
} from '@/services/omp/auto-retry'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { OmpSession } from '@/services/omp/rpc-client'

/** 轻量会话替身：只带引擎读到的字段 */
function fakeSession(tabId = 'tab-1') {
  const state = createTranscriptState()
  return {
    tabId,
    isDisposed: false,
    state,
    retryTurn: vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true),
    prompt: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  } as unknown as OmpSession & {
    retryTurn: Mock<(...args: unknown[]) => Promise<boolean>>
    prompt: Mock<(...args: unknown[]) => Promise<void>>
  }
}

/** 让会话进入「刚以错误收尾」状态（引擎读 status 判定）；detail 为报文原文，供拦截规则匹配 */
function failTurn(session: ReturnType<typeof fakeSession>, code: number, at = Date.now(), detail = '') {
  session.state.status.lastRunFailed = true
  session.state.status.lastErrorStatus = code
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
