import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import SkillsPanel from '@/views/settings/components/SkillsPanel.vue'
import { i18n } from '@/languages'
import type { CapabilitiesSnapshot, SkillEntry } from '@/api/omp/types'

/**
 * 技能页的插件来源标注与中文摘要回落。
 *
 * 覆盖三条易回归的路：插件标签渲染（用户据此认出技能属于哪个插件）、
 * 中文摘要优先且 tooltip 标明口径、无摘要时回落英文原文。
 * 遮蔽来源的文案转换（plugin / claude → 人话）也在这里断言——后端新增
 * 来源值时前端静默显示原始英文，是只有这行断言能发现的回归。
 */
const commandMocks = vi.hoisted(() => ({
  listCapabilities: vi.fn(),
  setSkillEnabled: vi.fn(),
  deleteSkill: vi.fn(),
  saveSkill: vi.fn(),
  confirmDialog: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, ...commandMocks }
})

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, confirmDialog: commandMocks.confirmDialog, toast: commandMocks.toast }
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

function skill(overrides: Partial<SkillEntry> = {}): SkillEntry {
  return {
    name: 'demo',
    description: 'English description of the demo skill',
    dir: 'C:/skills/demo',
    source: 'user',
    disabled: false,
    hidden: false,
    shadowedBy: '',
    ...overrides,
  }
}

function snapshot(skills: SkillEntry[], summaries: Record<string, string> = {}): CapabilitiesSnapshot {
  return {
    subagents: [],
    mcpServers: [],
    skills,
    commands: [],
    hooks: [],
    tools: [],
    pluginSkillSummaries: summaries,
    agentDir: 'C:/Users/tester/.omp/agent',
    userMcpPath: 'C:/Users/tester/.omp/agent/mcp.json',
  }
}

