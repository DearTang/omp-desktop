import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import { MyDialog } from '@/components/MyUI'

setupMyUII18n(i18n)

/**
 * myui v1.9.7 的 MyDialog size 档位契约（docs/04「弹窗与表单排版」）。
 *
 * 规范要求表单弹窗宽度走档位、不再手写中间值（`width="440px"` 这类正是历史弹窗
 * 宽度漂移的来源）。档位数值钉在这里：库改档位距时本仓库的 sm/md/lg 选择要重新过目。
 * 窄屏降级（≤768px → min(320px, 100vw-32px)）是库内行为，页面不处理。
 */
describe('MyDialog 宽度档位', () => {
  const cases: Array<[string, string]> = [
    ['sm', '420px'],
    ['md', '520px'],
    ['lg', '720px'],
    ['xl', '960px'],
  ]

  for (const [size, expected] of cases) {
    it(`size=${size} 映射到 ${expected}`, async () => {
      setActivePinia(createPinia())
      const wrapper = mount(MyDialog, {
        props: { modelValue: true, title: 't', size: size as 'sm', appendToBody: false },
        global: { plugins: [i18n, ElementPlus] },
      })
      // EP dialog 经 nextTick 才挂载 .el-dialog，同步断言会拿到空 wrapper
      await wrapper.vm.$nextTick()
      // 宽度经 --el-dialog-width 变量落到 EP 的 .el-dialog 上（不是 width 属性）
      expect(wrapper.find('.el-dialog').attributes('style')).toContain(`--el-dialog-width: ${expected}`)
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
    expect(wrapper.find('.el-dialog').attributes('style')).toContain('--el-dialog-width: 640px')
    wrapper.unmount()
  })
})
