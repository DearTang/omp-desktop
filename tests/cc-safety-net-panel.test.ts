import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import CcSafetyNetPanel from '@/views/settings/components/CcSafetyNetPanel.vue'
import { i18n } from '@/languages'
import type { CcSafetyNetProposal, CcSafetyNetState } from '@/api/omp/types'

const mocks = vi.hoisted(() => ({
  state: vi.fn(),
  openGui: vi.fn(),
  createProposal: vi.fn(),
  canInvokeCommands: vi.fn(),
  isTauriRuntime: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/api/omp/commands', () => ({
  ccSafetyNetState: mocks.state,
  ccSafetyNetOpenGui: mocks.openGui,
  ccSafetyNetCreateProposal: mocks.createProposal,
}))

vi.mock('@/api/omp/bridge', () => ({
  canInvokeCommands: mocks.canInvokeCommands,
  isTauriRuntime: mocks.isTauriRuntime,
}))

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, toast: mocks.toast }
})

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

const blocked: CcSafetyNetState = {
  installed: true,
  version: '2.9.2',
  level: 'standard',
  policyPath: 'C:/Users/you/.cc-safety-net/policy.json',
  executablePath: 'C:/Users/you/.omp/plugins/node_modules/.bin/cc-safety-net.exe',
  keyConfigured: true,
  signingKeyPath: 'C:/Users/you/.omp-update-key.pem',
  probeAllowed: false,
  exactAllowPath: false,
  ruleId: 'secret.ext.pem',
  reason: 'Access to a sensitive path is not allowed.',
  detail: '发布签名私钥仍受保护。',
}

const proposal: CcSafetyNetProposal = {
  proposalPath: 'C:/Users/you/AppData/Roaming/com.argustang.ompdesktop/cc-safety-net/proposal.json',
  applyCommand: 'cc-safety-net policy apply "C:/Users/you/AppData/Roaming/com.argustang.ompdesktop/cc-safety-net/proposal.json" --global',
  checkOutput: 'Changes (1)',
}

async function mountPanel(): Promise<VueWrapper> {
  const wrapper = mount(CcSafetyNetPanel, {
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.canInvokeCommands.mockReturnValue(true)
  mocks.isTauriRuntime.mockReturnValue(true)
  mocks.state.mockResolvedValue(blocked)
  mocks.openGui.mockResolvedValue(undefined)
  mocks.createProposal.mockResolvedValue(proposal)
})

afterEach(() => {
  document.body.innerHTML = ''
})

describe('CcSafetyNetPanel', () => {
  it('展示拦截规则、版本与精确授权入口', async () => {
    const wrapper = await mountPanel()
    expect(wrapper.text()).toContain('发布签名被拦截')
    expect(wrapper.text()).toContain('2.9.2')
    expect(wrapper.text()).toContain('secret.ext.pem')
    expect(wrapper.text()).toContain(blocked.signingKeyPath)
  })

  it('生成提案后展示用户手动确认命令', async () => {
    const wrapper = await mountPanel()
    const button = wrapper.findAll('button').find((item) => item.text().includes('生成最小授权提案'))
    expect(button).toBeDefined()
    await button!.trigger('click')
    await flushPromises()
    expect(mocks.createProposal).toHaveBeenCalledOnce()
    expect(wrapper.text()).toContain(proposal.applyCommand)
    expect(wrapper.text()).toContain('确认前不会修改策略')
  })

  it('打开官方管理界面', async () => {
    const wrapper = await mountPanel()
    const button = wrapper.findAll('button').find((item) => item.text().includes('打开管理界面'))
    await button!.trigger('click')
    expect(mocks.openGui).toHaveBeenCalledOnce()
  })

  it('已授权时不展示拦截态', async () => {
    mocks.state.mockResolvedValue({ ...blocked, probeAllowed: true, exactAllowPath: true, ruleId: null })
    const wrapper = await mountPanel()
    expect(wrapper.text()).toContain('发布签名已放行')
    expect(wrapper.text()).not.toContain('发布签名被拦截')
  })

  it('未配置签名私钥时给出明确状态', async () => {
    mocks.state.mockResolvedValue({ ...blocked, keyConfigured: false, signingKeyPath: null, probeAllowed: false })
    const wrapper = await mountPanel()
    expect(wrapper.text()).toContain('未配置签名私钥')
    expect(wrapper.text()).not.toContain('发布签名已放行')
  })

  it('未安装时不显示版本与拦截规则', async () => {
    mocks.state.mockResolvedValue({ ...blocked, installed: false, keyConfigured: false, signingKeyPath: null, version: null })
    const wrapper = await mountPanel()
    expect(wrapper.text()).toContain('未安装')
  })

  it('远程网页有命令通道也不是桌面壳，不调用本机探测', async () => {
    mocks.isTauriRuntime.mockReturnValue(false)
    const wrapper = await mountPanel()
    expect(mocks.state).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('仅适用于桌面本机')
    expect(wrapper.text()).toContain('仅桌面本机')
    expect(wrapper.text()).not.toContain('检查中')
    expect(wrapper.findAll('button')).toHaveLength(0)
  })
})
