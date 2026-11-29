/**
 * 模型管理 · 控制台账号登录（配额 / 积分 / 重置券的凭据）。
 *
 * 守的是消费者看得见的行为：
 * 1. 只有 MiniMax / 智谱端点出现账号行，其它供应商完全不发请求；
 * 2. 已登录时显示脱敏账号与「重新登录」，未登录时显示「登录账号」；
 * 3. 点击后按 Rust 解析出的档案打开登录窗口（同一家第二个账号用各自的档案）；
 * 4. 切换供应商后旧账号立刻消失（不把上一家的账号挂在新供应商上）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { MyButton } from '@/components/MyUI'
import { useAccountLogin } from '@/composables/useAccountLogin'
import { accountTokenStatus, openLoginCapture, quotaLoginProfile } from '@/api/omp/commands'
import type { AccountLoginSession, AccountLoginTarget } from '@/composables/useAccountLogin'

enableAutoUnmount(afterEach)

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    quotaLoginProfile: vi.fn(),
    accountTokenStatus: vi.fn(),
    openLoginCapture: vi.fn(),
  }
})

vi.mock('@/api/omp/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/bridge')>()
  return { ...actual, canInvokeCommands: vi.fn(() => true) }
})

setupMyUII18n(i18n)

const t = (key: string) => String(i18n.global.t(key))

/** 复刻 ModelsPanel 里那一段：徽标 + 账号 + 登录按钮 */
function mountRow(target: AccountLoginTarget): { wrapper: VueWrapper; session: AccountLoginSession } {
  let session: AccountLoginSession | null = null
  const Host = defineComponent({
    setup() {
      session = useAccountLogin(
        () => target,
        () => undefined,
      )
      void session.refresh()
      return () =>
        session!.preset.value
          ? h('div', [
              h('span', { class: 'badge' }, session!.state.value === 'valid' ? t('omp.accountLoginStateValid') : t('omp.accountLoginStateNone')),
              h('span', { class: 'account' }, session!.account.value),
              h(
                MyButton,
                { size: 'small', loading: session!.busy.value, onClick: () => void session!.start() },
                () => (session!.state.value === 'valid' ? t('omp.accountLoginAgain') : t('omp.accountLogin')),
              ),
            ])
          : h('div')
    },
  })
  return { wrapper: mount(Host, { global: { plugins: [i18n] } }), session: session! }
}

const minimax: AccountLoginTarget = { id: 'minimax', baseUrl: 'https://api.minimaxi.com/v1', api: 'openai-completions' }
const minimaxSecond: AccountLoginTarget = { id: 'minimax-wu', baseUrl: 'https://api.minimaxi.com/v1', api: 'openai-completions' }
const zhipu: AccountLoginTarget = {
  id: 'zhipu-wu',
  baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
  api: 'openai-completions',
}
const other: AccountLoginTarget = { id: 'mine', baseUrl: 'https://api.example.com/v1', api: 'openai-completions' }

beforeEach(() => {
  vi.mocked(quotaLoginProfile).mockReset()
  vi.mocked(accountTokenStatus).mockReset()
  vi.mocked(openLoginCapture).mockReset()
  vi.mocked(quotaLoginProfile).mockImplementation(async (_preset, providerId) => ({ profile: providerId, template: 'minimax' }) as never)
  vi.mocked(accountTokenStatus).mockResolvedValue({})
  vi.mocked(openLoginCapture).mockResolvedValue(undefined)
})

