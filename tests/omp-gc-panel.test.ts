/**
 * `omp gc` 面板的行为契约。
 *
 * 值得测的不是渲染，而是**不可逆动作的边界**：
 * 1. 预览绝不能带上 apply（omp 的 gc 默认 dry-run，多带一个 flag 就是真删数据）；
 * 2. 执行前必须有对话框确认，且用户取消时不发任何请求；
 * 3. 勾选清理项要真的传到 IPC（否则面板是个摆设按钮）；
 * 4. 面板挂在「基础」分区（存储清理类设置），不再挂在「关于」分区。
 *
 * 白名单本身在 Rust 侧有单测（src-tauri/src/omp_env.rs 的 gc_* 用例），
 * 这里只覆盖前端这半程。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import OmpGcPanel from '@/views/settings/components/OmpGcPanel.vue'
import { i18n } from '@/languages'

const mocks = vi.hoisted(() => ({
  ompGcPreview: vi.fn(),
  ompGcApply: vi.fn(),
  confirmDialog: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, ompGcPreview: mocks.ompGcPreview, ompGcApply: mocks.ompGcApply }
})

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, confirmDialog: mocks.confirmDialog, toast: mocks.toast }
})

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

const okResult = { ok: true, applied: false, output: 'dry-run: 12 blobs, 3 MiB', exitCode: 0, error: '' }

function mountPanel() {
  return mount(OmpGcPanel, { global: { plugins: [ElementPlus, i18n] } })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.ompGcPreview.mockResolvedValue(okResult)
})

describe('omp gc 面板', () => {
  it('预览调用 omp_gc_preview，且不带任何 apply 语义', async () => {
    const panel = mountPanel()
    await panel.findAll('button').find((b) => b.text().includes('预览'))!.trigger('click')
    await flushPromises()

    expect(mocks.ompGcPreview).toHaveBeenCalledTimes(1)
    expect(mocks.ompGcApply).not.toHaveBeenCalled()
    // 默认勾选除 --strip 外的五项：预览覆盖全部常规清理，但剥离重放数据必须显式勾
    const flags = mocks.ompGcPreview.mock.calls[0][0] as string[]
    expect(flags).toHaveLength(5)
    expect(flags).not.toContain('--strip')
  })

  it('勾选剥离重放数据后才把它传给预览，并显示影响说明', async () => {
    const panel = mountPanel()
    const strip = panel
      .findAll('.gc-flags .my-checkbox')
      .find((element) => element.text().includes('剥离重放数据'))
    expect(strip, '面板里应有剥离重放数据开关').toBeDefined()
    await strip!.trigger('click')
    await flushPromises()

    expect(panel.text()).toContain('缓存复用会下降')
    await panel.findAll('button').find((b) => b.text().includes('预览'))!.trigger('click')
    await flushPromises()
    const flags = mocks.ompGcPreview.mock.calls[0][0] as string[]
    expect(flags).toHaveLength(6)
    expect(flags).toContain('--strip')
  })

  it('执行前必须确认；用户取消则一个请求都不发', async () => {
    mocks.confirmDialog.mockResolvedValue(false)
    const panel = mountPanel()
    await panel.findAll('button').find((b) => b.text().includes('执行清理'))!.trigger('click')
    await flushPromises()

    expect(mocks.confirmDialog).toHaveBeenCalledTimes(1)
    expect(mocks.ompGcApply).not.toHaveBeenCalled()
  })

  it('确认后才走 apply，并如实展示 applied 标记', async () => {
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.ompGcApply.mockResolvedValue({ ok: true, applied: true, output: 'archived 12 blobs', exitCode: 0, error: '' })
    const panel = mountPanel()
    await panel.findAll('button').find((b) => b.text().includes('执行清理'))!.trigger('click')
    await flushPromises()

    expect(mocks.ompGcApply).toHaveBeenCalledTimes(1)
    expect(mocks.ompGcPreview).not.toHaveBeenCalled()
    // 输出走 MyTextArea（受控组件），内容在 textarea 的 value 上而非 textContent
    const areas = [...document.querySelectorAll('textarea')]
    expect(areas.some((area) => (area as HTMLTextAreaElement).value.includes('archived 12 blobs'))).toBe(true)
    expect(document.body.textContent).toContain('清理已完成')
  })

  it('失败时给 toast 并把 omp 的原话透出（不是只报退出码）', async () => {
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.ompGcApply.mockResolvedValue({ ok: false, applied: false, output: 'error: database locked', exitCode: 1, error: 'error: database locked' })
    const panel = mountPanel()
    await panel.findAll('button').find((b) => b.text().includes('执行清理'))!.trigger('click')
    await flushPromises()

    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('database locked'), { type: 'error' })
  })

  it('IPC 直接抛错（命令未注册等）也要落到 toast，不留静默', async () => {
    mocks.ompGcPreview.mockRejectedValue(new Error('omp_gc_preview not found'))
    const panel = mountPanel()
    await panel.findAll('button').find((b) => b.text().includes('预览'))!.trigger('click')
    await flushPromises()

    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('omp_gc_preview not found'), { type: 'error' })
  })
})

/**
 * 面板的落位：它是**引擎侧**的存储清理，与本应用的回收站/缓存不是同一份东西，
 * 挂在「基础」分区里挨着回收站（gcHint 正好把两者的边界说清）；
 * 挂在「关于」分区会让人以为清的是应用数据。
 */
describe('omp gc 面板的落位', () => {
  const settings = readFileSync(resolve(process.cwd(), 'src/views/settings/index.vue'), 'utf8')

  /**
   * 取某个分区模板块的内容。
   *
   * 两个坑：
   * 1. 不能用「到下一个 </template> 为止」——分区内还有嵌套的 <template>（如代理开关），
   *    会在嵌套处提前截断。按 <template / </template> 配对计数，取到配平为止。
   * 2. 分区判定的写法不统一（`==` 与 `===` 都有），标记要同时匹配。
   */
  function blockOf(key: string): string {
    const markers = [
      `<template v-if="activeKey == '${key}'">`,
      `<template v-if="activeKey === '${key}'">`,
    ]
    const at = markers.reduce((best, marker) => {
      const pos = settings.indexOf(marker)
      return pos === -1 ? best : best === -1 ? pos : Math.min(best, pos)
    }, -1)
    if (at === -1) return ''
    let depth = 0
    for (let pos = at; pos < settings.length; ) {
      const open = settings.indexOf('<template', pos)
      const close = settings.indexOf('</template>', pos)
      if (close === -1) return ''
      if (open !== -1 && open < close) {
        depth += 1
        pos = open + '<template'.length
        continue
      }
      depth -= 1
      pos = close + '</template>'.length
      if (depth === 0) return settings.slice(at, pos)
    }
    return ''
  }

  it('面板挂在「基础」分区，且跟在回收站区块之后', () => {
    const basic = blockOf('basic')
    expect(basic).toContain('<OmpGcPanel />')
    // 紧挨回收站：gcHint 里明说「与本应用的回收站是两套东西」，相邻才说得清
    expect(basic.indexOf("t('omp.recycleBin')")).toBeGreaterThan(-1)
    expect(basic.indexOf('<OmpGcPanel />')).toBeGreaterThan(basic.indexOf("t('omp.recycleBin')"))
  })

  it('「关于」分区不再出现该面板（同一功能只有一处入口）', () => {
    expect(blockOf('about')).not.toContain('<OmpGcPanel />')
  })
})
