/**
 * 模型选择器：供应商悬停级联展开（MyCascadeMenu，MyUI v0.21.0）。
 *
 * 锁三件容易回归的事：
 * 1. 供应商作为一级项、每家模型作为二级项，叶子 key/data 都是 `provider/id` 选择器
 *    （与 set_model 的 provider+modelId 同源，同名模型跨供应商才分得清）；
 * 2. 叶子激活 → emit update:modelValue，载荷取自 item.data；
 * 3. 思考等级选择器的宽度修复依赖「包裹层 + :deep」——MyUI 把 class 透传到内层
 *    el-select 且不带 scope id，直接挂在组件上的 scoped 宽度规则静默失效。
 */
import { describe, expect, it } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import ModelPicker from '@/views/workbench/components/ModelPicker.vue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { i18n } from '@/languages'

setupMyUII18n(i18n)

const models = [
  { id: 'glm-5.2', name: 'GLM 5.2', provider: 'zhipu' },
  { id: 'glm-5.2', name: 'GLM 5.2', provider: 'openrouter' },
  { id: 'gpt-5.2', provider: 'openai' },
]

/** 最近一次挂载：cleanup 时先卸载，避免清空 body 后组件仍收到更新（insertBefore null） */
let mounted: VueWrapper | null = null

function mountPicker(props: Record<string, unknown> = {}, pinia: Pinia = createPinia()) {
  setActivePinia(pinia)
  mounted = mount(ModelPicker, {
    props: { models, modelValue: '', ...props },
    // MyPopover 的内容 teleport 到 body，须挂到 body 上才查得到
    attachTo: document.body,
    global: { plugins: [pinia, i18n, ElementPlus] },
  })
  return mounted
}

/** 打开弹层（MyPopover 受控：触发 update:modelValue=true 走宿主状态机） */
async function openPicker(wrapper: ReturnType<typeof mountPicker>) {
  const popover = wrapper.findComponent({ name: 'MyPopover' })
  // EP 的 visible 走 watcher + transition，需等一拍才把内容渲染出来
  await popover.vm.$emit('update:modelValue', true)
  await wrapper.vm.$nextTick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  return wrapper
}

/** 弹层内容在 body 上（不在 wrapper 内） */
function inBody(selector: string): HTMLElement | null {
  return document.body.querySelector<HTMLElement>(selector)
}

/** 每个用例后先卸载再清掉 body 上残留的弹层，避免用例间互相污染 */
function cleanup() {
  mounted?.unmount()
  mounted = null
  document.body.innerHTML = ''
}

