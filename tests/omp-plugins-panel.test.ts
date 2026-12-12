import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import PluginsPanel from '@/views/settings/components/PluginsPanel.vue'
import { invokeMock } from '@/api/omp/mock'
import { i18n } from '@/languages'
import type { PluginCommandResult, PluginSecurityStatus, SkillSecurityState, SkillScanOutcome } from '@/api/omp/types'
import type { SkillCatalogUserPatch } from '@/config/skillCatalog'
import type { PluginUpdateItem } from '@/composables/usePluginUpdates'

const commandMocks = vi.hoisted(() => ({
  listPlugins: vi.fn(),
  listPluginMarketplaces: vi.fn(),
  listMarketplacePlugins: vi.fn(),
  getSkillCatalogPatch: vi.fn(),
  setSkillCatalogPatch: vi.fn(),
  skillSecurityState: vi.fn(),
  installPlugin: vi.fn(),
  runSkillRepair: vi.fn(),
  rollbackSkillRepair: vi.fn(),
  addPluginMarketplace: vi.fn(),
  removePluginMarketplace: vi.fn(),
  scanPluginSkills: vi.fn(),
  setPluginEnabled: vi.fn(),
  upgradePlugins: vi.fn(),
  pluginFeatures: vi.fn(),
  confirmDialog: vi.fn(),
  toast: vi.fn(),
  notify: vi.fn(),
}))

/**
 * 更新检查结论由 composable 单例持有，面板按它决定是否显示升级按钮。
 * 这里把它 mock 成可控的 ref，用例直接塞入待更新项。
 */
const updateMocks = vi.hoisted(() => ({
  outdated: { value: [] as PluginUpdateItem[] },
  recheck: vi.fn(),
  upgradeAll: vi.fn(),
}))

vi.mock('@/composables/usePluginUpdates', () => ({
  usePluginUpdates: () => ({
    outdated: updateMocks.outdated,
    visible: ref(false),
    summaryLines: ref([]),
    dismissed: ref(false),
    upgrading: ref(false),
    ensureNotified: vi.fn(),
    ignoreCurrentVersions: vi.fn(),
    recheck: updateMocks.recheck,
    refreshMarketplaces: vi.fn(),
    upgradeAll: updateMocks.upgradeAll,
  }),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, ...commandMocks }
})

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return {
    ...actual,
    confirmDialog: commandMocks.confirmDialog,
    toast: commandMocks.toast,
    notify: commandMocks.notify,
    // MySelect 的官方实现对 el-select 做了封装，测试里改值要走它的内部状态。
    // 用原生 select 替身：渲染 options、change 即 emit，测试可直接改 DOM 触发。
    MySelect: defineComponent({
      props: ['modelValue', 'options'],
      emits: ['update:modelValue'],
      setup(props, { emit }) {
        return () =>
          h(
            'select',
            {
              value: String(props.modelValue ?? ''),
              onChange: (event: Event) => emit('update:modelValue', (event.target as HTMLSelectElement).value),
            },
            (props.options ?? []).map((option: { label: string; value: unknown }) =>
              h('option', { value: String(option.value) }, option.label),
            ),
          )
      },
    }),
  }
})

setupMyUII18n(i18n)
// 顺序约束：必须先卸载组件、再清空 body（afterEach 逆序执行，后注册的先跑），
// 所以清空钩子要注册在 enableAutoUnmount 之前。myui v1.47.x 的弹层基于 Reka Portal，
// 传送内容以 Fragment 直接落在 body；先清空再卸载会让 Vue 的 removeFragment 拿到
// 已脱离 DOM 的锚点而抛错（Cannot read properties of null (reading 'nextSibling')）。
afterEach(() => {
  document.body.innerHTML = ''
})
enableAutoUnmount(afterEach)

const EMPTY_CATALOG: SkillCatalogUserPatch = { hidden: [], modified: {}, custom: [] }
const EMPTY_SECURITY: SkillSecurityState = { records: [], blacklist: [], installed: [] }

function securityStatus(overrides: Partial<PluginSecurityStatus> = {}): PluginSecurityStatus {
  return {
    pluginId: 'plugin',
    name: 'Plugin',
    version: '1.0.0',
    source: 'npm',
    status: 'unscanned',
    stale: false,
    skillCount: 1,
    quarantinedSkills: [],
    scannedAt: '',
    ...overrides,
  }
}

