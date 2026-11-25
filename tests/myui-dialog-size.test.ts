import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import { MyDialog } from '@/components/MyUI'

setupMyUII18n(i18n)

/**
 * myui 的 MyDialog size 档位契约（docs/04「弹窗与表单排版」）。
 *
 * 规范要求表单弹窗宽度走档位、不再手写中间值（`width="440px"` 这类正是历史弹窗
 * 宽度漂移的来源）。档位数值钉在这里：库改档位距时本仓库的 sm/md/lg 选择要重新过目。
 * 窄屏降级（≤768px → min(320px, 100vw-32px)）是库内行为，页面不处理。
 *
 * v1.14.0 起 MyDialog 自绘（Reka Dialog），档位宽度不再经 `--el-dialog-width` 内联变量，
 * 而是落成 `my-dialog--<size>` 类、数值写在库 CSS 里。所以断言分两层：
 * 组件把 size 译成正确的类 + 库 CSS 里该类的 width 是约定值。
 */
const LIB_CSS = readFileSync(resolve(process.cwd(), 'node_modules/myui/dist/myui-lib.css'), 'utf8')

describe('MyDialog 宽度档位', () => {
  const cases: Array<[string, string]> = [
    ['sm', '420px'],
    ['md', '520px'],
    ['lg', '720px'],
    ['xl', '960px'],
  ]

  for (const [size, expected] of cases) {
    it(`size=${size} 映射到 my-dialog--${size}，库 CSS 给 ${expected}`, async () => {
      setActivePinia(createPinia())
      const wrapper = mount(MyDialog, {
        props: { modelValue: true, title: 't', size: size as 'sm', appendToBody: false },
        global: { plugins: [i18n, ElementPlus] },
      })
      await wrapper.vm.$nextTick()
      const panel = wrapper.find('.my-dialog')
      expect(panel.exists()).toBe(true)
      expect(panel.classes()).toContain(`my-dialog--${size}`)
      expect(panel.attributes('style') ?? '').not.toContain('width')

      // 档位数值是跨页面的排版约定，钉在库 CSS 上（库改档位距时这里先红）
      expect(LIB_CSS).toMatch(new RegExp(`\\.my-dialog--${size}\\{width:${expected}\\}`))
      wrapper.unmount()
    })
  }

  it('显式 width 优先于 size（固定宽度需求走内联，规范允许）', async () => {
    setActivePinia(createPinia())
    const wrapper = mount(MyDialog, {
      props: { modelValue: true, title: 't', size: 'sm', width: '640px', appendToBody: false },
      global: { plugins: [i18n, ElementPlus] },
    })
    await wrapper.vm.$nextTick()
    const panel = wrapper.find('.my-dialog')
    // 内联 width 的特异性高于档位类的 width，故无需去掉档位类
    expect(panel.classes()).toContain('my-dialog--sm')
    expect(panel.attributes('style')).toContain('width: 640px')
    wrapper.unmount()
  })
})
