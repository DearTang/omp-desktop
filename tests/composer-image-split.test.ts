/**
 * 拖入文件的「图片 / 附件」分流。
 *
 * 背景：Tauri 运行时下文件拖入被 `webview.onDragDropEvent` 接管，前端拿不到 `File`，
 * 只有路径。此前拖进来的图片一律进附件通道（模型收到一行路径文本，得自己再去读文件），
 * 于是「模型配了图像识别」却始终没有图像真正进对话 —— 本组用例守住这条分流。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { defineComponent, h } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { isImagePath, useComposerExtras } from '@/views/workbench/components/composer-extras'

/** 读图命令的桩：真实实现见 src-tauri/src/image_files.rs */
const readImageFile = vi.fn(async (path: string) => ({
  data: `base64-of-${path}`,
  mimeType: 'image/png',
}))

vi.mock('@/api/omp/commands', () => ({
  pickFiles: vi.fn(async () => []),
  readImageFile: (path: string) => readImageFile(path),
}))

setupMyUII18n(i18n)

/** composable 需要组件 setup 上下文（i18n + pinia），挂一个替身组件拿到它 */
const Harness = defineComponent({
  setup(_, { expose }) {
    expose({ extras: useComposerExtras() })
    return () => h('div')
  },
})

function mountExtras(): ReturnType<typeof useComposerExtras> {
  const wrapper = mount(Harness, { global: { plugins: [i18n, ElementPlus, createPinia()] } })
  return (wrapper.vm as unknown as { extras: ReturnType<typeof useComposerExtras> }).extras
}

describe('拖入文件按类型分流', () => {
  beforeEach(() => {
    readImageFile.mockClear()
  })

  it('按扩展名判定图片，大小写不敏感', () => {
    expect(isImagePath('C:/a/b/shot.png')).toBe(true)
    expect(isImagePath('C:/a/b/shot.PNG')).toBe(true)
    expect(isImagePath('C:/a/b/shot.jpeg')).toBe(true)
    expect(isImagePath('C:/a/b/shot.JPG')).toBe(true)
    expect(isImagePath('C:/a/b/anim.gif')).toBe(true)
    expect(isImagePath('C:/a/b/pic.webp')).toBe(true)
  })

  it('非图片扩展名不进图片通道', () => {
    // svg 是矢量文本，与 Rust 的 mime_of 白名单保持一致
    expect(isImagePath('C:/a/b/icon.svg')).toBe(false)
    expect(isImagePath('C:/a/b/spec.pdf')).toBe(false)
    expect(isImagePath('C:/a/b/notes.txt')).toBe(false)
    expect(isImagePath('C:/a/b/Makefile')).toBe(false)
    // 目录名里的点不能被误判成扩展名
    expect(isImagePath('C:/work.dir/notes')).toBe(false)
  })

  it('图片进图片通道、非图片进附件通道，并分别计数', async () => {
    const extras = mountExtras()
    const added = await extras.addDroppedPathsSplit([
      'C:/pics/one.png',
      'C:/docs/readme.md',
      'C:/pics/two.jpg',
      'C:/docs/main.rs',
    ])

    expect(added).toEqual({ images: 2, files: 2 })
    // 图片走 read_image_file 命令读成 base64；附件不走
    expect(readImageFile).toHaveBeenCalledTimes(2)
    expect(readImageFile).toHaveBeenCalledWith('C:/pics/one.png')
    expect(readImageFile).toHaveBeenCalledWith('C:/pics/two.jpg')

    // 下发载荷里图片是 base64 正文，不是文件路径
    expect(extras.buildImages()).toEqual([
      { type: 'image', data: 'base64-of-C:/pics/one.png', mimeType: 'image/png' },
      { type: 'image', data: 'base64-of-C:/pics/two.jpg', mimeType: 'image/png' },
    ])
    // 附件仍然只带路径
    expect(extras.attachmentPaths()).toEqual(['C:/docs/readme.md', 'C:/docs/main.rs'])
  })

  it('同一张图拖两次只进一次', async () => {
    const extras = mountExtras()
    const added = await extras.addDroppedPathsSplit(['C:/pics/one.png', 'C:/pics/one.png'])
    expect(added.images).toBe(1)
    expect(extras.images.value).toHaveLength(1)
  })

  it('纯附件拖入时图片计数为 0，不误报', async () => {
    const extras = mountExtras()
    const added = await extras.addDroppedPathsSplit(['C:/docs/a.md'])
    expect(added).toEqual({ images: 0, files: 1 })
    expect(readImageFile).not.toHaveBeenCalled()
    expect(extras.buildImages()).toEqual([])
  })

  it('空白路径被忽略', async () => {
    const extras = mountExtras()
    const added = await extras.addDroppedPathsSplit(['   ', 'C:/pics/one.png', ''])
    expect(added).toEqual({ images: 1, files: 0 })
  })
})