describe('模型管理 · 控制台账号登录', () => {
  it('MiniMax 端点：未登录时显示「登录账号」，不发任何捕获请求', async () => {
    const { wrapper } = mountRow(minimax)
    await flushPromises()

    expect(wrapper.find('.badge').text()).toBe(t('omp.accountLoginStateNone'))
    expect(wrapper.text()).toContain(t('omp.accountLogin'))
    expect(quotaLoginProfile).toHaveBeenCalledWith('minimax-coding-plan', 'minimax', '')
    expect(openLoginCapture).not.toHaveBeenCalled()
  })

  it('已登录：显示脱敏账号与「重新登录」', async () => {
    vi.mocked(quotaLoginProfile).mockResolvedValue({ profile: 'minimax', template: 'minimax' } as never)
    vi.mocked(accountTokenStatus).mockResolvedValue({ minimax: { capturedAt: '2026-11-28T01:00:00Z', accountLabel: 'a***@example.com' } })

    const { wrapper } = mountRow(minimax)
    await flushPromises()

    expect(wrapper.find('.account').text()).toBe('a***@example.com')
    expect(wrapper.text()).toContain(t('omp.accountLoginAgain'))
  })

  it('智谱端点走自己的配额线（zhipu-coding-plan）', async () => {
    const { wrapper } = mountRow(zhipu)
    await flushPromises()

    // 档案 id 由 Rust 解析：这里只锁「传了正确的预设与 provider」
    expect(quotaLoginProfile).toHaveBeenCalledWith('zhipu-coding-plan', 'zhipu-wu', '')
  })

  it('点击登录：用解析出的档案与模板打开登录窗口', async () => {
    vi.mocked(quotaLoginProfile).mockResolvedValue({ profile: 'minimax-wu', template: 'minimax' } as never)
    const { wrapper } = mountRow(minimaxSecond)
    await flushPromises()

    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(openLoginCapture).toHaveBeenCalledWith('minimax-wu', 'minimax')
  })

  it('其它供应商：不渲染账号行，也不发任何请求', async () => {
    const { wrapper, session } = mountRow(other)
    await flushPromises()

    expect(session.preset.value).toBeNull()
    expect(wrapper.find('.badge').exists()).toBe(false)
    expect(quotaLoginProfile).not.toHaveBeenCalled()
  })

  it('切换供应商（reset）后旧账号立刻消失', async () => {
    vi.mocked(quotaLoginProfile).mockResolvedValue({ profile: 'minimax', template: 'minimax' } as never)
    vi.mocked(accountTokenStatus).mockResolvedValue({ minimax: { capturedAt: '2026-11-28T01:00:00Z', accountLabel: 'a***@example.com' } })
    const { session, wrapper } = mountRow(minimax)
    await flushPromises()
    expect(wrapper.find('.account').text()).toBe('a***@example.com')

    session.reset()
    await flushPromises()
    expect(wrapper.find('.account').text()).toBe('')
    expect(session.state.value).toBe('none')
  })
})

/** 上面的 mountRow 使用局部 ref 值；这里再补一条「真实 Ref 切换」的用例 */
describe('模型管理 · 控制台账号登录（供应商切换）', () => {
  it('id 变化后 refresh 换到新供应商的档案', async () => {
    const target = ref<AccountLoginTarget>(minimax)
    vi.mocked(quotaLoginProfile).mockImplementation(async (_preset, providerId) => ({ profile: providerId, template: 'minimax' }) as never)
    const session = useAccountLogin(() => target.value, () => undefined)
    await session.refresh()
    expect(session.account.value).toBe('')

    target.value = minimaxSecond
    session.reset()
    await session.refresh()
    expect(quotaLoginProfile).toHaveBeenLastCalledWith('minimax-coding-plan', 'minimax-wu', '')
  })

  it('切走后的慢响应不得覆盖新供应商的账号（refresh 代数守卫）', async () => {
    const target = ref<AccountLoginTarget>(minimax)
    const slowQuota = Promise.withResolvers<{ profile: string; template: string }>()
    const fastQuota = Promise.withResolvers<{ profile: string; template: string }>()
    vi.mocked(quotaLoginProfile)
      .mockImplementationOnce(() => slowQuota.promise as never)
      .mockImplementationOnce(() => fastQuota.promise as never)
    vi.mocked(accountTokenStatus).mockResolvedValue({
      minimax: { capturedAt: '2026-11-28T01:00:00Z', accountLabel: 'first@example.com' },
      'minimax-wu': { capturedAt: '2026-11-28T02:00:00Z', accountLabel: 'second@example.com' },
    } as never)

    const session = useAccountLogin(() => target.value, () => undefined)
    const slow = session.refresh()
    target.value = minimaxSecond
    session.reset()
    const fast = session.refresh()

    fastQuota.resolve({ profile: 'minimax-wu', template: 'minimax' })
    await fast
    expect(session.account.value).toBe('second@example.com')

    // 晚到的 A 响应：修前会把 profile 改回 minimax，账号随之变回 first
    slowQuota.resolve({ profile: 'minimax', template: 'minimax' })
    await slow
    expect(session.account.value).toBe('second@example.com')
  })
})