describe('ModelPicker：级联菜单结构', () => {
  it('挂载后渲染触发按钮，点开出现搜索框与级联菜单', async () => {
    const wrapper = mountPicker()
    expect(wrapper.find('.picker-trigger').exists()).toBe(true)

    await openPicker(wrapper)
    await wrapper.vm.$nextTick()
    expect(inBody('.picker-search')).not.toBeNull()

    cleanup()
  })

  it('一级是供应商（去重、带模型数量徽标），不把模型平铺出来', async () => {
    const wrapper = await openPicker(mountPicker())
    const root = inBody('.my-cascade-menu__list--root')
    expect(root).not.toBeNull()

    // 三个模型分属 3 家供应商 → 一级只有 3 行
    const rows = root!.querySelectorAll('.my-cascade-menu__row')
    expect(rows).toHaveLength(3)
    const text = root!.textContent ?? ''
    // 一级显示**展示名**（内置供应商走品牌名，见 utils/provider-name.ts 的统一口径）
    expect(text).toContain('OpenRouter')
    expect(text).toContain('OpenAI')
    expect(text).toContain('智谱 GLM')

    cleanup()
  })

  it('同名模型跨供应商时各归各家（不合并成一行）', async () => {
    const wrapper = await openPicker(mountPicker())
    const items = wrapper.findComponent({ name: 'MyCascadeMenu' }).props('items') as Array<{
      key: string
      badge: number
      children?: Array<{ key: string; data?: unknown }>
    }>

    const zhipu = items.find((item) => item.key === 'provider:zhipu')
    const openrouter = items.find((item) => item.key === 'provider:openrouter')
    expect(zhipu?.children?.map((child) => child.key)).toEqual(['zhipu/glm-5.2'])
    expect(openrouter?.children?.map((child) => child.key)).toEqual(['openrouter/glm-5.2'])

    cleanup()
  })

  it('叶子 key 与 data 都是 `provider/id` 选择器；级联行不再渲染 description', async () => {
    const wrapper = await openPicker(mountPicker())
    const items = wrapper.findComponent({ name: 'MyCascadeMenu' }).props('items') as Array<{
      children?: Array<{ key: string; label: string; description?: string; data?: unknown }>
    }>

    const leaves = items.flatMap((item) => item.children ?? [])
    for (const leaf of leaves) {
      expect(leaf.key).toContain('/')
      expect(leaf.data).toBe(leaf.key)
    }

    // 二级菜单不再渲染 description：name 与 id 形如 `GLM 5.2 / glm-5.2` 同时显示
    // 会被误读成两条重叠记录（用户反馈）；同理 name 缺失场景也不再补副标题。
    const zhipuLeaf = leaves.find((leaf) => leaf.key === 'zhipu/glm-5.2')
    expect(zhipuLeaf?.label).toBe('GLM 5.2')
    expect(zhipuLeaf?.description).toBeUndefined()
    const openaiLeaf = leaves.find((leaf) => leaf.key === 'openai/gpt-5.2')
    expect(openaiLeaf?.label).toBe('gpt-5.2')
    expect(openaiLeaf?.description).toBeUndefined()

    cleanup()
  })

  it('current 作为 activeKey 传入（选中叶子打勾、祖先行显示选中迹象）', async () => {
    const wrapper = await openPicker(mountPicker({ modelValue: 'zhipu/glm-5.2' }))
    expect(wrapper.findComponent({ name: 'MyCascadeMenu' }).props('activeKey')).toBe('zhipu/glm-5.2')

    cleanup()
  })

  /**
   * 用户报的现象：同一个模型选择器，有时 a 在上有时 a 在下。
   * 根因是上游两条通道顺序不同（CLI `omp models --json` 字母序、
   * RPC get_available_models 按 models.yml 声明序），选择器不能沿用数组顺序。
   */
  it('一级供应商未登记时按字母序，与输入顺序无关', async () => {
    const shuffled = [
      { id: 'glm-5.2', provider: 'zhipu' },
      { id: 'gpt-5.2', provider: 'openai' },
      { id: 'm3', provider: 'minimax' },
    ]
    const wrapper = await openPicker(mountPicker({ models: shuffled }))
    const items = wrapper.findComponent({ name: 'MyCascadeMenu' }).props('items') as Array<{ key: string }>

    expect(items.map((item) => item.key)).toEqual(['provider:minimax', 'provider:openai', 'provider:zhipu'])

    cleanup()
  })

  it('一级按 providerOrder 排（已登记在前），未登记的字母序追加', async () => {
    const wrapper = await openPicker(
      mountPicker({
        models: [
          { id: 'a', provider: 'alpha' },
          { id: 'z', provider: 'zeta' },
          { id: 'o', provider: 'openai' },
        ],
        providerOrder: ['omp:zeta', 'custom:openai'],
      }),
    )
    const items = wrapper.findComponent({ name: 'MyCascadeMenu' }).props('items') as Array<{ key: string }>

    expect(items.map((item) => item.key)).toEqual(['provider:zeta', 'provider:openai', 'provider:alpha'])

    cleanup()
  })

  it('同一供应商下的模型按 id 排序，不沿用上游顺序', async () => {
    const wrapper = await openPicker(
      mountPicker({
        models: [
          { id: 'glm-5.3', provider: 'zhipu' },
          { id: 'glm-4.5', provider: 'zhipu' },
          { id: 'glm-5', provider: 'zhipu' },
        ],
      }),
    )
    const items = wrapper.findComponent({ name: 'MyCascadeMenu' }).props('items') as Array<{
      key: string
      children?: Array<{ key: string }>
    }>

    const zhipu = items.find((item) => item.key === 'provider:zhipu')
    expect(zhipu?.children?.map((child) => child.key)).toEqual([
      'zhipu/glm-4.5',
      'zhipu/glm-5',
      'zhipu/glm-5.3',
    ])

    cleanup()
  })

  /**
   * 用户报「模型选择顺序不一致」：管理页模型表按 models.yml 声明序（可拖拽重排），
   * 选择器却按字母序——两边同一供应商的模型顺序对不上。
   */
  it('二级按 modelOrder 声明序排（= 管理页表格序），未登记的字母序追加', async () => {
    const wrapper = await openPicker(
      mountPicker({
        models: [
          { id: 'hy4-preview-f', provider: 'wu-gateway' },
          { id: 'glm-5.3-flash', provider: 'wu-gateway' },
          { id: 'deepseek-v4.1-flash', provider: 'wu-gateway' },
          { id: 'extra-a', provider: 'wu-gateway' },
          { id: 'another', provider: 'wu-gateway' },
        ],
        modelOrder: { 'wu-gateway': ['glm-5.3-flash', 'deepseek-v4.1-flash', 'hy4-preview-f'] },
      }),
    )
    const items = wrapper.findComponent({ name: 'MyCascadeMenu' }).props('items') as Array<{
      key: string
      children?: Array<{ key: string }>
    }>

    const wu = items.find((item) => item.key === 'provider:wu-gateway')
    expect(wu?.children?.map((child) => child.key)).toEqual([
      'wu-gateway/glm-5.3-flash',
      'wu-gateway/deepseek-v4.1-flash',
      'wu-gateway/hy4-preview-f',
      // 未登记的按字母序追加在已登记之后
      'wu-gateway/another',
      'wu-gateway/extra-a',
    ])

    cleanup()
  })
})

