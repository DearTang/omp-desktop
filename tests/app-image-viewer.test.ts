/**
 * AppImageViewer：输入栏 / 消息流共用的应用内图片查看器。
 *
 * 覆盖回归点：打开按「适应窗口」缩放（含小图放大到窗口）、放大 / 缩小步进与
 * 1:1 / 适应窗口互切、Esc 关闭、点空白处关闭、多图左右切换。
 * happy-dom 不做布局：naturalWidth 用 defineProperty 桩，期望缩放按
 * window.innerWidth/Height 现场推算（别拿本机视口当常量，会随环境漂）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import AppImageViewer from '@/components/AppImageViewer.vue'

setupMyUII18n(i18n)

const ROOT = resolve(__dirname, '..')

/** src 下所有 .vue/.ts 源码文本 */
function readSource(relativePath: string): string {
  return readFileSync(resolve(ROOT, relativePath), 'utf8')
}

const VIEWER_PADDING = 48

function mountViewer(urls: string[] = ['data:image/png;base64,a', 'data:image/png;base64,b'], opener: HTMLElement | null = null) {
  const wrapper = mount(AppImageViewer, {
    props: { urls, opener },
    global: { plugins: [i18n] },
    attachTo: document.body,
  })
  return wrapper
}

/** 查看器经 Teleport 挂在 body 上，查询 / 事件都走原生 DOM */
function viewerEl(): HTMLElement {
  const el = document.body.querySelector<HTMLElement>('.app-image-viewer')
  if (!el) throw new Error('viewer 未挂载到 body')
  return el
}

function setImageNaturalSize(width: number, height: number): void {
  const img = viewerEl().querySelector<HTMLImageElement>('.viewer-image')
  if (!img) throw new Error('viewer 图片未渲染')
  Object.defineProperty(img, 'naturalWidth', { value: width, configurable: true })
  Object.defineProperty(img, 'naturalHeight', { value: height, configurable: true })
  img.dispatchEvent(new Event('load'))
}

async function openWithImage(width: number, height: number, opener: HTMLElement | null = null) {
  const wrapper = mountViewer(undefined, opener)
  await nextTick()
  setImageNaturalSize(width, height)
  await nextTick()
  return wrapper
}

/** happy-dom 无真实 PointerEvent 布局，固定视口和事件坐标做确定性几何验证 */
function pointer(type: string, pointerId: number, clientX: number, clientY: number): Event {
  const event = new MouseEvent(type, { bubbles: true, clientX, clientY })
  Object.defineProperties(event, { pointerId: { value: pointerId }, pointerType: { value: 'touch' } })
  return event
}

function transformOf(image: HTMLImageElement): { scale: number; x: number; y: number } {
  const match = /translate\(-50%, -50%\) translate\(([-\d.]+)px, ([-\d.]+)px\) scale\(([-\d.]+)\)/.exec(image.style.transform)
  if (!match) throw new Error(`无法解析 transform: ${image.style.transform}`)
  return { x: Number(match[1]), y: Number(match[2]), scale: Number(match[3]) }
}

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

function scaleText(): string {
  return viewerEl().querySelector<HTMLElement>('.viewer-scale')?.textContent?.trim() ?? ''
}

function clickViewerButton(ariaLabel: string): void {
  // 文本按钮（适应窗口 / 1:1）的可访问名是文本本身，只有 title，没有 aria-label
  const button =
    viewerEl().querySelector<HTMLButtonElement>(`button[aria-label="${ariaLabel}"]`) ??
    viewerEl().querySelector<HTMLButtonElement>(`button[title="${ariaLabel}"]`)
  if (!button) throw new Error(`找不到按钮：${ariaLabel}`)
  button.click()
}