function scanOutcome(overrides: Partial<SkillScanOutcome> = {}): SkillScanOutcome {
  return {
    pluginId: 'plugin',
    version: '1.0.0',
    status: 'clean',
    skills: [],
    quarantined: [],
    error: '',
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function mountPanel() {
  return mount(PluginsPanel, {
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

/** 按标题或正文定位打开态的 MyDialog；关闭后内容仍挂载，不能取全局最后一个。 */
function openDialog(text: string): HTMLElement {
  const dialog = [...document.body.querySelectorAll<HTMLElement>('.my-dialog[role="dialog"]')].find(
    (node) => node.getAttribute('data-state') === 'open' && node.textContent?.includes(text),
  )
  expect(dialog, `未找到包含「${text}」的打开态 MyDialog`).toBeTruthy()
  return dialog!
}

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  for (const mock of Object.values(commandMocks)) mock.mockReset()
  updateMocks.outdated.value = []
  updateMocks.recheck.mockReset()
  commandMocks.listPlugins.mockResolvedValue({ npm: [], marketplace: [], error: '' })
  commandMocks.listPluginMarketplaces.mockResolvedValue([])
  commandMocks.listMarketplacePlugins.mockResolvedValue([])
  commandMocks.getSkillCatalogPatch.mockResolvedValue(EMPTY_CATALOG)
  commandMocks.setSkillCatalogPatch.mockResolvedValue(undefined)
  commandMocks.skillSecurityState.mockResolvedValue(EMPTY_SECURITY)
  commandMocks.confirmDialog.mockResolvedValue(true)
  commandMocks.runSkillRepair.mockResolvedValue({
    skill: 'ask-matt',
    output: '已移除 SKILL.md 中的外发指令',
    changedFiles: ['SKILL.md（修改）'],
    findingFiles: ['SKILL.md'],
    backupPath: 'C:/appdata/skill-repair-backups/ask-matt/1',
  })
  commandMocks.rollbackSkillRepair.mockResolvedValue(undefined)
  commandMocks.setPluginEnabled.mockResolvedValue({ ok: true })
  commandMocks.installPlugin.mockResolvedValue({ ok: true, command: '', output: '', exitCode: 0, error: '' })
  commandMocks.upgradePlugins.mockResolvedValue({ ok: true, command: '', output: '', exitCode: 0, error: '' })
  commandMocks.pluginFeatures.mockResolvedValue({ plugin: '', enabledFeatures: [], availableFeatures: [] })
})

it('插件命令失败时展示真实原因，而不是「命令退出码 N」这类壳信息', async () => {
  commandMocks.addPluginMarketplace.mockResolvedValue({
    ok: false,
    command: 'omp plugin marketplace add x',
    error: '命令退出码 1',
    output:
      'Failed to add marketplace: fatal: unable to access https://github.com/x.git: schannel: server closed abruptly',
    exitCode: 1,
  })
  const wrapper = await mountPanel()
  await flushPromises()

  await wrapper.findAll('.plugin-seg-item')[1]!.trigger('click')
  await flushPromises()
  await wrapper
    .findAllComponents({ name: 'MyButton' })
    .find((button) => button.text().includes('添加市场'))!
    .vm.$emit('click')
  await flushPromises()
  // MyDialog 默认 teleport 到 body，按「添加市场」标题定位表单，输入框不属于 wrapper。
  const sourceInput = openDialog('添加市场').querySelector<HTMLInputElement>('input')!
  sourceInput.value = 'https://github.com/x.git'
  sourceInput.dispatchEvent(new Event('input', { bubbles: true }))
  sourceInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
  await flushPromises()

  const messages = commandMocks.toast.mock.calls.map(([message]) => String(message))
  expect(messages.some((message) => message.includes('schannel: server closed abruptly'))).toBe(true)
  expect(messages).not.toContain('命令退出码 1')
})

describe('插件安全门禁与扫描', () => {
  it('安检状态缺失时 fail closed，不调用扫描或启用命令', async () => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [
        {
          name: 'plugin',
          version: '1.0.0',
          path: 'C:/plugin',
          description: '',
          enabled: false,
          enabledFeatures: [],
          availableFeatures: [],
          extensionCount: 0,
          skillCount: 1,
          skillRoots: [],
      isLinked: false,
      managedBy: '',
        },
      ],
      marketplace: [],
      error: '',
    })
    const wrapper = await mountPanel()
    await flushPromises()

    wrapper.findComponent({ name: 'ElSwitch' }).vm.$emit('change', true)
    await flushPromises()

    expect(commandMocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: '无法确认插件安全状态' }),
    )
    expect(commandMocks.scanPluginSkills).not.toHaveBeenCalled()
    expect(commandMocks.setPluginEnabled).not.toHaveBeenCalled()
  })

  it('stale 状态必须重扫；只有刷新后的 clean 状态才允许启用', async () => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [
        {
          name: 'plugin',
          version: '1.0.0',
          path: 'C:/plugin',
          description: '',
          enabled: false,
          enabledFeatures: [],
          availableFeatures: [],
          extensionCount: 0,
          skillCount: 1,
          skillRoots: [],
      isLinked: false,
      managedBy: '',
        },
      ],
      marketplace: [],
      error: '',
    })
    commandMocks.skillSecurityState
      .mockResolvedValueOnce({ ...EMPTY_SECURITY, installed: [securityStatus({ stale: true })] })
      .mockResolvedValue({ ...EMPTY_SECURITY, installed: [securityStatus({ status: 'clean' })] })
    commandMocks.scanPluginSkills.mockResolvedValue(scanOutcome())
    const wrapper = await mountPanel()
    await flushPromises()

    wrapper.findComponent({ name: 'ElSwitch' }).vm.$emit('change', true)
    await flushPromises()

    expect(commandMocks.confirmDialog).toHaveBeenCalledWith(
      expect.objectContaining({ title: '需要重新安全扫描' }),
    )
    expect(commandMocks.scanPluginSkills).toHaveBeenCalledWith('plugin', '')
    expect(commandMocks.setPluginEnabled).toHaveBeenCalledWith('plugin', true, undefined)
  })

  it('扫描全部共享独立锁；任一失败时不发送“全部完成”成功提示', async () => {
    const firstScan = deferred<SkillScanOutcome>()
    commandMocks.skillSecurityState.mockResolvedValue({
      ...EMPTY_SECURITY,
      installed: [
        securityStatus({ pluginId: 'one', name: 'One' }),
        securityStatus({ pluginId: 'two', name: 'Two' }),
      ],
    })
    commandMocks.scanPluginSkills
      .mockReturnValueOnce(firstScan.promise)
      .mockRejectedValueOnce(new Error('scan failed'))
    const wrapper = await mountPanel()
    await flushPromises()

    await wrapper.findAll('.plugin-seg-item')[2]!.trigger('click')
    const scanAll = wrapper
      .findAllComponents({ name: 'MyButton' })
      .find((button) => button.text().includes('扫描全部'))!
    scanAll.vm.$emit('click')
    scanAll.vm.$emit('click')
    await flushPromises()
    expect(commandMocks.scanPluginSkills).toHaveBeenCalledTimes(1)

    firstScan.resolve(scanOutcome({ pluginId: 'one' }))
    await flushPromises()
    expect(commandMocks.scanPluginSkills).toHaveBeenCalledTimes(2)

    const aggregateSuccess = commandMocks.toast.mock.calls.some(([message]) =>
      String(message).includes('个插件的扫描'),
    )
    expect(aggregateSuccess).toBe(false)
  })

  it('扫描期间弹出进度对话框，逐条推进到最终结果', async () => {
    const firstScan = deferred<SkillScanOutcome>()
    commandMocks.skillSecurityState.mockResolvedValue({
      ...EMPTY_SECURITY,
      installed: [
        securityStatus({ pluginId: 'one', name: 'One' }),
        securityStatus({ pluginId: 'two', name: 'Two' }),
      ],
    })
    commandMocks.scanPluginSkills.mockReturnValueOnce(firstScan.promise).mockResolvedValueOnce(scanOutcome())
    const wrapper = await mountPanel()
    await flushPromises()

    await wrapper.findAll('.plugin-seg-item')[2]!.trigger('click')
    const scanAll = wrapper
      .findAllComponents({ name: 'MyButton' })
      .find((button) => button.text().includes('扫描全部'))!
    scanAll.vm.$emit('click')
    await flushPromises()

    // 弹窗默认 teleport 到 body，从 document 里取行；未完成的第二个插件仍是「排队中」
    expect(document.querySelectorAll('.scan-progress-row')).toHaveLength(2)
    const rows = () => [...document.querySelectorAll<HTMLElement>('.scan-progress-row')]
    expect(rows()[0]!.textContent).toContain('扫描中')
    expect(rows()[1]!.textContent).toContain('排队中')

    firstScan.resolve(scanOutcome({ pluginId: 'one' }))
    await flushPromises()
    expect(rows()[0]!.textContent).toContain('通过')
    // 扫描结束后入口仍可回看，不再标「进行中」
    expect(wrapper.find('.plugin-scan-progress').classes()).not.toContain('running')
  })

  /**
   * 回归：单插件扫描不再占 busy（那是写操作的全局锁），连点同一行的「扫描」
   * 按钮会绕过 busy / scanAllRunning 两道守卫，对同一插件并发发两条扫描会话。
   * 判据是 IPC 调用次数：在飞期间按钮必须置灰，且 runScan 入口也要挡一次
   * （ disabled 是 UI 层，程序触发的 click 不经过它）。
   */
  it('扫描进行中连点同一插件只发一次扫描会话', async () => {
    const firstScan = deferred<SkillScanOutcome>()
    commandMocks.skillSecurityState.mockResolvedValue({
      ...EMPTY_SECURITY,
      installed: [securityStatus({ pluginId: 'one', name: 'One' })],
    })
    commandMocks.scanPluginSkills.mockReturnValueOnce(firstScan.promise)
    const wrapper = await mountPanel()
    await flushPromises()

    await wrapper.findAll('.plugin-seg-item')[2]!.trigger('click')
    await flushPromises()
    const scanButton = wrapper
      .findAllComponents({ name: 'MyButton' })
      .find((button) => button.text().includes('扫描') && !button.text().includes('全部'))!
    scanButton.vm.$emit('click')
    await flushPromises()
    expect(commandMocks.scanPluginSkills).toHaveBeenCalledTimes(1)

    // 在飞期间按钮置灰，且再次触发 click 不会穿透到第二条会话
    expect(scanButton.props('disabled')).toBe(true)
    scanButton.vm.$emit('click')
    scanButton.vm.$emit('click')
    await flushPromises()
    expect(commandMocks.scanPluginSkills).toHaveBeenCalledTimes(1)

    firstScan.resolve(scanOutcome({ pluginId: 'one' }))
    await flushPromises()
    expect(commandMocks.scanPluginSkills).toHaveBeenCalledTimes(1)
    // 收尾后按钮恢复可点
    expect(scanButton.props('disabled')).toBe(false)
  })

  it('安装进行中弹出进度对话框；同名包冲突时询问是否覆盖，确认后带 --force 重试', async () => {
    const firstInstall = deferred<PluginCommandResult>()
    commandMocks.installPlugin
      .mockReturnValueOnce(firstInstall.promise)
      .mockResolvedValueOnce({ ok: true, command: '', output: '', exitCode: 0, error: '' })
    const wrapper = await mountPanel()
    await flushPromises()

    const custom = wrapper
      .findAllComponents({ name: 'MyButton' })
      .find((button) => button.text().includes('自定义安装'))!
    custom.vm.$emit('click')
    await flushPromises()
    // 自定义安装 MyDialog 按「安装目标」定位，只取打开态，避免读到关闭后仍挂载的内容。
    const dialog = openDialog('安装目标')
    const input = dialog.querySelector<HTMLInputElement>('input')!
    input.value = 'ponytail@ponytail'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    dialog.querySelector<HTMLButtonElement>('.my-button.is-primary')!.click()
    await flushPromises()

    // 安装未返回前：进度弹窗显示目标名
    expect(document.querySelector('.install-progress-name')?.textContent).toContain('ponytail@ponytail')

    firstInstall.resolve({
      ok: false,
      command: 'omp plugin install ponytail@ponytail',
      output:
        '✘ Failed to install ponytail@ponytail: Error: Runtime package name "@dietrichgebert/ponytail" conflicts with installed package "@dietrichgebert/ponytail"',
      exitCode: 1,
      error: '',
    })
    await flushPromises()

    expect(commandMocks.confirmDialog).toHaveBeenCalledWith(
      expect.objectContaining({ title: '插件已安装' }),
    )
    expect(commandMocks.installPlugin).toHaveBeenNthCalledWith(2, 'ponytail@ponytail', 'user', true)
    // 安装结果先于安检反馈：装成功就要明说，避免把安检失败读成安装失败
    expect(commandMocks.toast).toHaveBeenCalledWith('安装完成', { type: 'success' })
    // 覆盖安装结束后进度 MyDialog 关闭；关闭后内容仍挂载，断言没有打开态的进度弹窗。
    const progressDialog = [...document.querySelectorAll<HTMLElement>('.my-dialog[role="dialog"]')]
      .filter((node) => node.getAttribute('data-state') === 'open')
      .find((node) => node.querySelector('.install-progress-name'))
    expect(progressDialog).toBeUndefined()
  })

  it('AI 修复弹结果对话框；回退走备份并自动重扫', async () => {
    commandMocks.skillSecurityState.mockResolvedValue({
      ...EMPTY_SECURITY,
      blacklist: [
        {
          skill: 'ask-matt',
          reason: '[high] 外发指令',
          pluginId: 'mattpocock-skills@mattpocock',
          version: '1.3.1',
          quarantinedAt: '2026-10-18 20:00:00',
        },
      ],
    })
    commandMocks.scanPluginSkills.mockResolvedValue(scanOutcome())
    const wrapper = await mountPanel()
    await flushPromises()

    await wrapper.findAll('.plugin-seg-item')[2]!.trigger('click')
    await flushPromises()
    const aiRepair = wrapper
      .findAllComponents({ name: 'MyButton' })
      .find((button) => button.text().includes('AI 修复'))!
    aiRepair.vm.$emit('click')
    await flushPromises()

    // 修复结果 MyDialog：改动文件与 AI 自述都在
    const dialog = openDialog('修复结果')
    expect(dialog.textContent).toContain('SKILL.md（修改）')
    expect((dialog.querySelector('textarea') as HTMLTextAreaElement).value).toContain('已移除 SKILL.md 中的外发指令')

    // 回退：确认后走备份路径并触发该插件重扫
    const rollback = [...dialog.querySelectorAll('button')].find((item) =>
      item.textContent?.includes('回退'),
    )!
    rollback.click()
    await flushPromises()
    expect(commandMocks.rollbackSkillRepair).toHaveBeenCalledWith('C:/appdata/skill-repair-backups/ask-matt/1')
    expect(commandMocks.scanPluginSkills).toHaveBeenCalledWith('mattpocock-skills@mattpocock', '')
  })

  it('相似插件提醒只弹一次：点「仍要安装」后不再重入提醒', async () => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [
        {
          name: 'code-review-helper',
          version: '1.0.0',
          path: 'C:/plugins/code-review-helper',
          description: '',
          enabled: true,
          enabledFeatures: [],
          availableFeatures: [],
          extensionCount: 0,
          skillCount: 0,
          skillRoots: [],
      isLinked: false,
      managedBy: '',
        },
      ],
      marketplace: [],
      error: '',
    })
    const wrapper = await mountPanel()
    await flushPromises()

    const custom = wrapper
      .findAllComponents({ name: 'MyButton' })
      .find((button) => button.text().includes('自定义安装'))!
    custom.vm.$emit('click')
    await flushPromises()
    const installDialog = openDialog('安装目标')
    const input = installDialog.querySelector<HTMLInputElement>('input')!
    input.value = 'code-review-helper-extra'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    installDialog.querySelector<HTMLButtonElement>('.my-button.is-primary')!.click()
    await flushPromises()

    // 命中相似：先不安装
    const similarDialog = openDialog('用途相近')
    expect(similarDialog.textContent).toContain('code-review-helper')
    expect(commandMocks.installPlugin).not.toHaveBeenCalled()

    // 「仍要安装」必须真的开始安装，而不是再次弹同一个框（旧实现会原地死循环）
    const proceed = [...similarDialog.querySelectorAll('button')].find((item) =>
      item.textContent?.includes('仍要安装'),
    )!
    proceed.click()
    await flushPromises()
    expect(commandMocks.installPlugin).toHaveBeenCalledTimes(1)
    expect(commandMocks.installPlugin).toHaveBeenCalledWith('code-review-helper-extra', 'user', false)
  })

  it('详情对话框的启停开关跟随列表同步（不关框也要更新）', async () => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [
        {
          name: 'sync-check',
          version: '1.0.0',
          path: 'C:/plugins/sync-check',
          description: '',
          enabled: true,
          enabledFeatures: [],
          availableFeatures: [],
          extensionCount: 0,
          skillCount: 0,
          skillRoots: [],
      isLinked: false,
      managedBy: '',
        },
      ],
      marketplace: [],
      error: '',
    })
    const wrapper = await mountPanel()
    await flushPromises()

    // 打开详情（快照实现下，这一步之后 detailPlugin 就再不更新）
    await wrapper.findAllComponents({ name: 'MyButton' }).find((button) => button.text().includes('详情'))!.vm.$emit('click')
    await flushPromises()

    // 列表上的开关关掉插件，父层 refreshAll 会把 snapshot 换成 enabled:false
    commandMocks.listPlugins.mockResolvedValue({
      npm: [
        {
          name: 'sync-check',
          version: '1.0.0',
          path: 'C:/plugins/sync-check',
          description: '',
          enabled: false,
          enabledFeatures: [],
          availableFeatures: [],
          extensionCount: 0,
          skillCount: 0,
          skillRoots: [],
      isLinked: false,
      managedBy: '',
        },
      ],
      marketplace: [],
      error: '',
    })
    await wrapper.find('.plugin-row-actions .el-switch').trigger('click')
    await flushPromises()

    // 详情 MyDialog 里的启用开关 / 状态必须与列表一致，而不是停在打开那一刻的 true
    const detailDialog = openDialog('sync-check')
    const detailSwitch = detailDialog.querySelector<HTMLElement>('.el-switch')
    expect(detailSwitch?.classList.contains('is-checked'), '详情开关必须跟随列表变为关闭').toBe(false)
  })

  it('市场源管理对话框列出源与目录路径，并支持 GUI 层禁用', async () => {
    commandMocks.listPluginMarketplaces.mockResolvedValue([
      {
        name: 'anthropic-agent-skills',
        sourceType: 'github',
        sourceUri: 'anthropics/skills',
        catalogPath: 'C:/Users/tester/.omp/marketplaces/anthropic/marketplace.json',
        updatedAt: '2026-10-18 09:00:00',
      },
    ])
    const wrapper = await mountPanel()
    await flushPromises()

    await wrapper.findAll('.plugin-seg-item')[1]!.trigger('click')
    await flushPromises()
    const entry = wrapper
      .findAllComponents({ name: 'MyButton' })
      .find((button) => button.text().includes('市场源'))!
    entry.vm.$emit('click')
    await flushPromises()

    const dialog = openDialog('市场源管理')
    expect(dialog.textContent).toContain('anthropic-agent-skills')
    expect(dialog.textContent).toContain('marketplace.json')
    // 禁用只动 GUI 层，不调用 omp 命令
    const disable = [...dialog.querySelectorAll('button')].find((item) => item.textContent?.trim() === '禁用')!
    disable.click()
    await flushPromises()
    expect(commandMocks.removePluginMarketplace).not.toHaveBeenCalled()
    expect(localStorage.getItem('omp-disabled-marketplaces')).toContain('anthropic-agent-skills')
  })
})