describe('ModelPicker：单模型供应商点一级行即选中', () => {
  /** zhipu 只有一个模型，openai 有两个：正好覆盖「一键选中 / 照旧展开」两态 */
  const mixed = [
    { id: 'glm-5.2', provider: 'zhipu' },
    { id: 'gpt-5.2', provider: 'openai' },
    { id: 'gpt-5.2-mini', provider: 'openai' },
  ]

  function providerRow(provider: string): HTMLElement {
    const row = document.body.querySelector<HTMLElement>(`[data-key="provider:${provider}"]`)
    expect(row).not.toBeNull()
    return row!
  }

  it('点单模型供应商行 → 直接 emit 该模型（不再需要点二级）', async () => {
    const wrapper = await openPicker(mountPicker({ models: mixed }))
    providerRow('zhipu').click()
    await wrapper.vm.$nextTick()

    expect(wrapper.emitted('update:modelValue')).toEqual([['zhipu/glm-5.2']])

    cleanup()
  })

  it('点单模型供应商行不会顺手把它展开（拦截发生在库的点击处理之前）', async () => {
    const wrapper = await openPicker(mountPicker({ models: mixed }))
    providerRow('zhipu').click()
    await wrapper.vm.$nextTick()

    // 库暴露的展开链；拦截失效时这里会是 ['provider:zhipu']
    const menu = wrapper.findComponent({ name: 'MyCascadeMenu' }).vm as unknown as {
      activeKeys: () => string[]
    }
    expect(menu.activeKeys()).toEqual([])

    cleanup()
  })

  it('多模型供应商行照旧只展开，不写回选择器', async () => {
    const wrapper = await openPicker(mountPicker({ models: mixed }))
    providerRow('openai').click()
    await wrapper.vm.$nextTick()

    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    // 展开链要真的动起来——否则「点单模型行没展开」的断言空转（点根本没被处理）
    const menu = wrapper.findComponent({ name: 'MyCascadeMenu' }).vm as unknown as {
      activeKeys: () => string[]
    }
    expect(menu.activeKeys()).toEqual(['provider:openai'])

    cleanup()
  })
})

describe('ModelPicker：选择与事件', () => {
  it('叶子激活 → 用 data 里的选择器 emit update:modelValue', async () => {
    const wrapper = await openPicker(mountPicker())
    wrapper.findComponent({ name: 'MyCascadeMenu' }).vm.$emit('select', {
      item: { key: 'openrouter/glm-5.2', data: 'openrouter/glm-5.2' },
      key: 'openrouter/glm-5.2',
      level: 1,
      path: [],
    })
    await wrapper.vm.$nextTick()

    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['openrouter/glm-5.2'])

    cleanup()
  })

  it('data 缺失时回落到 key（仍能选对）', async () => {
    const wrapper = await openPicker(mountPicker())
    wrapper.findComponent({ name: 'MyCascadeMenu' }).vm.$emit('select', {
      item: { key: 'zhipu/glm-5.2' },
      key: 'zhipu/glm-5.2',
      level: 1,
      path: [],
    })
    await wrapper.vm.$nextTick()

    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['zhipu/glm-5.2'])

    cleanup()
  })

  it('「管理模型」入口 emit manage', async () => {
    const wrapper = await openPicker(mountPicker())
    const button = inBody('.picker-manage')
    expect(button).not.toBeNull()
    button!.click()
    await wrapper.vm.$nextTick()

    expect(wrapper.emitted('manage')).toHaveLength(1)

    cleanup()
  })

  it('搜索态跨供应商平铺命中，且不再渲染级联菜单', async () => {
    const wrapper = await openPicker(mountPicker())
    const popover = wrapper.findComponent({ name: 'MyPopover' })
    // 搜索词直接驱动组件内部状态：通过 MyInput 的 v-model 写入
    const search = popover.findComponent({ name: 'MyInput' })
    search.vm.$emit('update:modelValue', 'gpt')
    await wrapper.vm.$nextTick()

    const rows = document.body.querySelectorAll('.picker-row')
    expect(rows).toHaveLength(1)
    expect(inBody('.my-cascade-menu__list')).toBeNull()

    cleanup()
  })
})

