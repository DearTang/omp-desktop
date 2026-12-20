/**
 * MySelect 空 value 选项包装：reka-ui 的 ComboboxItem 对 value === '' 直接抛错
 * （「A <ComboboxItem /> must have a value prop that is not an empty string」），
 * 项目里「全部 / 自动 / 默认」占位选项普遍用空串。包装组件把空串映射成哨兵值，
 * 事件回来再还原成 ''；没有空值选项时不做任何映射。
 */
import { describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { MySelect as MyUiSelect, setupMyUII18n } from 'myui'
import type { SelectGroup } from 'myui'
import { i18n } from '@/languages'
import MySelect from '@/components/MyUI/MySelect.vue'

setupMyUII18n(i18n)

const OPTIONS = [
  { label: '全部', value: '' },
  { label: 'A', value: 'a' },
]

describe('MySelect 空 value 选项包装', () => {
  it('把空串选项与空 modelValue 映射成哨兵值，避免 ComboboxItem 抛错', () => {
    const wrapper = mount(MySelect, {
      props: { modelValue: '', options: OPTIONS },
      global: { plugins: [i18n] },
    })
    const inner = wrapper.findComponent(MyUiSelect)
    const mapped = inner.props('options') as Array<{ value: unknown }>
    expect(mapped[0]?.value).not.toBe('')
    expect(typeof mapped[0]?.value).toBe('object')
    expect(mapped[1]?.value).toBe('a')
    expect(inner.props('modelValue')).toBe(mapped[0]?.value)
  })

  it('选中哨兵值回传空串，普通值原样回传', () => {
    const wrapper = mount(MySelect, {
      props: { modelValue: '', options: OPTIONS },
      global: { plugins: [i18n] },
    })
    const inner = wrapper.findComponent(MyUiSelect)
    const sentinel = (inner.props('options') as Array<{ value: unknown }>)[0]!.value
    inner.vm.$emit('update:modelValue', sentinel)
    inner.vm.$emit('change', sentinel)
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([''])
    expect(wrapper.emitted('change')?.[0]).toEqual([''])
    inner.vm.$emit('update:modelValue', 'a')
    expect(wrapper.emitted('update:modelValue')?.[1]).toEqual(['a'])
    // 关闭态显示空值选项的 label（MySelect 内部按 === 查选项）
    expect(wrapper.text()).toContain('全部')
  })

  it('没有空值选项时不映射（未选择时的 placeholder 行为不变）', () => {
    const wrapper = mount(MySelect, {
      props: { modelValue: '', options: [{ label: 'A', value: 'a' }] },
      global: { plugins: [i18n] },
    })
    const inner = wrapper.findComponent(MyUiSelect)
    expect(inner.props('modelValue')).toBe('')
    expect((inner.props('options') as Array<{ value: unknown }>)[0]?.value).toBe('a')
  })

  it('groups 与 optionProps 自定义 value 字段同样映射', () => {
    const groupFixtures = [
      {
        label: '分组',
        options: [
          { label: '全部', value: '', id: '' },
          { label: 'A', value: '', id: 'a' },
        ],
      },
    ] as unknown as SelectGroup[]
    const wrapper = mount(MySelect, {
      props: {
        modelValue: '',
        optionProps: { label: 'label', value: 'id' },
        groups: groupFixtures,
      },
      global: { plugins: [i18n] },
    })
    const inner = wrapper.findComponent(MyUiSelect)
    const groups = inner.props('groups') as unknown as Array<{ options: Array<{ id: unknown }> }>
    expect(groups[0]?.options[0]?.id).not.toBe('')
    expect(typeof groups[0]?.options[0]?.id).toBe('object')
    expect(groups[0]?.options[1]?.id).toBe('a')
    expect(inner.props('modelValue')).toBe(groups[0]?.options[0]?.id)
    expect(wrapper.text()).toContain('全部')
  })

  it('真实打开下拉不抛错并渲染选项，过滤输入框不出现哨兵值', async () => {
    const wrapper = mount(MySelect, {
      props: { modelValue: '', options: OPTIONS, filterable: true },
      global: { plugins: [i18n] },
      attachTo: document.body,
    })
    const trigger = wrapper.find('.my-select__trigger')
    expect(trigger.exists()).toBe(true)
    await trigger.trigger('click')
    await flushPromises()
    const items = document.body.querySelectorAll('.my-select-dropdown__item')
    expect(items.length).toBeGreaterThan(0)
    expect(Array.from(items).map((item) => item.textContent)).toContain('全部')
    const input = wrapper.find('.my-select__input').element as HTMLInputElement
    expect(input.value).not.toContain('__myui')
    wrapper.unmount()
  })
})