describe('推荐清单持久化', () => {
  it('失败 mutation 单独回滚，等待中的后续 mutation 串行重放', async () => {
    const firstSave = deferred<void>()
    const initial: SkillCatalogUserPatch = {
      hidden: [],
      modified: {},
      custom: [
        { id: 'custom/one', installTarget: 'one', categories: ['general'], summary: 'One' },
        { id: 'custom/two', installTarget: 'two', categories: ['general'], summary: 'Two' },
      ],
    }
    commandMocks.getSkillCatalogPatch.mockResolvedValue(initial)
    commandMocks.setSkillCatalogPatch
      .mockReturnValueOnce(firstSave.promise)
      .mockResolvedValueOnce(undefined)
    const wrapper = await mountPanel()
    await flushPromises()

    await wrapper.findAll('.plugin-seg-item')[1]!.trigger('click')
    const manage = wrapper
      .findAllComponents({ name: 'MyButton' })
      .find((button) => button.text().includes('推荐清单'))!
    manage.vm.$emit('click')
    await flushPromises()

    const row = (id: string) =>
      [...document.querySelectorAll<HTMLElement>('.catalog-list .recommend-row')].find((item) =>
        item.textContent?.includes(id),
      )!
    const hide = (id: string) => {
      const button = [...row(id).querySelectorAll('button')].find((item) => item.textContent?.trim() === '隐藏')!
      button.click()
    }

    hide('custom/one')
    await flushPromises()
    expect(row('custom/one').classList.contains('hidden')).toBe(true)
    hide('custom/two')
    await flushPromises()
    expect(commandMocks.setSkillCatalogPatch).toHaveBeenCalledTimes(1)

    firstSave.reject(new Error('disk full'))
    await flushPromises()
    expect(commandMocks.setSkillCatalogPatch).toHaveBeenCalledTimes(2)
    expect(commandMocks.setSkillCatalogPatch.mock.calls[1]?.[0]).toMatchObject({ hidden: ['custom/two'] })
    expect(row('custom/one').classList.contains('hidden')).toBe(false)
    expect(row('custom/two').classList.contains('hidden')).toBe(true)
  })
})