describe('ModelPicker：常用模型快捷区', () => {
  const frequentModels = [
    { id: 'a', provider: 'p1' },
    { id: 'b', provider: 'p2' },
    { id: 'c', provider: 'p3' },
    { id: 'd', provider: 'p4' },
  ]

  it('按选择次数展示前 3 个，点一行直接选中并累加偏好', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const settings = useOmpSettingsStore()
    for (let i = 0; i < 4; i += 1) settings.noteModelChoice('p1/a')
    for (let i = 0; i < 3; i += 1) settings.noteModelChoice('p2/b')
    for (let i = 0; i < 2; i += 1) settings.noteModelChoice('p3/c')
    settings.noteModelChoice('p4/d')

    const wrapper = await openPicker(mountPicker({ models: frequentModels }, pinia))
    const frequent = document.body.querySelector<HTMLElement>('.picker-frequent')
    expect(frequent).not.toBeNull()
    const rows = [...frequent!.querySelectorAll<HTMLElement>('.picker-row')]
    expect(rows).toHaveLength(3)
    expect(rows[0].textContent).toContain('p1')
    expect(rows[1].textContent).toContain('p2')
    expect(rows[2].textContent).toContain('p3')
    // 第 4 名不进快捷区
    expect(frequent!.textContent).not.toContain('p4')

    rows[0].click()
    await wrapper.vm.$nextTick()
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['p1/a'])
    expect(settings.modelChoiceStats['p1/a'].count).toBe(5)

    cleanup()
  })

  it('统计键与清单只差 provider 大小写时照样命中', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    useOmpSettingsStore().noteModelChoice('P1/a')

    await openPicker(mountPicker({ models: frequentModels }, pinia))

    const rows = document.body.querySelectorAll('.picker-frequent .picker-row')
    expect(rows).toHaveLength(1)
    expect(rows[0].textContent).toContain('a')

    cleanup()
  })

  it('裸 id 的统计（/model 只上报 id）按模型 id 兜底命中', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    useOmpSettingsStore().noteModelChoice('b')

    await openPicker(mountPicker({ models: frequentModels }, pinia))

    const rows = document.body.querySelectorAll('.picker-frequent .picker-row')
    expect(rows).toHaveLength(1)
    expect(rows[0].textContent).toContain('b')

    cleanup()
  })

  it('统计为空时兜底展示当前模型（打开选择器不空着）', async () => {
    await openPicker(mountPicker({ models: frequentModels, modelValue: 'p2/b' }))

    const rows = document.body.querySelectorAll('.picker-frequent .picker-row')
    expect(rows).toHaveLength(1)
    expect(rows[0].textContent).toContain('b')

    cleanup()
  })

  it('清单里已不存在的偏好不展示（供应商被禁用 / 删除后自动消失）', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    useOmpSettingsStore().noteModelChoice('ghost/gone')

    await openPicker(mountPicker({}, pinia))

    expect(document.body.querySelector('.picker-frequent')).toBeNull()

    cleanup()
  })

  it('搜索态不展示常用区，避免与平铺结果抢视线', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    useOmpSettingsStore().noteModelChoice('zhipu/glm-5.2')

    const wrapper = await openPicker(mountPicker({}, pinia))
    expect(document.body.querySelector('.picker-frequent')).not.toBeNull()

    wrapper.findComponent({ name: 'MyPopover' }).findComponent({ name: 'MyInput' }).vm.$emit('update:modelValue', 'glm')
    await wrapper.vm.$nextTick()

    expect(document.body.querySelector('.picker-frequent')).toBeNull()

    cleanup()
  })
})

