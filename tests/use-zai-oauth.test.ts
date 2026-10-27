/**
 * `useZaiOauth`：z.ai 站 OAuth 登录取 Key 的纯逻辑层。
 *
 * 抽成 composable 就是为了这里——轮询节奏（setInterval + 截止时间）可以逐拍驱动，
 * 不用 fake timers（ModelsPanel 挂载期挂着真实定时器，虚拟时间会和它们互斥）。
 *
 * 锁定的契约：
 * 1. start → zaiOauthStart → openExternalUrl(authorizeUrl)，并进入 busy；
 * 2. pending 不回调、不停轮询；done 回调一次并停止；
 * 3. failed 回调中文原因并停止；
 * 4. start 失败（含网络错误）直接走 onFailed；
 * 5. 超过总上限走 onFailed('timeout')；
 * 6. 单次 poll 抛异常不判死流程（下一拍继续）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { useZaiOauth, ZAI_POLL_INTERVAL_MS, ZAI_POLL_MAX_MS, type ZaiOauthOutcome } from '@/composables/useZaiOauth'
import { openExternalUrl, zaiOauthPoll, zaiOauthStart } from '@/api/omp/commands'

enableAutoUnmount(afterEach)

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    zaiOauthStart: vi.fn(),
    zaiOauthPoll: vi.fn(),
    openExternalUrl: vi.fn(),
  }
})

setupMyUII18n(i18n)

/** 把 composable 装进一个最小宿主：需要 setup 上下文（onBeforeUnmount） */
function mountSession(
  onDone: (outcome: ZaiOauthOutcome) => void,
  onFailed: (r: string) => void,
  providerId = 'zhipu-coding-plan',
) {
  let session: ReturnType<typeof useZaiOauth> | null = null
  const Host = defineComponent({
    setup() {
      session = useZaiOauth(onDone, onFailed, () => providerId)
      return () => h('div')
    },
  })
  const wrapper = mount(Host)
  // TS 收窄：setup 同步跑完，session 必然已赋值
  return { wrapper, session: session as unknown as ReturnType<typeof useZaiOauth> }
}

const AUTHORIZE = 'https://chat.z.ai/oauth?flow=abc'

beforeEach(() => {
  vi.mocked(zaiOauthStart).mockReset()
  vi.mocked(zaiOauthPoll).mockReset()
  vi.mocked(openExternalUrl).mockReset()
  vi.mocked(zaiOauthStart).mockResolvedValue({ authorizeUrl: AUTHORIZE })
  vi.mocked(openExternalUrl).mockResolvedValue(undefined)
  vi.mocked(zaiOauthPoll).mockResolvedValue({ status: 'pending', account: '', plans: [] })
})

describe('useZaiOauth', () => {
  it('start 打开授权页并进入 busy', async () => {
    const onDone = vi.fn()
    const onFailed = vi.fn()
    const { session, wrapper } = mountSession(onDone, onFailed)

    await session.start()

    expect(zaiOauthStart).toHaveBeenCalledOnce()
    // 默认走国内站：选错 provider 会让授权成功后仍拿不到可用凭据
    // 第二个参数是供应商 id：会话按它的账号档案落库（不传就写进别家的桶）
    expect(zaiOauthStart).toHaveBeenCalledWith('bigmodel', 'zhipu-coding-plan')
    expect(openExternalUrl).toHaveBeenCalledWith(AUTHORIZE)
    expect(session.busy.value).toBe(true)
    expect(onFailed).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('国际站账号显式传 zai', async () => {
    const { session, wrapper } = mountSession(vi.fn(), vi.fn())
    await session.start('zai')
    expect(zaiOauthStart).toHaveBeenCalledWith('zai', 'zhipu-coding-plan')
    wrapper.unmount()
  })

  it('pending 不回调；done 回调一次并停止轮询', async () => {
    const onDone = vi.fn()
    const onFailed = vi.fn()
    const { session, wrapper } = mountSession(onDone, onFailed)

    await session.start()
    // 第一拍还在等
    await session.tick()
    expect(onDone).not.toHaveBeenCalled()
    expect(session.busy.value).toBe(true)

    // 第二拍授权完成
    vi.mocked(zaiOauthPoll).mockResolvedValue({
      status: 'done',
      apiKey: 'd340070007.secret',
      account: 'user@example.com',
      plans: [],
    })
    await session.tick()
    expect(onDone).toHaveBeenCalledOnce()
    expect(onDone.mock.calls[0][0].apiKey).toBe('d340070007.secret')
    expect(session.busy.value).toBe(false)
    expect(session.key.value).toBe('d340070007.secret')
    expect(session.account.value).toBe('user@example.com')
    wrapper.unmount()
  })

  it('failed 带中文原因回调并停止', async () => {
    const onDone = vi.fn()
    const onFailed = vi.fn()
    const { session, wrapper } = mountSession(onDone, onFailed)
    await session.start()

    vi.mocked(zaiOauthPoll).mockResolvedValue({
      status: 'failed',
      account: '',
      plans: [],
      error: '授权失败：用户拒绝',
    })
    await session.tick()

    expect(onFailed).toHaveBeenCalledWith('授权失败：用户拒绝')
    expect(onDone).not.toHaveBeenCalled()
    expect(session.busy.value).toBe(false)
    // key 保持空：失败不能污染输入框
    expect(session.key.value).toBe('')
    wrapper.unmount()
  })

  it('start 失败直接走 onFailed，不进轮询', async () => {
    vi.mocked(zaiOauthStart).mockRejectedValue(new Error('发起授权失败：上游超时'))
    const onDone = vi.fn()
    const onFailed = vi.fn()
    const { session, wrapper } = mountSession(onDone, onFailed)

    await session.start()

    expect(onFailed).toHaveBeenCalledWith('发起授权失败：上游超时')
    expect(openExternalUrl).not.toHaveBeenCalled()
    expect(session.busy.value).toBe(false)
    wrapper.unmount()
  })

  it('超过总上限走 timeout 分支', async () => {
    const onDone = vi.fn()
    const onFailed = vi.fn()
    const { session, wrapper } = mountSession(onDone, onFailed)
    await session.start()

    // 把 deadline 推到过去：模拟 5 分钟已过
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + ZAI_POLL_MAX_MS + 1000)
    await session.tick()

    expect(onFailed).toHaveBeenCalledWith('timeout')
    expect(session.busy.value).toBe(false)
    vi.mocked(Date.now).mockRestore()
    wrapper.unmount()
  })

  it('单次 poll 抛异常不判死流程', async () => {
    const onDone = vi.fn()
    const onFailed = vi.fn()
    const { session, wrapper } = mountSession(onDone, onFailed)
    await session.start()

    vi.mocked(zaiOauthPoll).mockRejectedValueOnce(new Error('network down'))
    await session.tick()
    // 既没成功也没失败，且仍在等（真实时序里下一拍会再问）
    expect(onDone).not.toHaveBeenCalled()
    expect(onFailed).not.toHaveBeenCalled()
    expect(session.busy.value).toBe(true)
    wrapper.unmount()
  })

  it('轮询间隔与上限是约定值（改这两个数等于改授权体验）', () => {
    expect(ZAI_POLL_INTERVAL_MS).toBe(2000)
    expect(ZAI_POLL_MAX_MS).toBe(300_000)
  })
})