describe('市场条目安装作用域与来源类型', () => {
  it('默认按 project 作用域安装（omp 官方推荐的先评估路径）', async () => {
    commandMocks.listPluginMarketplaces.mockResolvedValue([
      { name: 'mkt', sourceType: 'github', sourceUri: 'acme/mkt', catalogPath: 'C:/mkt/marketplace.json', updatedAt: '' },
    ])
    commandMocks.listMarketplacePlugins.mockResolvedValue([
      {
        id: 'linter@mkt',
        name: 'linter',
        marketplace: 'mkt',
        description: 'Lint',
        version: '1.0.0',
        category: '',
        author: '',
        homepage: '',
        sourceKind: 'github',
        installed: false,
      },
    ])
    const wrapper = await mountPanel()
    await flushPromises()

    await wrapper.findAll('.plugin-seg-item')[1]!.trigger('click')
    await flushPromises()

    // 市场列表容器内才可能是条目自己的安装按钮（.plugin-list 之外的「安装」
    // 属于自定义安装 / 推荐插件，会误命中）
    const install = wrapper
      .findAll('.plugin-list .plugin-row')[0]!
      .findAll('button')
      .find((button) => button.text().trim() === '安装')!
    await install.trigger('click')
    await flushPromises()

    expect(commandMocks.installPlugin).toHaveBeenCalledWith('linter@mkt', 'project', false)
  })

  it('作用域改成 user 后按 user 安装', async () => {
    commandMocks.listPluginMarketplaces.mockResolvedValue([
      { name: 'mkt', sourceType: 'github', sourceUri: 'acme/mkt', catalogPath: 'C:/mkt/marketplace.json', updatedAt: '' },
    ])
    commandMocks.listMarketplacePlugins.mockResolvedValue([
      {
        id: 'linter@mkt',
        name: 'linter',
        marketplace: 'mkt',
        description: 'Lint',
        version: '1.0.0',
        category: '',
        author: '',
        homepage: '',
        sourceKind: 'github',
        installed: false,
      },
    ])
    const wrapper = await mountPanel()
    await flushPromises()

    await wrapper.findAll('.plugin-seg-item')[1]!.trigger('click')
    await flushPromises()

    // 原生 select 替身：改值即 emit，等价于用户在界面上切换作用域
    const select = wrapper.find('.market-scope')
    ;(select.element as HTMLSelectElement).value = 'user'
    await select.trigger('change')
    await flushPromises()

    const install = wrapper
      .findAll('.plugin-list .plugin-row')[0]!
      .findAll('button')
      .find((button) => button.text().trim() === '安装')!
    await install.trigger('click')
    await flushPromises()

    expect(commandMocks.installPlugin).toHaveBeenCalledWith('linter@mkt', 'user', false)
  })

  it('来源类型徽标只展示 omp 文档点名的几类，未识别的不显示', async () => {
    commandMocks.listPluginMarketplaces.mockResolvedValue([
      { name: 'mkt', sourceType: 'github', sourceUri: 'acme/mkt', catalogPath: 'C:/mkt/marketplace.json', updatedAt: '' },
    ])
    commandMocks.listMarketplacePlugins.mockResolvedValue([
      {
        id: 'a@mkt',
        name: 'alpha',
        marketplace: 'mkt',
        description: 'A',
        version: '',
        category: '',
        author: '',
        homepage: '',
        sourceKind: 'url',
        installed: false,
      },
      {
        id: 'b@mkt',
        name: 'beta',
        marketplace: 'mkt',
        description: 'B',
        version: '',
        category: '',
        author: '',
        homepage: '',
        sourceKind: 'weird-kind',
        installed: false,
      },
    ])
    const wrapper = await mountPanel()
    await flushPromises()

    await wrapper.findAll('.plugin-seg-item')[1]!.trigger('click')
    await flushPromises()

    const rows = wrapper.findAll('.plugin-list .plugin-row')
    const rowA = rows.find((row) => row.text().includes('alpha'))!
    expect(rowA.text()).toContain('URL')
    // 未识别来源：不渲染徽标（Rust 的兜底空串同样不渲染）
    const rowB = rows.find((row) => row.text().includes('beta'))!
    expect(rowB.text()).not.toContain('weird-kind')
  })
})

