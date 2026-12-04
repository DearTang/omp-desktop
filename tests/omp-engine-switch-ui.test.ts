/**
 * 引擎侧开关的**组件级**交互用例（2026-10-09 审计指出的覆盖缺口）。
 *
 * 此前的 tests/omp-engine-switches.test.ts 只覆盖到 RPC / transcript 层，
 * 而「开关按能力门控显示」「快速连点的乱序回滚」「会话退出后不可点」这些
 * 恰好都在组件里——审计报出的竞态正落在这条无覆盖路径上。
 *
 * 另含工具结果图片的外链拦截：工具结果内容由模型/agent 决定，展开卡片不得请求
 * 任意远端 URL（CSP 的 img-src 放行了 https:）。
 */
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick, reactive } from 'vue'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import { createTranscriptState } from '@/services/omp/transcript'
import ContextPanel from '@/views/workbench/components/ContextPanel.vue'
import ToolCard from '@/views/workbench/components/ToolCard.vue'
import type { ToolCallView } from '@/services/omp/transcript'

setupMyUII18n(i18n)

vi.mock('@/composables/useViewActive', () => ({ useViewActive: () => ({ value: true }) }))
vi.mock('@/composables/useNow', () => ({ useNow: () => ({ value: Date.now() }) }))
// 不需要 stub __TAURI_INTERNALS__：happy-dom 下 globalThis 天然没有该键，
// isTauriRuntime()（按 `'__TAURI_INTERNALS__' in window` 存在性判定）本来就返回 false。
// 此前写 vi.stubGlobal(name, undefined) 反而**创建**了值为 undefined 的属性——`in` 判定
// 变成 true，走的是异常兜底路径而非注释声称的「非 Tauri 路径」，两条路恰好都返回空串
// 才没暴露。真要控制该判定，应 mock @/api/omp/bridge 的 isTauriRuntime。

function toolOf(overrides: Partial<ToolCallView> = {}): ToolCallView {
  return {
    id: 't1',
    name: 'read',
    argsText: '{"path":"a.png"}',
    output: '',
    status: 'success',
    ...overrides,
  }
}

function mountTool(tool: ToolCallView) {
  return mount(ToolCard, {
    props: { tool, live: false },
    global: { plugins: [ElementPlus, i18n] },
  })
}

describe('ContextPanel：引擎自动压缩开关', () => {
  const mountPanel = (statusPatch: Record<string, unknown> = {}) => {
    const status = reactive({ ...createTranscriptState().status, ...statusPatch })
    const wrapper = mount(ContextPanel, {
      props: { status: status as never },
      global: { plugins: [ElementPlus, i18n] },
    })
    return { wrapper, status }
  }

  it('开关反映 status.autoCompactionEnabled', () => {
    // MyToggle 自绘：勾选态是开关本体的 aria-checked（不再是 is-checked 类）
    expect(mountPanel({ autoCompactionEnabled: true }).wrapper.find('.my-toggle__track').attributes('aria-checked')).toBe('true')
    expect(mountPanel({ autoCompactionEnabled: false }).wrapper.find('.my-toggle__track').attributes('aria-checked')).toBe('false')
  })

  it('翻转时向父级 emit 布尔值（MyToggle 的载荷是宽类型，须归一为 true）', async () => {
    const { wrapper } = mountPanel({ autoCompactionEnabled: true })
    await wrapper.find('.my-toggle__track').trigger('click')
    const events = wrapper.emitted('toggle-engine-compaction')
    expect(events).toBeTruthy()
    expect(events?.[0]).toEqual([false])
  })

  it('非布尔载荷一律归一为 false（不把字符串当开启）', async () => {
    const { wrapper } = mountPanel({ autoCompactionEnabled: true })
    const toggle = wrapper.findComponent({ name: 'MyToggle' })
    toggle.vm.$emit('update:modelValue', 'false')
    await nextTick()
    expect(wrapper.emitted('toggle-engine-compaction')?.[0]).toEqual([false])
  })

  it('清空上下文按钮只发出动作，不在这里直接调用 RPC', async () => {
    const { wrapper } = mountPanel()
    expect(wrapper.props('clearContextSupported')).toBe(true)
    const button = wrapper.findAll('button').find((item) => item.text().includes('清空上下文'))
    expect(button, wrapper.html()).toBeTruthy()
    await button!.trigger('click')
    expect(wrapper.emitted('clear-context')).toEqual([[]])
  })

  it('旧版引擎不展示清空上下文入口', () => {
    const status = reactive(createTranscriptState().status)
    const wrapper = mount(ContextPanel, {
      props: { status: status as never, clearContextSupported: false },
      global: { plugins: [ElementPlus, i18n] },
    })
    expect(wrapper.text()).not.toContain('清空上下文')
    expect(wrapper.text()).toContain('压缩上下文')
  })

  it('远端只读面板不展示清空上下文入口', () => {
    const status = reactive(createTranscriptState().status)
    const wrapper = mount(ContextPanel, {
      props: { status: status as never, readOnly: true },
      global: { plugins: [ElementPlus, i18n] },
    })
    expect(wrapper.text()).not.toContain('清空上下文')
  })
})

