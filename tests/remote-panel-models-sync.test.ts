/**
 * 远程控制面板的模型配置同步区块：开关、密钥框、两个按钮、冲突提示。
 *
 * 与 tests/omp-gc-panel.test.ts 同款手法——mount 真组件、mock IPC 与确认框边界，
 * 断言模板把数据接上了。这里盯的是「新增区块真的渲染出来、按钮真的调命令」，
 * 因为那类错编译期不报、只在真机上表现为「面板上什么都没有」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from '@/components/MyUI'
import RemoteControlPanel from '@/views/settings/components/RemoteControlPanel.vue'
import * as commands from '@/api/omp/commands'
import type { RemoteSnapshot } from '@/api/omp/types'

const overlayMocks = vi.hoisted(() => ({
  confirmDialog: vi.fn<(options: unknown) => Promise<boolean>>(),
  toast: vi.fn(),
}))

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return {
    ...actual,
    confirmDialog: (options: unknown) => overlayMocks.confirmDialog(options),
    toast: (message: string, options?: unknown) => overlayMocks.toast(message, options),
  }
})

vi.mock('@/api/omp/commands', () => ({
  remoteSnapshot: vi.fn(),
  remoteUpdateConfig: vi.fn(),
  remoteSetEnabled: vi.fn(),
  remoteRefresh: vi.fn(),
  remoteResetEnrollment: vi.fn(),
  remoteSetCode: vi.fn(),
  remoteSetModelsSyncEnabled: vi.fn(),
  remoteSetModelsSyncKey: vi.fn(),
  remoteModelsPull: vi.fn(),
  remoteModelsPush: vi.fn(),
}))

setupMyUII18n(i18n)

function snapshot(over: Partial<RemoteSnapshot['config']> = {}): RemoteSnapshot {
  return {
    config: {
      relayUrl: 'wss://remote.example.com/ws',
      deviceId: 'ompdesktop-x',
      deviceSecret: 'code',
      enrolled: true,
      enabled: true,
      codeMode: 'auto',
      customCode: '',
      roomTtlDays: 30,
      viewOnly: false,
      enrollId: 'omp-1a2b3c4d',
      modelsSyncEnabled: false,
      modelsSyncKeySet: false,
      sessionSyncEnabled: false,
      sessionSyncKeySet: false,
      ...over,
    },
    phase: 'running',
    link: { room: 'r1', key: 'k1', publicKey: 'PUBLIC KEY', url: 'https://remote.example.com/r/r1#k1' },
    linkExpiresAt: 0,
    viewOnly: false,
    code: '',
    phones: 0,
    clientVersion: '',
    message: '',
    tabs: [],
  }
}

/**
 * 挂载后等快照回填。onMounted 里那次 await 之后还有一次 render，
 * 一次 flushPromises 不够——面板会停在「未开启」的空态。
 */
async function mountReady(next: RemoteSnapshot) {
  vi.mocked(commands.remoteSnapshot).mockResolvedValue(next)
  const pinia = createPinia()
  setActivePinia(pinia)
  const wrapper = mount(RemoteControlPanel, {
    global: { plugins: [i18n, ElementPlus, pinia] },
  })
  await flushPromises()
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  // revision 记账落在 localStorage：不清的话上一个用例写入的 5 会带到下一个，
  // 表现为「推送带了一个莫名的 baseRevision」
  localStorage.clear()
  overlayMocks.confirmDialog.mockReset().mockResolvedValue(true)
  overlayMocks.toast.mockReset()
  vi.mocked(commands.remoteSetModelsSyncEnabled).mockResolvedValue(snapshot())
  vi.mocked(commands.remoteSetModelsSyncKey).mockResolvedValue(snapshot())
})

afterEach(() => {
  vi.clearAllMocks()
})


/**
 * 取得模型同步那个开关。
 *
 * 面板上有多个 MyToggle（只读 / 启用 / 模型同步 / 会话同步），
 * 用 `at(-1)` 取会随新增开关静默取错——必须按类名定位。
 */
