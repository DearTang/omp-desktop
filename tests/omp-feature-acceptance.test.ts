/**
 * 五项改动的组件级行为契约（②扩展状态卡 / ③工具卡跳 git / ⑤批量折叠）。
 *
 * 这几条都是「props 声明对了但渲染不对」的坑高发处，组件挂载才能测出来：
 * - Boolean 类型的可选 prop 在 withDefaults 里会被 Vue 推断成「未传即 false」，
 *   defaultExpanded 漏写就会让每张工具卡都以收起态起步；
 * - force 同理漏写则 `?? ownExpanded` 永远走不到，全局折叠静默失效。
 * 单测层面（transcript / prompt-history）覆盖不到这两条，故单列本文件。
 */
import { describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import ExtensionWidgetCards from '@/views/workbench/components/ExtensionWidgetCards.vue'
import ToolCard from '@/views/workbench/components/ToolCard.vue'
import type { ToolCallView } from '@/services/omp/transcript'

setupMyUII18n(i18n)

describe('②扩展状态卡渲染', () => {
  it('statuses 与 widgets 都出卡，key 与文本按原样显示', () => {
    const w = mount(ExtensionWidgetCards, {
      props: {
        statuses: [{ key: 'my-plugin', text: '正在同步索引' }],
        widgets: [{ key: 'build', lines: ['3 个产物就绪', 'CI 通过'], more: 2 }],
      },
      global: { plugins: [i18n, ElementPlus] },
    })
    const cards = w.findAll('.ext-card')
    expect(cards).toHaveLength(2)
    expect(w.text()).toContain('my-plugin')
    expect(w.text()).toContain('正在同步索引')
    expect(w.text()).toContain('3 个产物就绪')
    expect(w.text()).toContain('CI 通过')
    // 超出行数上限的计数必须显式告诉用户，而不是静默吞掉
    expect(w.text()).toContain('2')
  })

  it('没有内容时完全不占位（状态条下方不该空一块）', () => {
    const w = mount(ExtensionWidgetCards, {
      props: { statuses: [], widgets: [] },
      global: { plugins: [i18n, ElementPlus] },
    })
    expect(w.find('.ext-cards').exists()).toBe(false)
  })

  it('文本原样渲染，不解析 HTML（扩展是第三方产出）', () => {
    const w = mount(ExtensionWidgetCards, {
      props: { statuses: [{ key: 'x', text: '<img src=x onerror=alert(1)>' }], widgets: [] },
      global: { plugins: [i18n, ElementPlus] },
    })
    expect(w.find('img').exists()).toBe(false)
    expect(w.text()).toContain('<img src=x onerror=alert(1)>')
  })
})

describe('③工具卡路径按钮', () => {
  function tool(args: Record<string, unknown>, name = 'edit'): ToolCallView {
    return {
      id: 't1',
      name,
      status: 'success',
      argsText: JSON.stringify(args),
      output: '',
      addedLines: 0,
      durationMs: 5,
    } as unknown as ToolCallView
  }

  it('edit 类给出「查看该文件」按钮，title 带完整路径', () => {
    const w = mount(ToolCard, {
      props: { tool: tool({ file_path: 'F:/proj/src/views/a/index.ts' }) },
      global: { plugins: [i18n, ElementPlus] },
    })
    const btn = w.find('.tool-open')
    expect(btn.exists()).toBe(true)
    // 路径不能被 basename 截掉——同名文件在面板里定位不到
    expect(btn.attributes('title')).toContain('src/views/a/index.ts')
  })

  it('点击时把完整路径抛给宿主', async () => {
    const w = mount(ToolCard, {
      props: { tool: tool({ file_path: 'F:/proj/src/views/a/index.ts' }) },
      global: { plugins: [i18n, ElementPlus] },
    })
    await w.find('.tool-open').trigger('click')
    expect(w.emitted('open-file')?.[0]).toEqual(['F:/proj/src/views/a/index.ts'])
  })

  it('URL 与 glob 不是可定位的文件路径：不给按钮', () => {
    const url = mount(ToolCard, {
      props: { tool: tool({ url: 'https://example.com/a' }, 'fetch') },
      global: { plugins: [i18n, ElementPlus] },
    })
    expect(url.find('.tool-open').exists()).toBe(false)

    const glob = mount(ToolCard, {
      props: { tool: tool({ pattern: '**/*.ts' }, 'grep') },
      global: { plugins: [i18n, ElementPlus] },
    })
    expect(glob.find('.tool-open').exists()).toBe(false)
  })

  it('点工具头（展开/收起）不该误触发跳转', async () => {
    const w = mount(ToolCard, {
      props: { tool: tool({ file_path: 'F:/proj/a.ts' }) },
      global: { plugins: [i18n, ElementPlus] },
    })
    await w.find('.tool-head').trigger('click')
    expect(w.emitted('open-file')).toBeUndefined()
  })
})

describe('⑤批量折叠的 force 下压', () => {
  /** 一张有参数与输出的 edit 卡：卡片折叠态由 .tool-body 是否渲染体现 */
  const mkTool = (): ToolCallView =>
    ({
      id: 't1',
      name: 'edit',
      status: 'success',
      argsText: JSON.stringify({ file_path: 'a.ts' }),
      output: '输出内容',
      addedLines: 1,
      durationMs: 1,
    }) as unknown as ToolCallView

  const mountTool = (props: Record<string, unknown>) =>
    mount(ToolCard, { props: { tool: mkTool(), ...props }, global: { plugins: [i18n, ElementPlus] } })

  it('自身初值默认收起；force 优先于初值', () => {
    // 工具卡默认收起是既定行为（读类工具的素材正文更要收着）
    expect(mountTool({}).find('.tool-body').exists()).toBe(false)
    expect(mountTool({ force: true }).find('.tool-body').exists()).toBe(true)
    // 初值说展开，但 force 说折叠 → force 赢
    expect(mountTool({ force: false, defaultExpanded: true }).find('.tool-body').exists()).toBe(false)
  })

  it('虚拟化后重新挂载仍保留用户的手动选择', () => {
    const w = mountTool({})
    expect(w.find('.tool-body').exists()).toBe(false)
    return w.find('.tool-head').trigger('click').then(() => {
      expect(w.emitted('expanded-change')?.at(-1)).toEqual([true])
      w.unmount()
      const restored = mountTool({ controlledExpanded: true })
      expect(restored.find('.tool-body').exists()).toBe(true)
      restored.unmount()
    })
  })

  it('force 覆盖下手动切换能脱离全局控制（先置空再翻自己的状态）', async () => {
    const w = mountTool({ force: true })
    await flushPromises()
    expect(w.find('.tool-body').exists()).toBe(true)
    await w.find('.tool-head').trigger('click')
    // force 仍是 true（父级没改），但用户已脱离全局控制：此刻应收起
    expect(w.find('.tool-body').exists()).toBe(false)
  })
})