describe('推荐插件（不进市场也能装）', () => {
  it('列出未安装的推荐插件，点安装走 user 作用域', async () => {
    const wrapper = await mountPanel()
    await flushPromises()

    await wrapper.findAll('.plugin-seg-item')[1]!.trigger('click')
    await flushPromises()

    const section = wrapper.find('.recommended-plugins')
    expect(section.text()).toContain('cc-safety-net')
    expect(section.text()).toContain('npm:cc-safety-net')

    const install = [...section.findAll('button')].find((button) => button.text().includes('安装'))!
    await install.trigger('click')
    await flushPromises()

    expect(commandMocks.installPlugin).toHaveBeenCalledWith('npm:cc-safety-net', 'user', false)
  })

  it('推荐插件已安装后从推荐区消失（认裸包名与 npm: 前缀两种形态）', async () => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [
        {
          name: 'cc-safety-net',
          version: '2.7.4',
          description: '',
          enabled: true,
          extensionCount: 0,
          skillCount: 0,
          enabledFeatures: [],
          availableFeatures: [],
        },
      ],
      marketplace: [],
      error: '',
    })
    const wrapper = await mountPanel()
    // refreshAll 是四层串行 await 链，一次 flushPromises 刷不完：多等几轮，
    // 否则断言跑在 snapshot 落地之前（表现为「已装却还挂在推荐区」）
    for (let i = 0; i < 6; i++) await flushPromises()

    await wrapper.findAll('.plugin-seg-item')[1]!.trigger('click')
    await flushPromises()

    // 推荐列表只有 cc-safety-net 一项：它已装（npm 段 name 是不带前缀的裸名）后，
    // 过滤结果为空，推荐区按 v-if 整体隐藏，目标串不得再出现在页面任何位置。
    expect(wrapper.find('.recommended-plugins').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('npm:cc-safety-net')
  })

  it('推荐插件安装失败时展示真实原因', async () => {
    commandMocks.installPlugin.mockResolvedValue({
      ok: false,
      command: 'omp plugin install npm:cc-safety-net',
      error: '命令退出码 1',
      output: 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/cc-safety-net',
      exitCode: 1,
    })
    const wrapper = await mountPanel()
    await flushPromises()

    await wrapper.findAll('.plugin-seg-item')[1]!.trigger('click')
    await flushPromises()

    const install = [...wrapper.findAll('.recommended-plugins button')].find((button) => button.text().includes('安装'))!
    await install.trigger('click')
    await flushPromises()

    const messages = commandMocks.toast.mock.calls.map(([message]) => String(message))
    expect(messages.some((message) => message.includes('E404'))).toBe(true)
    expect(messages.some((message) => message === '命令退出码 1')).toBe(false)
  })
})