describe('AppImageViewer 图片查看器', () => {
  it('打开即按应用窗口适应缩放（2000×1000 收进窗口，小图也放大）', async () => {
    // 大图收进窗口：期望值按当前视口现场推算
    const wide = await openWithImage(2000, 1000)
    const fitBig = Math.round(Math.min((window.innerWidth - VIEWER_PADDING * 2) / 2000, (window.innerHeight - VIEWER_PADDING * 2) / 1000) * 100)
    expect(scaleText()).toBe(`${fitBig}%`)
    wide.unmount()
    document.body.innerHTML = ''

    // 小图（200×100）放大到窗口大小，而不是原尺寸搁在中间
    const small = await openWithImage(200, 100)
    const fitSmall = Math.round(Math.min((window.innerWidth - VIEWER_PADDING * 2) / 200, (window.innerHeight - VIEWER_PADDING * 2) / 100) * 100)
    expect(fitSmall).toBeGreaterThan(100)
    expect(scaleText()).toBe(`${fitSmall}%`)
    small.unmount()
  })

  it('放大 / 缩小按 1.25 步进，1:1 与适应窗口可互切', async () => {
    const wrapper = await openWithImage(2000, 1000)
    const fitPercent = scaleText()

    clickViewerButton('放大')
    await nextTick()
    expect(scaleText()).toBe(`${Math.round((Number.parseInt(fitPercent) / 100) * 1.25 * 100)}%`)

    clickViewerButton('缩小')
    await nextTick()
    expect(scaleText()).toBe(fitPercent)

    clickViewerButton('实际大小')
    await nextTick()
    expect(scaleText()).toBe('100%')

    clickViewerButton('适应窗口')
    await nextTick()
    expect(scaleText()).toBe(fitPercent)
    wrapper.unmount()
  })

  it('Esc 与点空白处都发 close；工具条上的点击不触发关闭', async () => {
    const wrapper = await openWithImage(2000, 1000)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await nextTick()
    expect(wrapper.emitted('close')).toHaveLength(1)
    wrapper.unmount()
    document.body.innerHTML = ''

    const second = await openWithImage(2000, 1000)
    const stage = viewerEl()
    // PointerEvent 在 happy-dom 可能缺位：MouseEvent 的 pointerId 为 undefined，
    // 组件侧用同一 undefined 比对 activePointer，正好覆盖「按下即抬起 = 点击」路径
    stage.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true }))
    stage.dispatchEvent(new MouseEvent('pointerup', { button: 0, bubbles: true }))
    await nextTick()
    expect(second.emitted('close')).toHaveLength(1)
    second.unmount()
    document.body.innerHTML = ''

    const third = await openWithImage(2000, 1000)
    clickViewerButton('放大')
    await nextTick()
    expect(third.emitted('close')).toBeUndefined()
    third.unmount()
  })

  it('双指距离按比例缩放，两指中点保持不动；抬手不误关闭或遗留 dragging', async () => {
    const width = 1200
    const height = 1200
    const wrapper = mountViewer(['data:image/png;base64,a'])
    await nextTick()
    setImageNaturalSize(400, 200)
    await nextTick()
    const stage = viewerEl()
    const image = stage.querySelector<HTMLImageElement>('.viewer-image')!
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width, height } as DOMRect)

    const before = transformOf(image)
    const initialScale = Math.min(
      Math.max(120, window.innerWidth - VIEWER_PADDING * 2) / 400,
      Math.max(120, window.innerHeight - VIEWER_PADDING * 2) / 200,
    )
    expect(before.scale).toBeCloseTo(initialScale)
    const a = { x: width / 2 - 50, y: height / 2 }
    const b = { x: width / 2 + 50, y: height / 2 }
    stage.dispatchEvent(pointer('pointerdown', 1, a.x, a.y))
    stage.dispatchEvent(pointer('pointerdown', 2, b.x, b.y))
    // 中点移到 (500, 240)，距离从 100 变为 sqrt(200² + 80²)
    stage.dispatchEvent(pointer('pointermove', 1, 400, 200))
    stage.dispatchEvent(pointer('pointermove', 2, 600, 280))
    await nextTick()

    const after = transformOf(image)
    const distanceRatio = Math.hypot(200, 80) / 100
    expect(after.scale).toBeCloseTo(before.scale * distanceRatio)
    // 初始中点在画布中心；缩放后图片中心 Offset 应等于新中点相对画布中心的位移
    expect(after.x).toBeCloseTo(-100)
    expect(after.y).toBeCloseTo(-360)
    expect(stage.classList.contains('is-dragging')).toBe(false)

    stage.dispatchEvent(pointer('pointerup', 1, 400, 200))
    await nextTick()
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(stage.classList.contains('is-dragging')).toBe(true)

    // 剩下的单指仍能继续拖
    stage.dispatchEvent(pointer('pointermove', 2, 620, 290))
    await nextTick()
    expect(stage.classList.contains('is-dragging')).toBe(true)
    stage.dispatchEvent(pointer('pointercancel', 2, 620, 290))
    await nextTick()
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(stage.classList.contains('is-dragging')).toBe(false)
    wrapper.unmount()
  })

  it('卸载后恢复传入 opener 的焦点；opener 已断开时安全跳过', async () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    expect(document.activeElement).toBe(opener)

    const wrapper = await openWithImage(400, 200, opener)
    expect(document.activeElement).toBe(viewerEl())
    wrapper.unmount()
    expect(document.activeElement).toBe(opener)

    opener.remove()
    const detached = await openWithImage(400, 200, opener)
    expect(() => detached.unmount()).not.toThrow()
    expect(document.activeElement).not.toBe(opener)
  })

  it('触屏命中区至少 44px，工具条避让底部安全区，画布禁用原生触控手势', () => {
    const source = readSource('src/components/AppImageViewer.vue')
    const root = /\.app-image-viewer\s*\{[^}]*\}/.exec(source)?.[0] ?? ''
    const toolbar = /\.viewer-toolbar\s*\{[^]*?\n\}/.exec(source)?.[0] ?? ''
    const mobile = /@media \(max-width: 820px\), \(pointer: coarse\)\s*\{([\s\S]*)\}\s*<\/style>/.exec(source)?.[1] ?? ''

    expect(root).toContain('touch-action: none')
    expect(toolbar).toMatch(/bottom: calc\([^;]*env\(safe-area-inset-bottom(?:, 0px)?\)/)
    expect(mobile).toMatch(/\.viewer-close,\s*\.viewer-nav\s*\{[^}]*width: 44px;[^}]*height: 44px;/)
    expect(mobile).toMatch(/\.viewer-tool\s*\{[^}]*min-width: 44px;[^}]*height: 44px;/)
  })

  it('五个调用方都把缩略图 currentTarget 存下并通过 opener 传入', () => {
    const callers = [
      ['src/views/workbench/index.vue', 'openWelcomeImagePreview(index, $event.currentTarget)', 'welcomePreviewTrigger'],
      ['src/views/workbench/components/ComposerBar.vue', 'openImagePreview(index, $event.currentTarget)', 'previewTrigger'],
      ['src/views/workbench/components/MessageRow.vue', 'openImagePreview(index, $event.currentTarget)', 'previewTrigger'],
      ['src/views/workbench/components/ToolCard.vue', 'openImagePreview(index, $event.currentTarget)', 'previewTrigger'],
      ['src/views/workbench/components/UiRequestDialog.vue', 'openMediaPreview(sectionIndex, mediaIndex, $event.currentTarget)', 'mediaPreviewTrigger'],
    ] as const
    for (const [file, click, trigger] of callers) {
      const source = readSource(file)
      expect(source, file).toContain(`@click="${click}"`)
      expect(source, file).toContain(`:opener="${trigger}"`)
    }
    for (const file of ['src/views/workbench/index.vue', 'src/views/workbench/components/ComposerBar.vue', 'src/views/workbench/components/MessageRow.vue', 'src/views/workbench/components/ToolCard.vue', 'src/views/workbench/components/UiRequestDialog.vue']) {
      expect(readSource(file), file).not.toContain('document.activeElement')
    }
  })

  it('多图时左右按钮与方向键切换，计数随之更新', async () => {
    const wrapper = await openWithImage(2000, 1000)
    const count = () => viewerEl().querySelector<HTMLElement>('.viewer-caption-count')?.textContent?.trim()

    expect(count()).toBe('1 / 2')
    clickViewerButton('下一张')
    await nextTick()
    expect(count()).toBe('2 / 2')

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    await nextTick()
    expect(count()).toBe('1 / 2')

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))
    await nextTick()
    expect(count()).toBe('2 / 2')
    wrapper.unmount()
  })

  it('根节点显式恢复指针事件：ask 弹窗锁 body 时不继承 none', () => {
    // reka 的 DialogContent 会把 body 设成 pointer-events:none，Teleport 到 body 的
    // 查看器整层失效（按钮 / 空白关闭 / 拖拽 / 滚轮），只有 Esc 还能用。
    // happy-dom 不做样式继承，这条只能在源码层面兜住（2026-11-30 用户报）。
    const source = readSource('src/components/AppImageViewer.vue')
    const root = /\.app-image-viewer\s*\{[^}]*\}/.exec(source)?.[0] ?? ''
    expect(root).toContain('pointer-events: auto')
  })

  // 欢迎页输入栏（workbench/index.vue）是会话输入栏（ComposerBar.vue）的复刻件，
  // 两处图片缩略图必须走同一只查看器。旧版各自带 320px 悬停弹层「看不清」，
  // 改版时只改了会话态、欢迎页漏网——这里按全仓扫描兜住，再复制一份也会红。
  it('两处输入栏（会话态 + 欢迎态）都挂 AppImageViewer，旧悬停弹层全仓绝迹', () => {
    for (const file of ['src/views/workbench/components/ComposerBar.vue', 'src/views/workbench/index.vue']) {
      const source = readSource(file)
      expect(source, `${file} 应挂载 AppImageViewer`).toContain('<AppImageViewer')
      expect(source, `${file} 不应再保留悬停小弹层`).not.toContain('image-hover')
    }

    // 全仓扫：旧的悬停大图弹层类名不允许在任何源码里复活
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (/\.(vue|ts)$/.test(entry.name) && readFileSync(full, 'utf8').includes('image-hover')) {
          offenders.push(full)
        }
      }
    }
    walk(resolve(ROOT, 'src'))
    expect(offenders, `旧悬停弹层残留：${offenders.join(', ')}`).toEqual([])
  })
})