function modelsSyncToggle(wrapper: VueWrapper) {
  const toggle = wrapper.findComponent({ name: 'MyToggle' }).exists()
    ? wrapper.findAllComponents({ name: 'MyToggle' }).find((item) => item.classes('models-sync-toggle'))
    : undefined
  expect(toggle).toBeDefined()
  return toggle!
}

describe('RemoteControlPanel 模型配置同步', () => {
  it('远程未开启时不渲染同步区块', async () => {
    const wrapper = await mountReady(snapshot({ enabled: false }))
    expect(wrapper.text()).not.toContain('模型配置同步')
    wrapper.unmount()
  })

  it('远程开启后渲染同步标题与开关，但未开启时不显示密钥框与按钮', async () => {
    const wrapper = await mountReady(snapshot())
    const text = wrapper.text()
    expect(text).toContain('模型配置同步')
    expect(text).toContain('启用同步')
    // 同步未开时密钥框与两个按钮不出现：不给一个用不了的功能占地方
    expect(text).not.toContain('同步密钥')
    expect(text).not.toContain('拉取共享配置')
    wrapper.unmount()
  })

  it('同步开启后出现密钥框、两个操作按钮与同步时间', async () => {
    const wrapper = await mountReady(snapshot({ modelsSyncEnabled: true, modelsSyncKeySet: true }))
    const text = wrapper.text()
    expect(text).toContain('同步密钥')
    expect(text).toContain('拉取共享配置')
    expect(text).toContain('推送本机配置')
    expect(text).toContain('尚未同步')
    // 已设置时的占位文案走 input 的 placeholder 属性，不在 text() 里
    const keyInput = wrapper.find('.sync-key-input input')
    expect(keyInput?.attributes('placeholder')).toContain('留空表示不变')
    wrapper.unmount()
  })

  it('开启同步走一次性确认框，确认后才落盘', async () => {
    const wrapper = await mountReady(snapshot())
    await modelsSyncToggle(wrapper).vm.$emit('update:modelValue', true)
    await flushPromises()
    expect(overlayMocks.confirmDialog).toHaveBeenCalledTimes(1)
    // 确认文案必须点明「含 API Key」与「密钥丢失不可恢复」两个代价
    const options = overlayMocks.confirmDialog.mock.calls[0]?.[0] as { message?: string } | undefined
    expect(options?.message).toContain('API Key')
    expect(options?.message).toContain('丢失')
    expect(commands.remoteSetModelsSyncEnabled).toHaveBeenCalledWith(true)
    wrapper.unmount()
  })

  it('取消开启确认时不落盘', async () => {
    overlayMocks.confirmDialog.mockResolvedValue(false)
    const wrapper = await mountReady(snapshot())
    await modelsSyncToggle(wrapper).vm.$emit('update:modelValue', true)
    await flushPromises()
    expect(overlayMocks.confirmDialog).toHaveBeenCalledTimes(1)
    expect(commands.remoteSetModelsSyncEnabled).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('关闭同步不需要确认框（收紧权限不该设门槛）', async () => {
    const wrapper = await mountReady(snapshot({ modelsSyncEnabled: true }))
    await modelsSyncToggle(wrapper).vm.$emit('update:modelValue', false)
    await flushPromises()
    expect(overlayMocks.confirmDialog).not.toHaveBeenCalled()
    expect(commands.remoteSetModelsSyncEnabled).toHaveBeenCalledWith(false)
    wrapper.unmount()
  })

  it('拉取按钮先弹摘要确认，确认后调 pullModels 并报合并数', async () => {
    vi.mocked(commands.remoteModelsPull).mockResolvedValue({
      imported: 3,
      revision: 5,
      updatedAt: 1700000000000,
      updatedBy: 'dev-a',
    })
    const wrapper = await mountReady(snapshot({ modelsSyncEnabled: true, modelsSyncKeySet: true }))
    const pull = wrapper.findAll('button').find((b) => b.text().includes('拉取共享配置'))
    expect(pull, '应有用文字标识的拉取按钮').toBeTruthy()
    await pull!.trigger('click')
    await flushPromises()
    await flushPromises()
    expect(overlayMocks.confirmDialog).toHaveBeenCalledTimes(1)
    expect(commands.remoteModelsPull).toHaveBeenCalled()
    // 结果陈述走 toast：成功 = 「已合并 N 个供应商」
    expect(overlayMocks.toast).toHaveBeenCalledWith(
      expect.stringContaining('3'),
      expect.objectContaining({ type: 'success' }),
    )
    wrapper.unmount()
  })

  it('取消拉取确认时一个请求都不发', async () => {
    overlayMocks.confirmDialog.mockResolvedValue(false)
    const wrapper = await mountReady(snapshot({ modelsSyncEnabled: true, modelsSyncKeySet: true }))
    await wrapper.findAll('button').find((b) => b.text().includes('拉取共享配置'))!.trigger('click')
    await flushPromises()
    expect(commands.remoteModelsPull).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('推送撞冲突时弹覆盖确认框，确认后带 force 重推', async () => {
    vi.mocked(commands.remoteModelsPush)
      .mockResolvedValueOnce({
        revision: 5,
        at: 1700000000000,
        conflict: { revision: 5, updatedAt: 1700000000000, updatedBy: 'dev-b' },
      })
      .mockResolvedValueOnce({ revision: 6, at: 1700000001000, conflict: null })
    const wrapper = await mountReady(snapshot({ modelsSyncEnabled: true, modelsSyncKeySet: true }))
    await wrapper.findAll('button').find((b) => b.text().includes('推送本机配置'))!.trigger('click')
    await flushPromises()
    await flushPromises()
    // 第一次不带 force；冲突确认框过后第二次带 force
    expect(commands.remoteModelsPush).toHaveBeenCalledTimes(2)
    expect(vi.mocked(commands.remoteModelsPush).mock.calls[0]).toEqual([0, false])
    expect(vi.mocked(commands.remoteModelsPush).mock.calls[1]).toEqual([0, true])
    wrapper.unmount()
  })

  it('推送被用户取消覆盖时不发第二次', async () => {
    vi.mocked(commands.remoteModelsPush).mockResolvedValue({
      revision: 5,
      at: 1700000000000,
      conflict: { revision: 5, updatedAt: 1700000000000, updatedBy: 'dev-b' },
    })
    // 第一次（推送确认）放行，第二次（覆盖确认）拒绝
    overlayMocks.confirmDialog.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    const wrapper = await mountReady(snapshot({ modelsSyncEnabled: true, modelsSyncKeySet: true }))
    await wrapper.findAll('button').find((b) => b.text().includes('推送本机配置'))!.trigger('click')
    await flushPromises()
    await flushPromises()
    expect(commands.remoteModelsPush).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('同步密钥失焦即存，留空则不发命令', async () => {
    const wrapper = await mountReady(snapshot({ modelsSyncEnabled: true }))
    const keyInput = wrapper.find('.sync-key-input input')
    expect(keyInput.exists(), '应有密码型同步密钥输入框').toBe(true)
    // 空值失焦：不发命令（「留空即保持原值」）
    await keyInput.trigger('blur')
    await flushPromises()
    expect(commands.remoteSetModelsSyncKey).not.toHaveBeenCalled()
    // 填了值失焦：落盘。el-input 的 v-model 听 input 事件，直接 setValue
    // 对 Vue 的 ref 不生效，必须照用户打字那样逐字符触发。
    await keyInput.setValue('my-passphrase')
    await keyInput.trigger('input')
    await flushPromises()
    await keyInput.trigger('blur')
    await flushPromises()
    expect(commands.remoteSetModelsSyncKey).toHaveBeenCalledWith('my-passphrase')
    wrapper.unmount()
  })
})