async function mountPanel() {
  return mount(SkillsPanel, {
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  for (const mock of Object.values(commandMocks)) mock.mockReset()
  commandMocks.listCapabilities.mockResolvedValue(snapshot([]))
  commandMocks.setSkillEnabled.mockResolvedValue(undefined)
  commandMocks.deleteSkill.mockResolvedValue(undefined)
  commandMocks.saveSkill.mockResolvedValue(undefined)
  commandMocks.confirmDialog.mockResolvedValue(true)
})

describe('技能页插件来源与中文摘要', () => {
  it('插件技能标签显示插件名与版本，用户层技能仍显示来源', async () => {
    commandMocks.listCapabilities.mockResolvedValue(
      snapshot([
        skill({ name: 'ponytail', source: 'plugin', pluginId: 'ponytail@ponytail', pluginName: 'ponytail', pluginVersion: '5.3.3' }),
        skill({ name: 'hive-master', source: 'user' }),
      ]),
    )
    const wrapper = await mountPanel()
    await flushPromises()

    const rows = wrapper.findAll('.cap-row')
    expect(rows).toHaveLength(2)
    // 按名称排序后 ponytail 在前
    expect(rows[0]!.text()).toContain('ponytail')
    expect(rows[0]!.text()).toContain('ponytail @ 5.3.3')
    expect(rows[1]!.text()).toContain('用户')
  })

  it('插件技能有中文摘要时优先展示，tooltip 标明是安检摘要并附英文原文', async () => {
    commandMocks.listCapabilities.mockResolvedValue(
      snapshot(
        [skill({ name: 'ponytail', description: 'Lazy senior dev mode', source: 'plugin', pluginName: 'ponytail', pluginVersion: '5.3.3' })],
        { ponytail: '纯提示词行为规范，无网络、无执行' },
      ),
    )
    const wrapper = await mountPanel()
    await flushPromises()

    const desc = wrapper.find('.cap-desc')
    expect(desc.text()).toBe('纯提示词行为规范，无网络、无执行')
    // 口径必须写在 tooltip 里：summary 讲安全属性，不说明会被当成功能描述读
    const tip = desc.attributes('title') ?? ''
    expect(tip).toContain('安全扫描')
    expect(tip).toContain('Lazy senior dev mode')
  })

  it('插件技能没有中文摘要（如扫描失败）时回落英文原文，不显示占位空串', async () => {
    commandMocks.listCapabilities.mockResolvedValue(
      snapshot([
        skill({ name: 'docx', description: 'Create and edit Word documents', source: 'plugin', pluginName: 'document-skills', pluginVersion: '0.0.0' }),
      ]),
    )
    const wrapper = await mountPanel()
    await flushPromises()

    const desc = wrapper.find('.cap-desc')
    expect(desc.text()).toBe('Create and edit Word documents')
    expect(desc.attributes('title')).toBeUndefined()
  })

  it('遮蔽来源的 plugin / claude 翻成人话，不把内部口径直接丢给用户', async () => {
    commandMocks.listCapabilities.mockResolvedValue(
      snapshot([
        skill({ name: 'claude-api', source: 'agents', shadowedBy: 'agents, plugin, claude' }),
      ]),
    )
    const wrapper = await mountPanel()
    await flushPromises()

    // 徽标本身是固定文案，来源清单在 tooltip 的 content 里
    const shadowTag = wrapper.findAll('.cap-row-title .el-tag').at(-1)!
    expect(shadowTag.text()).toBe('有同名副本')
    const tooltip = wrapper.findComponent({ name: 'MyTooltip' })
    const content = String(tooltip.props('content') ?? '')
    expect(content).toContain('插件')
    expect(content).toContain('.claude')
    expect(content).not.toContain('plugin')
  })

  it('后端未下发 pluginSkillSummaries（旧版本）时不崩，回落英文原文', async () => {
    commandMocks.listCapabilities.mockResolvedValue({
      subagents: [],
      mcpServers: [],
      skills: [skill({ name: 'ponytail', source: 'plugin', pluginName: 'ponytail', pluginVersion: '5.3.3' })],
      commands: [],
      hooks: [],
      tools: [],
      agentDir: '',
      userMcpPath: '',
    } as unknown as CapabilitiesSnapshot)
    const wrapper = await mountPanel()
    await flushPromises()

    expect(wrapper.find('.cap-desc').text()).toBe('English description of the demo skill')
  })

  it('描述只算一次：模板读预计算表，不在渲染里反复调 descOf', async () => {
    // descOf 会走一次 locale 查找（t()），模板里若直接调用它，
    // 每行渲染要查两次（title + 正文），几十行就是几十次多余查表。
    // 这里从**源码**守住这条：模板只读 descMap，descOf 只在 computed 里出现。
    const source = readFileSync(
      resolve(process.cwd(), 'src/views/settings/components/SkillsPanel.vue'),
      'utf8',
    )
    const template = source.slice(source.indexOf('<template>'))
    expect(template, '模板里不该再直接调 descOf(entry)').not.toMatch(/descOf\(/)
    expect(template).toContain('descMap[entry.name]')
    // 预计算表本身必须存在
    expect(source).toContain('const descMap = computed(')
  })

  it('桌面端内置技能显示内置徽章与说明，普通技能不受影响', async () => {
    commandMocks.listCapabilities.mockResolvedValue(
      snapshot([
        skill({ name: 'omp_dt_dynamic_workflows', description: '内置动态工作流说明' }),
        skill({ name: 'hive-master' }),
      ]),
    )
    const wrapper = await mountPanel()
    await flushPromises()

    expect(wrapper.find('.cap-hint').text()).toContain('omp_dt_')
    const rows = wrapper.findAll('.cap-row')
    const builtin = rows.find((row) => row.text().includes('omp_dt_dynamic_workflows'))!
    const plain = rows.find((row) => row.text().includes('hive-master'))!
    expect(builtin.text()).toContain('内置')
    expect(plain.text()).not.toContain('内置')
  })

  it('删除内置技能时确认框提示下次启动会重装', async () => {
    commandMocks.listCapabilities.mockResolvedValue(
      snapshot([skill({ name: 'omp_dt_git_read_discipline' })]),
    )
    const wrapper = await mountPanel()
    await flushPromises()

    const removeButton = wrapper.findAll('.cap-row-actions button').at(0)
    expect(removeButton, '用户层技能应带移除按钮').toBeTruthy()
    await removeButton!.trigger('click')
    await flushPromises()

    const options = commandMocks.confirmDialog.mock.calls.at(-1)?.[0] as { message?: string } | undefined
    expect(String(options?.message ?? '')).toContain('重新安装')
  })
})
