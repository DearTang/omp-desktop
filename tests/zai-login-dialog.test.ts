/**
 * Coding Plan 通道的登录面板（ZaiLoginPanel）。
 *
 * 直接挂面板而不是套了 MyDialog 的壳：壳把内容 teleport 到 body，挂壳的用例
 * 摸不到内部节点（项目里 ProviderLoginPanel 也是这么单独测的）。
 *
 * 锁定的契约：
 * 1. 打开时默认选中「国内版（bigmodel）」——两站是不同 OAuth provider，选错会让
 *    授权成功后仍拿不到可用凭据（2026-10-12 实测踩坑）；
 * 2. 点登录 → `zaiOauthStart(site)` 带上选中的站点；
 * 3. start 失败 → toast 提示，且不去开浏览器。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import ZaiLoginPanel from '@/views/settings/components/ZaiLoginPanel.vue'
import { toast } from '@/components/MyUI'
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
vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, toast: vi.fn() }
})

setupMyUII18n(i18n)
const t = (key: string) => String(i18n.global.t(key))

function mountPanel(providerId = 'zhipu-coding-plan'): VueWrapper {
  return mount(ZaiLoginPanel, {
    props: { open: true, providerId },
    global: { plugins: [i18n] },
  })
}

function siteOptions(wrapper: VueWrapper) {
  return wrapper.findAll('.zai-login-option')
}
function loginButton(wrapper: VueWrapper) {
  return wrapper.findAll('button').find((b) => b.text().includes(t('omp.zaiLoginButton')))
}

beforeEach(() => {
  vi.mocked(toast).mockClear()
  vi.mocked(zaiOauthStart).mockReset()
  vi.mocked(zaiOauthPoll).mockReset()
  vi.mocked(openExternalUrl).mockReset()
  vi.mocked(zaiOauthStart).mockResolvedValue({ authorizeUrl: 'https://bigmodel.cn/login?appId=zcode' })
  vi.mocked(openExternalUrl).mockResolvedValue(undefined)
  vi.mocked(zaiOauthPoll).mockResolvedValue({ status: 'pending', account: '', plans: [] })
})

describe('ZaiLoginPanel', () => {
  it('打开即默认国内版站点（两站 provider 不同，选错就拿不到可用凭据）', async () => {
    const wrapper = mountPanel()
    const options = siteOptions(wrapper)
    expect(options.length).toBe(2)
    expect(options[0]!.classes()).toContain('is-active')
    expect(options[0]!.attributes('aria-checked')).toBe('true')
    expect(options[1]!.attributes('aria-checked')).toBe('false')
  })

  it('切到国际版后点登录，把 zai 站点传给 start', async () => {
    const wrapper = mountPanel()
    await siteOptions(wrapper)[1]!.trigger('click')
    expect(siteOptions(wrapper)[1]!.attributes('aria-checked')).toBe('true')

    await loginButton(wrapper)!.trigger('click')
    await flushPromises()
    expect(zaiOauthStart).toHaveBeenCalledWith('zai', 'zhipu-coding-plan')
    expect(openExternalUrl).toHaveBeenCalledWith('https://bigmodel.cn/login?appId=zcode')
  })

  it('默认站点下点登录，传给 start 的是 bigmodel', async () => {
    const wrapper = mountPanel()
    await loginButton(wrapper)!.trigger('click')
    await flushPromises()
    expect(zaiOauthStart).toHaveBeenCalledWith('bigmodel', 'zhipu-coding-plan')
  })

  it('start 失败时 toast 提示且不打开浏览器', async () => {
    vi.mocked(zaiOauthStart).mockRejectedValue(new Error('发起授权失败：上游超时'))
    const wrapper = mountPanel()
    await loginButton(wrapper)!.trigger('click')
    await flushPromises()
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('发起授权失败：上游超时'), { type: 'warning' })
    expect(openExternalUrl).not.toHaveBeenCalled()
  })
})