/**
 * ask 表单插图（omp 18.18.3 / 18.21）的解析与渲染契约。
 *
 * - `<img src>` 与内联 `<svg>` 收进 OmpFormSection.media；
 * - 只有插图、没有控件的分区不能被 filter 丢掉；
 * - http/data 直接渲染，本地路径经 read_image_file 读成 data URL；
 * - SVG 必须过 DOMPurify（脚本不能留下来）。
 */
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import UiRequestDialog from '@/views/workbench/components/UiRequestDialog.vue'
import { applyFrame, createTranscriptState, parseFormHtml } from '@/services/omp/transcript'
import type { TranscriptState } from '@/services/omp/transcript'
import type { RawFrame } from '@/api/omp/types'
import { i18n } from '@/languages'

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

const mocks = vi.hoisted(() => ({
  readImageFile: vi.fn(async () => ({ data: 'QUJD', mimeType: 'image/png' })),
}))

vi.mock('@/api/omp/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/bridge')>()
  // 远程端 / 浏览器运行环境：本地图片读取不能再被运行时判断拦住，绝对路径要经
  // 命令代理（read_image_file 在远程策略里是 read）读出来。相对路径只依赖 cwd。
  return { ...actual, isTauriRuntime: () => false }
})

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, readImageFile: mocks.readImageFile }
})

function sessionWithForm(html: string): { respondUi: Mock; state: TranscriptState; cwd: string } {
  const state = createTranscriptState()
  applyFrame(state, { type: 'extension_ui_request', id: 'ui-media', method: 'form', html } as never as RawFrame)
  return { respondUi: vi.fn().mockResolvedValue(undefined), state, cwd: 'F:/proj' }
}

function mountDialog(session: unknown) {
  // MyDialog 走 teleport 到 body，wrapper.find 看不到弹层内容——从 document 取
  return mount(UiRequestDialog, {
    props: { session: session as never },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

describe('parseFormHtml：插图收集', () => {
  it('收集 img 与 svg，保留 alt 与所在分区', () => {
    const sections = parseFormHtml(`
      <form>
        <fieldset>
          <legend>预览</legend>
          <img src="https://example.com/a.png" alt="架构图">
          <label><input type="text" name="note" placeholder="说明"></label>
          <svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"></circle></svg>
        </fieldset>
      </form>`)
    expect(sections).toHaveLength(1)
    expect(sections[0].title).toBe('预览')
    expect(sections[0].fields.map((field) => field.name)).toEqual(['note'])
    expect(sections[0].media[0]).toEqual({ kind: 'img', src: 'https://example.com/a.png', alt: '架构图' })
    expect(sections[0].media[1]).toMatchObject({ kind: 'svg' })
  })

  it('只有插图没有控件的分区也保留', () => {
    const sections = parseFormHtml('<form><img src="https://example.com/only.png"></form>')
    expect(sections).toHaveLength(1)
    expect(sections[0].fields).toHaveLength(0)
    expect(sections[0].media).toHaveLength(1)
  })

  it('空 src 与超长 src 不收集', () => {
    const sections = parseFormHtml(`<form>
      <img>
      <img src="${'x'.repeat(5000)}">
      <input type="text" name="note">
    </form>`)
    expect(sections[0].media).toHaveLength(0)
  })

  it('超长 SVG 不收集', () => {
    const sections = parseFormHtml(`<form><svg>${'x'.repeat(70000)}</svg><input type="text" name="note"></form>`)
    expect(sections[0].media).toHaveLength(0)
  })
})

describe('UiRequestDialog form 插图渲染', () => {
  beforeEach(() => {
    mocks.readImageFile.mockClear()
  })

  it('https 图片直接渲染为缩略图', async () => {
    const wrapper = mountDialog(
      sessionWithForm('<form><img src="https://example.com/a.png" alt="架构图"><input type="text" name="note"></form>'),
    )
    await flushPromises()
    const img = document.querySelector<HTMLImageElement>('.form-media-thumb img')
    expect(img?.src).toBe('https://example.com/a.png')
    expect(img?.alt).toBe('架构图')
    wrapper.unmount()
  })

  it('本地相对路径按会话 cwd 读取，渲染为 data URL', async () => {
    const wrapper = mountDialog(
      sessionWithForm('<form><img src="pic.png" alt="本地图"><input type="text" name="note"></form>'),
    )
    await vi.waitFor(
      () => {
        expect(mocks.readImageFile).toHaveBeenCalledWith('F:/proj/pic.png')
        expect(document.querySelector<HTMLImageElement>('.form-media-thumb img')?.src).toBe(
          'data:image/png;base64,QUJD',
        )
      },
      { timeout: 5000 },
    )
    wrapper.unmount()
  })

  it('内联 SVG 转成图片文档：脚本被移除，src 以 data:image/svg+xml 开头', async () => {
    const wrapper = mountDialog(
      sessionWithForm(
        '<form><svg viewBox="0 0 10 10"><script>alert(1)</script><circle cx="5" cy="5" r="4"></circle></svg><input type="text" name="note"></form>',
      ),
    )
    await vi.waitFor(
      () => {
        expect(document.querySelector('.form-media-thumb img')).not.toBeNull()
      },
      { timeout: 5000 },
    )
    const src = document.querySelector<HTMLImageElement>('.form-media-thumb img')!.src
    expect(src).toContain('data:image/svg+xml')
    expect(decodeURIComponent(src)).not.toContain('<script')
    wrapper.unmount()
  })

  it('读取失败时显示占位而不是静默丢图', async () => {
    mocks.readImageFile.mockRejectedValueOnce(new Error('not found'))
    const wrapper = mountDialog(
      sessionWithForm('<form><img src="missing.png" alt="缺失图"><input type="text" name="note"></form>'),
    )
    await vi.waitFor(
      () => {
        expect(document.body.textContent).toContain('图片未加载：缺失图')
      },
      { timeout: 5000 },
    )
    wrapper.unmount()
  })
})
