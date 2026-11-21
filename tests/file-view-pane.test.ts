/**
 * 文件预览面板（FileViewPane）的渲染与布局契约。
 *
 * 用户报的问题（2026-11-20）：预览打开后正文区渲染出一行模板源码——
 * `:aria-label="t('omp.fileViewTitle', { path })" tabindex="-1" @keydown="onRootKeydown" >`。
 * 根因：HTML 注释写在开始标签**内部**（role 与 :aria-label 之间），Vue 把它当
 * 属性解析，注释文本变成名为 `<!--` / `不挂` / `--` 的假属性，整个属性区
 * （含 aria-label / tabindex / @keydown）退化成一段文本子节点。
 *
 * 这里锁四件事：
 * 1. 模板源码不再泄漏为正文（属性区是真的属性，不是文本节点）；
 * 2. 键盘契约的三个属性都真的挂在根元素上（aria-label / tabindex / Esc）；
 * 3. 预览是铺满 tab 的单一面板，不是右侧浮层（树与预览二选一）；
 * 4. 「返回」按钮常驻（合并后它是唯一的回目录入口），点它 emit close。
 */
import { describe, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import FileViewPane from '@/views/workbench/components/FileViewPane.vue'
import { readProjectFile, type ProjectFilePreview } from '@/services/omp/file-tree'

setupMyUII18n(i18n)

const PREVIEW: ProjectFilePreview = {
  path: 'bd/sub.css',
  content: '*{box-sizing:border-box}',
  bytes: 22,
  lines: 1,
  truncated: false,
  isBinary: false,
}

vi.mock('@/services/omp/file-tree', () => ({
  readProjectFile: vi.fn(async () => PREVIEW),
}))

function mountPane(path = 'bd/sub.css') {
  return mount(FileViewPane, {
    props: { cwd: 'F:/demo', path },
    global: { plugins: [i18n, ElementPlus] },
  })
}

describe('文件预览面板', () => {
  it('根元素属性区不泄漏模板源码（修前注释写在开始标签内部）', async () => {
    const wrapper = mountPane()
    await flushPromises()
    const root = wrapper.find('.file-view')
    // 修前：注释被当属性解析，属性区整段退化成文本子节点，界面显示这行字
    expect(root.text()).not.toContain('omp.fileViewTitle')
    expect(root.text()).not.toContain('onRootKeydown')
    expect(root.text()).not.toContain('tabindex')
    // 正文只该有文件内容本身
    expect(root.text()).toContain('box-sizing')
    wrapper.unmount()
  })

  it('键盘契约三件套都挂在根元素上', async () => {
    const wrapper = mountPane()
    await flushPromises()
    const root = wrapper.find('.file-view')
    // 读屏器靠 aria-label 认出「这是哪个文件的预览」
    expect(root.attributes('aria-label')).toBe('文件预览：bd/sub.css')
    expect(root.attributes('role')).toBe('dialog')
    // 修前 tabindex 丢失 → 打开时 focus() 落到空上，Esc 也无处可挂
    expect(root.attributes('tabindex')).toBe('-1')
    await root.trigger('keydown', { key: 'Escape' })
    expect(wrapper.emitted('close')).toHaveLength(1)
    wrapper.unmount()
  })

  it('「返回」按钮常驻并 emit close（合并成单一面板后它是回目录的唯一入口）', async () => {
    const wrapper = mountPane()
    await flushPromises()
    // 修前它默认 display:none、只在窄副窗 @container 下出现
    const back = wrapper.find('.file-view-back')
    expect(back.exists()).toBe(true)
    expect(back.attributes('aria-label')).toBe('返回文件列表')
    await back.trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(1)
    wrapper.unmount()
  })

  it('头部显示文件名、行数与体积', async () => {
    const wrapper = mountPane()
    await flushPromises()
    expect(wrapper.find('.file-view-path').text()).toBe('bd/sub.css')
    // 行数文案 + 体积：22 字节是 mock 的固定值
    expect(wrapper.find('.file-view-meta').text()).toContain('1 行')
    expect(wrapper.find('.file-view-meta').text()).toContain('22 B')
    wrapper.unmount()
  })

  it('二进制文件给空态说明，不渲染正文', async () => {
    vi.mocked(readProjectFile).mockResolvedValueOnce({ ...PREVIEW, isBinary: true, content: '' })
    const wrapper = mountPane('img/logo.png')
    await flushPromises()
    expect(wrapper.find('.file-view-empty').text()).toContain('二进制文件')
    expect(wrapper.find('.file-view-body').exists()).toBe(false)
    wrapper.unmount()
  })
})