describe('ModelPicker：能力标签渲染', () => {
  /** 视觉模型与纯文本模型混排：正好覆盖「有标签 / 无标签」两态 */
  const mixedModels = [
    { id: 'glm-4.6v', name: 'GLM 4.6V', provider: 'zhipu', input: ['text', 'image'] },
    { id: 'glm-5.2', name: 'GLM 5.2', provider: 'zhipu', input: ['text'] },
  ]

  /** 写搜索词切到平铺态：级联态的面板要悬停才展开，happy-dom 下拿不到 */
  async function searchFor(wrapper: ReturnType<typeof mountPicker>, keyword: string) {
    const popover = wrapper.findComponent({ name: 'MyPopover' })
    popover.findComponent({ name: 'MyInput' }).vm.$emit('update:modelValue', keyword)
    await wrapper.vm.$nextTick()
  }

  it('视觉模型挂视觉标签，纯文本模型一个标签都不挂', async () => {
    const wrapper = await openPicker(mountPicker({ models: mixedModels }))
    await searchFor(wrapper, 'glm')

    const rows = document.body.querySelectorAll('.picker-row')
    expect(rows).toHaveLength(2)
    expect(rows[0].querySelectorAll('.cap-tag')).toHaveLength(1)
    expect(rows[0].querySelector('.cap-tag')?.textContent).toContain('视觉')
    expect(rows[1].querySelectorAll('.cap-tag')).toHaveLength(0)

    cleanup()
  })

  it('标签带 title 兜底（窄行里文字被省略时仍可读全名）', async () => {
    const wrapper = await openPicker(mountPicker({ models: mixedModels }))
    await searchFor(wrapper, '4.6v')

    expect(document.body.querySelector<HTMLElement>('.cap-tag')?.title).toBe('视觉')

    cleanup()
  })

  it('input 缺失时按纯文本处理，不渲染任何标签', async () => {
    const wrapper = await openPicker(mountPicker({ models: [{ id: 'glm-5', provider: 'zhipu' }] }))
    await searchFor(wrapper, 'glm')

    expect(document.body.querySelectorAll('.picker-row')).toHaveLength(1)
    expect(document.body.querySelectorAll('.cap-tag')).toHaveLength(0)

    cleanup()
  })
})

describe('ModelPicker：搜索平铺态标出供应商', () => {
  /** 写搜索词切到平铺态（happy-dom 下级联面板要悬停才展开，拿不到） */
  async function searchFor(wrapper: ReturnType<typeof mountPicker>, keyword: string) {
    const popover = wrapper.findComponent({ name: 'MyPopover' })
    popover.findComponent({ name: 'MyInput' }).vm.$emit('update:modelValue', keyword)
    await wrapper.vm.$nextTick()
  }

  it('平铺行带供应商展示名（同名模型跨供应商分得清）', async () => {
    const wrapper = await openPicker(
      mountPicker({
        models: [
          { id: 'glm-5.2', name: 'GLM 5.2', provider: 'zhipu' },
          { id: 'glm-5.2', name: 'GLM 5.2', provider: 'openrouter' },
        ],
        providerAliases: { 'minimax-wu': 'minimax-code-wu' },
      }),
    )
    await searchFor(wrapper, 'glm')

    const rows = document.body.querySelectorAll('.picker-row')
    expect(rows).toHaveLength(2)
    const marks = [...rows].map((row) => row.querySelector('.picker-row-provider')?.textContent)
    expect(marks).toContain('智谱 GLM')
    expect(marks).toContain('OpenRouter')

    cleanup()
  })

  it('按供应商展示名也能搜到该家的模型', async () => {
    const wrapper = await openPicker(
      mountPicker({
        models: [{ id: 'MiniMax-M3.1-Flash', name: 'MiniMax-M3.1-Flash', provider: 'minimax-wu' }],
        providerAliases: { 'minimax-wu': 'minimax-code-wu' },
      }),
    )
    await searchFor(wrapper, 'code-wu')

    expect(document.body.querySelectorAll('.picker-row')).toHaveLength(1)

    cleanup()
  })
})

