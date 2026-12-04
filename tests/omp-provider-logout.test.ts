import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import ProviderLogoutDialog from '@/views/settings/components/ProviderLogoutDialog.vue'
import { createTranscriptState } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'

const mocks = vi.hoisted(() => ({ confirmDialog: vi.fn(), toast: vi.fn() }))
vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, confirmDialog: mocks.confirmDialog, toast: mocks.toast }
})

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

const provider = { id: 'anthropic', name: 'Anthropic', available: true, authenticated: true }
const account = { credentialId: 1, provider: 'anthropic', label: 'OAuth', detail: '', type: 'oauth' as const, active: true }

function makeSession(result: { remainingSource?: string; signOutError?: string }) {
  return {
    state: createTranscriptState(),
    logoutAccounts: vi.fn().mockResolvedValue([account]),
    logoutProvider: vi.fn().mockResolvedValue(result),
  }
}

async function mountDialog(session: { state: ReturnType<typeof createTranscriptState>; logoutAccounts: ReturnType<typeof vi.fn>; logoutProvider: ReturnType<typeof vi.fn> }) {
  const wrapper = mount(ProviderLogoutDialog, {
    props: { modelValue: true, session: session as unknown as OmpSession, provider },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  document.body.innerHTML = ''
  vi.clearAllMocks()
  mocks.confirmDialog.mockResolvedValue(true)
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('Provider 登出的远端撤销结果', () => {
  it('本地删除成功但远端撤销失败时给出独立警告', async () => {
    const session = makeSession({ signOutError: 'revocation denied' })
    const wrapper = await mountDialog(session)
    const remove = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('删除'))
    expect(remove).toBeTruthy()
    remove!.click()
    await flushPromises()
    expect(session.logoutProvider).toHaveBeenCalledWith('anthropic', 1)
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('本地凭据已删除，但供应商未能确认远端撤销'), { type: 'warning' })
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('revocation denied'), { type: 'warning' })
  })

  it('完全登出时不显示撤销失败警告', async () => {
    const session = makeSession({})
    const wrapper = await mountDialog(session)
    const remove = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('删除'))
    remove!.click()
    await flushPromises()
    expect(mocks.toast).not.toHaveBeenCalledWith(expect.stringContaining('未能确认远端撤销'), expect.anything())
  })
})