describe('工具结果图片：外链拦截（安全边界）', () => {
  // blob 目录解析在 happy-dom（无 __TAURI_INTERNALS__）下天然返回空串，
  // blob 引用被过滤、data: 原样——无需任何 stub（见文件头注释）。

  it('http(s) 图片地址不渲染（模型可控外链不得触发请求）——展开态同样拦', async () => {
    const wrapper = mountTool(
      toolOf({
        images: [{ data: 'https://tracker.example.com/pixel.png', mimeType: 'image/png' }],
      }),
    )
    // 展开（图片真正参与渲染的路径）后仍不得出现外链
    await wrapper.find('.tool-head').trigger('click')
    await nextTick()
    await nextTick()
    expect(wrapper.find('.tool-body').exists()).toBe(true)
    expect(wrapper.html()).not.toContain('tracker.example.com')
    // 也不该留下空的 img 占位
    expect(wrapper.find('.tool-body img').exists()).toBe(false)
  })

  it('data: 图片正常渲染（工具图的合法形态）', async () => {
    const wrapper = mountTool(
      toolOf({ images: [{ data: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png' }] }),
    )
    // 工具卡片默认折叠，图片只在展开区渲染（刻意的：行内塞图会让消息流高度失控）
    await wrapper.find('.tool-head').trigger('click')
    await nextTick()
    await nextTick()
    expect(wrapper.html()).toContain('data:image/png;base64,iVBORw0KGgo=')
  })

  it('折叠态不渲染图片（含外链）——避免行内触发请求与高度失控', async () => {
    const wrapper = mountTool(
      toolOf({ images: [{ data: 'https://tracker.example.com/pixel.png', mimeType: 'image/png' }] }),
    )
    await nextTick()
    await nextTick()
    expect(wrapper.find('.tool-body').exists()).toBe(false)
    expect(wrapper.html()).not.toContain('tracker.example.com')
  })
})

describe('消息图片：外链仍放行（与工具图区别对待）', () => {
  it('MessageRow 对 http(s) 图片照常渲染', async () => {
    const MessageRow = (await import('@/views/workbench/components/MessageRow.vue')).default
    const wrapper = mount(MessageRow, {
      props: {
        message: {
          id: 'm1',
          role: 'user',
          text: '看图',
          thinking: '',
          tools: [],
          images: [{ data: 'https://example.com/photo.png', mimeType: 'image/png' }],
          streaming: false,
        },
        summary: null,
        busy: false,
        pendingPlanId: null,
      },
      global: { plugins: [ElementPlus, i18n] },
    })
    await nextTick()
    await nextTick()
    expect(wrapper.html()).toContain('https://example.com/photo.png')
  })
})