describe('ModelPicker：搜索态弹层宽度自适应', () => {
  /** MyPopover 把 width 当 $attrs 透传给内部 el-popover，props() 里读不到 */
  function widthOf(wrapper: ReturnType<typeof mountPicker>): number {
    const vm = wrapper.findComponent({ name: 'MyPopover' }).vm as unknown
    const attrs = vm && typeof vm === 'object' && '$attrs' in vm ? vm.$attrs : {}
    return Number((attrs as Record<string, unknown>)['width'])
  }

  it('命中的模型名很长时弹层比默认态宽，且不超过 420', async () => {
    const wrapper = await openPicker(
      mountPicker({
        models: [
          { id: 'a', name: 'a', provider: 'p' },
          { id: 'workbuddy-ai/hy-image-generation-long-model-name', name: 'workbuddy-ai/hy-image-generation-long-model-name', provider: 'maggie' },
        ],
      }),
    )
    const base = widthOf(wrapper)

    const popover = wrapper.findComponent({ name: 'MyPopover' })
    popover.findComponent({ name: 'MyInput' }).vm.$emit('update:modelValue', 'hy-image')
    await wrapper.vm.$nextTick()

    const searched = widthOf(wrapper)
    expect(searched).toBeGreaterThan(base)
    expect(searched).toBeLessThanOrEqual(420)

    cleanup()
  })

  it('清空搜索词后宽度回到默认态', async () => {
    const wrapper = await openPicker(
      mountPicker({
        models: [{ id: 'workbuddy-ai/hy-image-generation-long-model-name', name: 'workbuddy-ai/hy-image-generation-long-model-name', provider: 'maggie' }],
      }),
    )
    const base = widthOf(wrapper)
    const popover = wrapper.findComponent({ name: 'MyPopover' })
    const input = popover.findComponent({ name: 'MyInput' })
    input.vm.$emit('update:modelValue', 'hy-image')
    await wrapper.vm.$nextTick()
    expect(widthOf(wrapper)).toBeGreaterThan(base)

    input.vm.$emit('update:modelValue', '')
    await wrapper.vm.$nextTick()
    expect(widthOf(wrapper)).toBe(base)

    cleanup()
  })
})

describe('ModelPicker：空清单的两种呈现', () => {
  it('清单为空且仍在加载 → 显示「正在加载模型…」（不是「没有匹配的模型」）', async () => {
    const wrapper = await openPicker(mountPicker({ models: [], loading: true }))

    expect(inBody('.my-empty__description')?.textContent).toContain('正在加载模型')
    expect(inBody('.my-empty__description')?.textContent).not.toContain('没有匹配的模型')

    cleanup()
  })

  it('清单为空且不在加载 → 才是「没有匹配的模型」', async () => {
    const wrapper = await openPicker(mountPicker({ models: [], loading: false }))

    expect(inBody('.my-empty__description')?.textContent).toContain('没有匹配的模型')

    cleanup()
  })

  it('清单非空时不受 loading 影响（照常渲染级联菜单）', async () => {
    const wrapper = await openPicker(mountPicker({ loading: true }))

    expect(inBody('.my-cascade-menu__list--root')).not.toBeNull()

    cleanup()
  })
})

describe('ModelPicker：触发按钮显示名', () => {
  it('有友好名时补上供应商**展示名**前缀（同名模型跨供应商能看出是哪家）', () => {
    const wrapper = mountPicker({ modelValue: 'zhipu/glm-5.2', label: 'GLM 5.2' })
    expect(wrapper.find('.picker-trigger-label').text()).toBe('智谱 GLM/GLM 5.2')
    cleanup()
  })

  it('友好名已含斜杠时不再重复加前缀', () => {
    const wrapper = mountPicker({ modelValue: 'zhipu/glm-5.2', label: 'zhipu/GLM 5.2' })
    expect(wrapper.find('.picker-trigger-label').text()).toBe('zhipu/GLM 5.2')
    cleanup()
  })

  it('无友好名时用展示名拼选择器（内置走品牌名）', () => {
    const wrapper = mountPicker({ modelValue: 'zhipu/glm-5.2' })
    expect(wrapper.find('.picker-trigger-label').text()).toBe('智谱 GLM/glm-5.2')
    cleanup()
  })

  it('models.yml 里的别名优先于品牌名（同一家的名字各界面一致）', () => {
    const wrapper = mountPicker({
      modelValue: 'minimax-wu/MiniMax-M3.1-Flash',
      providerAliases: { 'minimax-wu': 'minimax-code-wu' },
    })
    expect(wrapper.find('.picker-trigger-label').text()).toBe('minimax-code-wu/MiniMax-M3.1-Flash')
    cleanup()
  })
})
