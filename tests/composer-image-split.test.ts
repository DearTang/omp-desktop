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

/** 剪贴板文件的桩：真实实现读 Windows CF_HDROP，见 src-tauri/src/clipboard_files.rs */
const clipboardFilePaths = vi.fn(async (): Promise<string[]> => [])

vi.mock('@/api/omp/commands', () => ({
  pickFiles: vi.fn(async () => []),
  readImageFile: (path: string) => readImageFile(path),
  clipboardFilePaths: () => clipboardFilePaths(),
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

/**
 * 粘贴分流：WebView2 的 paste 事件里 `File.path` 恒为 null，文件真路径只能从
 * 系统剪贴板（Rust 的 CF_HDROP）取。取到就走拖入那套分流；取不到（截图、
 * 浏览器里的图、剪贴板被占）退回 HTML5 图片，带文本的粘贴一律放行给输入框。
 */
function pasteEvent(options: { text?: string; files?: Array<{ type: string; name?: string }> } = {}): {
  event: ClipboardEvent
  prevented: () => boolean
} {
  let prevented = false
  const files = (options.files ?? []).map(
    (spec) => new File(['x'], spec.name ?? 'shot.png', { type: spec.type }),
  )
  const clipboardData = {
    items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
    getData: (type: string) => (type === 'text/plain' ? (options.text ?? '') : ''),
  }
  const event = {
    clipboardData,
    preventDefault: () => {
      prevented = true
    },
  } as unknown as ClipboardEvent
  return { event, prevented: () => prevented }
}

describe('粘贴文件与图片', () => {
  beforeEach(() => {
    readImageFile.mockClear()
    clipboardFilePaths.mockReset()
    clipboardFilePaths.mockResolvedValue([])
  })

  it('图片走 HTML5 File，非图片走剪贴板路径，并吞掉粘贴', async () => {
    clipboardFilePaths.mockResolvedValue(['C:/pics/shot.png', 'C:/docs/readme.md'])
    const extras = mountExtras()
    const { event, prevented } = pasteEvent({ files: [{ type: 'image/png', name: 'shot.png' }] })

    expect(await extras.handlePaste(event)).toBe(true)
    expect(prevented()).toBe(true)
    // 剪贴板里的图片路径被过滤掉：那批字节已经以 File 形式进来了，不再按路径读原图
    expect(extras.attachmentPaths()).toEqual(['C:/docs/readme.md'])
    expect(extras.images.value).toHaveLength(1)
    expect(readImageFile).not.toHaveBeenCalled()
  })

  it('带文本的粘贴不接管（在输入框里正常插入文本）', async () => {
    clipboardFilePaths.mockResolvedValue(['C:/docs/readme.md'])
    const extras = mountExtras()
    const { event, prevented } = pasteEvent({ text: '一段文本', files: [{ type: 'image/png' }] })

    expect(await extras.handlePaste(event)).toBe(false)
    expect(prevented()).toBe(false)
    expect(clipboardFilePaths).not.toHaveBeenCalled()
    expect(extras.attachmentPaths()).toEqual([])
  })

  it('拿不到路径时退回 HTML5 图片粘贴', async () => {
    const extras = mountExtras()
    const { event, prevented } = pasteEvent({ files: [{ type: 'image/png', name: 'shot.png' }] })

    expect(await extras.handlePaste(event)).toBe(true)
    expect(prevented()).toBe(true)
    expect(extras.images.value).toHaveLength(1)
  })

  it('剪贴板没有路径的非图片文件：吞掉粘贴但不产生附件', async () => {
    const extras = mountExtras()
    const { event, prevented } = pasteEvent({ files: [{ type: 'text/plain', name: 'notes.txt' }] })

    // 有 file item 就必须同步吞掉（否则默认行为会往输入框里插文件名文本）；
    // 但拿不到路径时无从挂附件，只能什么都不做
    expect(await extras.handlePaste(event)).toBe(false)
    expect(prevented()).toBe(true)
    expect(extras.attachmentPaths()).toEqual([])
  })
})