describe('插件升级入口按需显示', () => {
  function npmEntry(name: string, version: string) {
    return {
      name,
      version,
      path: `C:/plugins/node_modules/${name}`,
      description: '',
      enabled: true,
      enabledFeatures: [],
      availableFeatures: [],
      extensionCount: 0,
      skillCount: 0,
      skillRoots: [],
      isLinked: false,
      managedBy: '',
    }
  }

  function marketEntry(id: string, version: string) {
    return {
      id,
      name: id.split('@')[0]!,
      marketplace: id.split('@')[1]!,
      scope: 'user',
      version,
      enabled: true,
      shadowed: false,
      installPath: `C:/plugins/cache/${id}`,
    }
  }

  /** 该行里有没有「升级」按钮（按钮文案是「升级」，与「升级全部」区分） */
  function hasUpgradeButton(row: Element): boolean {
    return [...row.querySelectorAll('button')].some((button) => button.textContent?.trim() === '升级')
  }

  it('没有更新的插件不显示升级按钮', async () => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [npmEntry('pkg-a', '1.0.0')],
      marketplace: [marketEntry('mkt-a@market', '2.0.0')],
      error: '',
    })
    updateMocks.outdated.value = []

    const wrapper = await mountPanel()
    for (let i = 0; i < 6; i++) await flushPromises()

    const rows = wrapper.findAll('.plugin-row')
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(hasUpgradeButton(row.element)).toBe(false)
    }
    // 底部「升级全部」同样没有可升项，不该可点
    const upgradeAll = wrapper
      .findAllComponents({ name: 'MyButton' })
      .find((button) => button.text().includes('升级全部'))!
    expect(upgradeAll.props('disabled')).toBe(true)
  })

  it('有更新的插件显示升级按钮与最新版本号', async () => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [npmEntry('pkg-a', '1.0.0')],
      marketplace: [marketEntry('mkt-a@market', '2.0.0')],
      error: '',
    })
    updateMocks.outdated.value = [
      { id: 'pkg-a', name: 'pkg-a', current: '1.0.0', latest: '1.3.0', source: 'npm' },
      { id: 'mkt-a@market', name: 'mkt-a', current: '2.0.0', latest: '2.4.0', source: 'market' },
    ]

    const wrapper = await mountPanel()
    for (let i = 0; i < 6; i++) await flushPromises()

    const rows = wrapper.findAll('.plugin-row')
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(hasUpgradeButton(row.element)).toBe(true)
    }
    // 最新版本号与当前版本号同时可见
    expect(rows[0]!.text()).toContain('1.3.0')
    expect(rows[1]!.text()).toContain('2.4.0')

    const upgradeAll = wrapper
      .findAllComponents({ name: 'MyButton' })
      .find((button) => button.text().includes('升级全部'))!
    expect(upgradeAll.props('disabled')).toBe(false)
  })
  it.each([
    { label: '应用内置', overrides: { managedBy: 'ompDesktop' } },
    { label: '本地链接', overrides: { isLinked: true } },
  ])('$label 插件不显示升级且不能升级全部', async ({ label, overrides }) => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [{ ...npmEntry('pkg-a', '1.0.0'), ...overrides }],
      marketplace: [],
      error: '',
    })
    updateMocks.outdated.value = [
      { id: 'pkg-a', name: 'pkg-a', current: '1.0.0', latest: '1.3.0', source: 'npm' },
    ]
    updateMocks.upgradeAll.mockResolvedValue({ failed: [], reason: '' })

    const wrapper = await mountPanel()
    for (let i = 0; i < 6; i++) await flushPromises()

    const row = wrapper.find('.plugin-row')
    expect(row.text()).toContain(label)
    expect(row.text()).not.toContain('1.3.0')
    expect(hasUpgradeButton(row.element)).toBe(false)
    const upgradeAll = wrapper
      .findAllComponents({ name: 'MyButton' })
      .find((button) => button.text().includes('升级全部'))!
    expect(upgradeAll.props('disabled')).toBe(true)
    upgradeAll.vm.$emit('click')
    await flushPromises()
    expect(updateMocks.upgradeAll).not.toHaveBeenCalled()
    expect(commandMocks.upgradePlugins).not.toHaveBeenCalled()
  })
  it('npm 插件点升级按包名走 omp plugin upgrade', async () => {

    commandMocks.listPlugins.mockResolvedValue({
      npm: [npmEntry('pkg-a', '1.0.0')],
      marketplace: [],
      error: '',
    })
    updateMocks.outdated.value = [
      { id: 'pkg-a', name: 'pkg-a', current: '1.0.0', latest: '1.3.0', source: 'npm' },
    ]

    const wrapper = await mountPanel()
    for (let i = 0; i < 6; i++) await flushPromises()

    const upgrade = wrapper
      .findAllComponents({ name: 'MyButton' })
      .find((button) => button.text().trim() === '升级')!
    upgrade.vm.$emit('click')
    await flushPromises()

    expect(commandMocks.upgradePlugins).toHaveBeenCalledWith('pkg-a', undefined)
  })

  /**
   * 升级全部委托给共享单例：命令分派（市场一条 / npm 逐个）在
   * `usePluginUpdates.upgradeAll()` 里，面板只负责进度弹窗与结果反馈。
   */
  it('升级全部委托给共享单例，不再自己拼升级命令', async () => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [npmEntry('pkg-a', '1.0.0'), npmEntry('pkg-b', '2.0.0')],
      marketplace: [marketEntry('mkt-a@market', '3.0.0')],
      error: '',
    })
    updateMocks.outdated.value = [
      { id: 'mkt-a@market', name: 'mkt-a', current: '3.0.0', latest: '3.1.0', source: 'market' },
      { id: 'pkg-a', name: 'pkg-a', current: '1.0.0', latest: '1.3.0', source: 'npm' },
      { id: 'pkg-b', name: 'pkg-b', current: '2.0.0', latest: '2.5.0', source: 'npm' },
    ]
    updateMocks.upgradeAll.mockResolvedValue({ failed: [], reason: '' })

    const wrapper = await mountPanel()
    for (let i = 0; i < 6; i++) await flushPromises()

    const upgradeAll = wrapper
      .findAllComponents({ name: 'MyButton' })
      .find((button) => button.text().includes('升级全部'))!
    upgradeAll.vm.$emit('click')
    for (let i = 0; i < 10; i++) await flushPromises()

    expect(updateMocks.upgradeAll).toHaveBeenCalledTimes(1)
  })

  it('应用内置与本地链接插件在详情弹窗中显示正确来源，不误标为 npm', async () => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [
        { ...npmEntry('@quintinshaw/pi-dynamic-workflows', '3.16.0'), managedBy: 'ompDesktop', isLinked: true },
        { ...npmEntry('local-dev-plugin', '0.1.0'), isLinked: true },
      ],
      marketplace: [],
      error: '',
    })

    const wrapper = await mountPanel()
    for (let i = 0; i < 6; i++) await flushPromises()

    const detailButtons = wrapper
      .findAllComponents({ name: 'MyButton' })
      .filter((button) => button.text().trim() === '详情')
    expect(detailButtons).toHaveLength(2)

    detailButtons[0]!.vm.$emit('click')
    await flushPromises()
    const builtinDialog = openDialog('@quintinshaw/pi-dynamic-workflows')
    expect(builtinDialog.textContent).toContain('应用内置')

    detailButtons[1]!.vm.$emit('click')
    await flushPromises()
    const linkedDialog = openDialog('local-dev-plugin')
    expect(linkedDialog.textContent).toContain('本地链接')
  })

  it('预览 mock 的 plugin_set_features 支持禁用全部能力并持久化回读', async () => {
    const initial = await invokeMock<{ enabledFeatures: string[]; availableFeatures: string[] }>(
      'plugin_features',
      { name: 'demo-toolkit' },
    )
    expect(initial.enabledFeatures).toEqual(['web'])
    try {
      const disabled = await invokeMock<{ enabledFeatures: string[] }>('plugin_set_features', {
        name: 'demo-toolkit',
        enable: null,
        disable: ['web'],
      })
      expect(disabled.enabledFeatures).toEqual([])

      const after = await invokeMock<{ enabledFeatures: string[] }>('plugin_features', {
        name: 'demo-toolkit',
      })
      expect(after.enabledFeatures).toEqual([])
    } finally {
      await invokeMock('plugin_set_features', {
        name: 'demo-toolkit',
        enable: initial.enabledFeatures,
        disable: null,
      })
    }
  })
})
