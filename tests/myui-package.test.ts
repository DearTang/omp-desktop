import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import {
  MyButton,
  MyDialog,
  MyForm,
  MyFormItem,
  MyIcon,
  MyPopover,
  MyTextArea,
  iconRegistry,
  resolveIcon,
  setupMyUII18n,
} from 'myui'
import { MyImage } from 'myui/media'
import { i18n } from '@/languages'

setupMyUII18n(i18n)

/**
 * 包消费冒烟：ompDesktop v0.16.0 起不再内置 MyUI 源码，全部经 'myui' 包引入。
 * 这里只锁最关键的契约——包可解析、组件可挂载、v0.16 新 API 存在；
 * 组件行为细节由 myui 仓库自己的测试套件覆盖。
 */
describe('myui 包消费冒烟', () => {
  it('MyButton 可从包挂载并渲染插槽', () => {
    const wrapper = mount(MyButton, {
      props: { variant: 'ghost-danger' },
      slots: { default: '彻底删除' },
      global: { plugins: [i18n, ElementPlus] },
    })
    expect(wrapper.text()).toBe('彻底删除')
  })

  it('v0.16 新 API 导出齐全（MyForm/MyFormItem/focus expose 载体/非受控 Popover）', () => {
    expect(MyForm).toBeDefined()
    expect(MyFormItem).toBeDefined()
    expect(MyPopover).toBeDefined()
    expect(MyTextArea).toBeDefined()
    expect(MyDialog).toBeDefined()
    expect(MyImage).toBeDefined()
  })

  it('图标注册表可解析（包内单一注册表）', async () => {
    expect(Object.keys(iconRegistry).length).toBeGreaterThan(50)
    expect(resolveIcon('MagicStick')).toBeTruthy()
    // v0.14 起库内新增的 AI 图标（应用本地副本曾没有）
    expect(resolveIcon('Ai')).toBeTruthy()
    expect(resolveIcon('ArrowUp')).toBeTruthy()
    expect(resolveIcon('ArrowDown')).toBeTruthy()
    // v1.48.0 起 EP 标准名的字形改为内联 lucide 数据（24 网格描边），
    // 不再走 v1.47.0 的动态 import + defineAsyncComponent，首帧即出字形。
    const icon = mount(MyIcon, {
      props: { name: 'Setting' },
      global: { plugins: [ElementPlus] },
    })
    expect(icon.find('svg').exists()).toBe(true)
    expect(icon.find('svg').attributes('viewBox')).toBe('0 0 24 24')
    // 自绘名同样同步渲染
    const drawn = mount(MyIcon, { props: { name: 'ArrowUpLeft' }, global: { plugins: [ElementPlus] } })
    expect(drawn.find('svg').exists()).toBe(true)
  })
})
