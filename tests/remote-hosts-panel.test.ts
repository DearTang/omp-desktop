import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import RemoteHostsPanel from '@/views/settings/components/RemoteHostsPanel.vue'
import {
  attachHermesGateway,
  detachHermesGateway,
  fingerprintRemoteHost,
  listRemoteHosts,
  probeRemoteHost,
  removeRemoteHost,
  saveRemoteHost,
} from '@/services/omp/remote-dev'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'

vi.mock('@/services/omp/remote-dev', () => ({
  listRemoteHosts: vi.fn(),
  saveRemoteHost: vi.fn(),
  probeRemoteHost: vi.fn(),
  removeRemoteHost: vi.fn(),
  importSshConfig: vi.fn(async () => []),
  attachHermesGateway: vi.fn(),
  detachHermesGateway: vi.fn(),
  fingerprintRemoteHost: vi.fn(),
  trustRemoteHost: vi.fn(),
}))

vi.mock('@/components/MyUI', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/MyUI')>()),
  confirmDialog: vi.fn(async () => true),
  toast: vi.fn(),
}))

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

const host = { id: 'host-1', name: '服务器', host: 'example.com', port: 22 }

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(listRemoteHosts).mockResolvedValue([host])
  vi.mocked(detachHermesGateway).mockResolvedValue(undefined)
  vi.mocked(saveRemoteHost).mockResolvedValue(host)
  vi.mocked(removeRemoteHost).mockResolvedValue(undefined)
})

async function mounted() {
  const pinia = createPinia()
  const wrapper = mount(RemoteHostsPanel, {
    global: { plugins: [ElementPlus, i18n, pinia] },
    attachTo: document.body,
  })
  await flushPromises()
  return { wrapper, pinia }
}

function buttonWithText(text: string): HTMLButtonElement {
  const button = Array.from(document.querySelectorAll('button')).find((item) => item.textContent?.includes(text))
  if (!button) throw new Error(`找不到按钮：${text}`)
  return button
}

describe('远程主机面板', () => {
  it('连续点击连接只建立一个隧道，不覆盖第一个 tunnelId', async () => {
    const first = Promise.withResolvers<{ tunnelId: string; wsUrl: string }>()
    vi.mocked(attachHermesGateway)
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ tunnelId: 'tunnel-2', wsUrl: 'ws://127.0.0.1/2' })
    await mounted()
    const button = buttonWithText('连接 gateway')
    button.click()
    button.click()
    first.resolve({ tunnelId: 'tunnel-1', wsUrl: 'ws://127.0.0.1/1' })
    await flushPromises()
    expect(attachHermesGateway).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('SSH 隧道已建立')
  })

  it('连接请求完成前卸载页面，返回后立即释放隧道', async () => {
    const pending = Promise.withResolvers<{ tunnelId: string; wsUrl: string }>()
    vi.mocked(attachHermesGateway).mockReturnValueOnce(pending.promise)
    const { wrapper } = await mounted()
    buttonWithText('连接 gateway').click()
    wrapper.unmount()
    pending.resolve({ tunnelId: 'late-tunnel', wsUrl: 'ws://127.0.0.1/late' })
    await flushPromises()
    expect(detachHermesGateway).toHaveBeenCalledWith('late-tunnel')
  })

  it('表单输入框与选择器都有可访问名称', async () => {
    await mounted()
    buttonWithText('添加主机').click()
    await flushPromises()
    const controls = document.querySelectorAll('.host-form input')
    expect(controls.length).toBeGreaterThanOrEqual(6)
    for (const control of controls) expect(control.getAttribute('aria-label'), control.outerHTML).toBeTruthy()
  })

  it('主机表单不再有「默认工作区」：远程项目在工作台按项目登记', async () => {
    await mounted()
    buttonWithText('添加主机').click()
    await flushPromises()
    expect(Array.from(document.querySelectorAll('.host-form input')).some((item) => item.getAttribute('aria-label') === '默认工作区')).toBe(false)
  })

  it('编辑主机弹窗可以退出：有取消按钮，取消不触发保存', async () => {
    await mounted()
    buttonWithText('添加主机').click()
    await flushPromises()
    expect(document.querySelector('.host-form')).toBeTruthy()
    // MyDialog 关闭后可能保留 DOM（v-show），所以这里验证「取消入口存在且不落盘」
    buttonWithText('取消').click()
    await flushPromises()
    expect(saveRemoteHost).not.toHaveBeenCalled()
  })

  it('首次连接探测失败时提供应用内指纹核对入口', async () => {
    vi.mocked(probeRemoteHost).mockResolvedValue({
      stage: 'host-key',
      ok: false,
      message: '服务器主机密钥尚未受信任。',
      version: null,
      recommendedVersion: null,
      workspaceValid: null,
      python3Valid: null,
    } as never)
    vi.mocked(fingerprintRemoteHost).mockResolvedValue({
      trusted: false,
      keys: [{ algorithm: 'ED25519', fingerprint: 'SHA256:abc', keyLine: 'example.com ssh-ed25519 AAAA' }],
    })
    await mounted()
    buttonWithText('添加主机').click()
    await flushPromises()
    buttonWithText('检测连接').click()
    await flushPromises()
    expect(probeRemoteHost).toHaveBeenCalled()
    buttonWithText('查看服务器指纹').click()
    await flushPromises()
    expect(fingerprintRemoteHost).toHaveBeenCalledWith(expect.any(String))
  })

  it('移除主机时级联移除它的远程项目登记，别的主机的项目保留', async () => {
    const { pinia } = await mounted()
    const projects = useOmpProjectsStore(pinia)
    projects.addRemoteProject({ hostId: 'host-1', workspace: '/srv/app', backend: 'omp' })
    projects.addRemoteProject({ hostId: 'host-2', workspace: '/srv/other', backend: 'hermes' })
    await flushPromises()

    buttonWithText('删除').click()
    await flushPromises()

    expect(removeRemoteHost).toHaveBeenCalledWith('host-1')
    expect(projects.remoteProjectKeysOfHost('host-1')).toEqual([])
    expect(projects.remoteProjectKeysOfHost('host-2')).toEqual(['remote:host-2:/srv/other'])
  })
})
