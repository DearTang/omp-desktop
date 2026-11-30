/**
 * AppImageViewer：输入栏 / 消息流共用的应用内图片查看器。
 *
 * 覆盖回归点：打开按「适应窗口」缩放（含小图放大到窗口）、放大 / 缩小步进与
 * 1:1 / 适应窗口互切、Esc 关闭、点空白处关闭、多图左右切换。
 * happy-dom 不做布局：naturalWidth 用 defineProperty 桩，期望缩放按
 * window.innerWidth/Height 现场推算（别拿本机视口当常量，会随环境漂）。
 */
import { describe, expect, it } from 'vitest'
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

function mountViewer(urls: string[] = ['data:image/png;base64,a', 'data:image/png;base64,b']) {
  const wrapper = mount(AppImageViewer, {
    props: { urls },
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

async function openWithImage(width: number, height: number): Promise<ReturnType<typeof mountViewer>> {
  const wrapper = mountViewer()
  await nextTick()
  setImageNaturalSize(width, height)
  await nextTick()
  return wrapper
}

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
