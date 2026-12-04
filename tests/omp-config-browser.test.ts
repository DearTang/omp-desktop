import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import { MyCheckbox, MyCollapse, MyInput } from '@/components/MyUI'
import { listOmpConfigEntries } from '@/api/omp/commands'
import type { OmpConfigEntry } from '@/api/omp/types'
import { isCapabilityConfigEntry, matchesConfigSearch } from '@/services/omp/config-capabilities'
import OmpConfigBrowser from '@/views/settings/components/OmpConfigBrowser.vue'

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

vi.mock('@/api/omp/commands', () => ({
  listOmpConfigEntries: vi.fn(),
  saveOmpConfigEntries: vi.fn(),
}))

vi.mock('@/api/omp/bridge', () => ({
  canInvokeCommands: () => true,
  isTauriRuntime: () => true,
}))

vi.mock('@/stores/modules/omp-settings', () => ({
  useOmpSettingsStore: () => ({ activeWorkspace: 'F:/demo' }),
}))

function entry(key: string, tab: string, value = ''): OmpConfigEntry {
  return { key, tab, value, kind: 'string', options: [], set: true, redacted: false }
}

const ENTRIES = [
  entry('browser.headless', 'tools', 'false'),
  entry('computer.enabled', 'tools', 'true'),
  entry('memory.backend', 'memory', 'off'),
  entry('compaction.threshold', 'context', '0.8'),
  entry('task.maxConcurrency', 'tasks', '5'),
  entry('tools.webSearch', 'tools', 'exa'),
  entry('web_search.enabled', 'tools', 'true'),
  entry('providers.default', 'providers', 'openai'),
  entry('theme.dark', 'appearance', 'titanium'),
]

beforeEach(() => {
  vi.mocked(listOmpConfigEntries).mockReset()
  vi.mocked(listOmpConfigEntries).mockResolvedValue(ENTRIES)
})

describe('OMP 配置能力过滤', () => {
  it('能力相关设置覆盖 browser/computer/memory/compaction/task/tools/providers', () => {
    expect(ENTRIES.filter(isCapabilityConfigEntry).map((item) => item.key)).toEqual([
      'browser.headless',
      'computer.enabled',
      'memory.backend',
      'compaction.threshold',
      'task.maxConcurrency',
      'tools.webSearch',
      'web_search.enabled',
      'providers.default',
    ])
  })

  it('搜索同时匹配 key、value 与 tab', () => {
    expect(ENTRIES.filter((item) => matchesConfigSearch(item, 'headless')).map((item) => item.key)).toEqual(['browser.headless'])
    expect(ENTRIES.filter((item) => matchesConfigSearch(item, 'titanium')).map((item) => item.key)).toEqual(['theme.dark'])
    expect(ENTRIES.filter((item) => matchesConfigSearch(item, 'memory')).map((item) => item.key)).toEqual(['memory.backend'])
  })

  it('关键词或能力过滤时自动展开命中分组', async () => {
    const wrapper = mount(OmpConfigBrowser, { global: { plugins: [ElementPlus, i18n] } })
    await flushPromises()

    const search = wrapper.findAllComponents(MyInput).find((item) => item.classes().includes('toolbar-search'))
    expect(search).toBeTruthy()
    search!.vm.$emit('update:modelValue', 'memory')
    await flushPromises()
    expect(wrapper.findComponent(MyCollapse).props('modelValue')).toEqual(['memory'])

    search!.vm.$emit('update:modelValue', '')
    await flushPromises()
    const capability = wrapper.findAllComponents(MyCheckbox).find((item) => item.text().includes('能力相关'))
    expect(capability).toBeTruthy()
    capability!.vm.$emit('update:modelValue', true)
    await flushPromises()
    expect(wrapper.findComponent(MyCollapse).props('modelValue')).toEqual(['tools', 'memory', 'context', 'tasks', 'providers'])
    expect(wrapper.text()).toContain('browser.headless')
    expect(wrapper.text()).not.toContain('theme.dark')
  })
})
