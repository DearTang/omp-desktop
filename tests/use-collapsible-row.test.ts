/**
 * 回归：底栏收纳判定的翻转熔断（v1.65.0 「一发送就卡死」的根因）。
 *
 * 现场：会话流式期间输入栏底栏（use-collapsibleRow + ComposerMore）在收纳阈值
 * 附近振荡——收纳与展开的两条判定在「cached 组宽 ≠ 重挂后实测宽」时交替成立，
 * watch(collapsed)→measure 的自触发把它级联成微任务级的翻转风暴；每翻一次都
 * 整组卸载/重挂工具按钮 + tooltip + 下拉（popper 不断 teleport），实测 40 秒
 * 21 万次 DOM 插入，渲染主线程被烧死，界面完全无响应。
 *
 * 这里锁三件事：
 * 1. 判定口径本身不再自触发（没有 watch(collapsed) 回测）；
 * 2. 振荡环境（每测一次就满足反向判定）下翻转被熔断：窗口期内最多 4 次；
 * 3. 行宽实质变化（用户改窗口）才解锁，解锁后判定恢复工作。
 */
import { describe, expect, it } from 'vitest'
import { effectScope, ref, nextTick } from 'vue'
import { useCollapsibleRow } from '@/views/workbench/components/use-collapsible-row'

function fakeEl(widths: { clientWidth?: () => number; offsetWidth?: () => number }): HTMLElement {
  const el = document.createElement('div')
  if (widths.clientWidth) Object.defineProperty(el, 'clientWidth', { get: widths.clientWidth, configurable: true })
  if (widths.offsetWidth) Object.defineProperty(el, 'offsetWidth', { get: widths.offsetWidth, configurable: true })
  Object.defineProperty(el, 'scrollWidth', { get: () => 0, configurable: true })
  return el
}

function buildRow(free: () => number, primaryWidths: Array<() => number>): HTMLElement {
  const row = fakeEl({ clientWidth: free })
  for (const w of primaryWidths) row.appendChild(fakeEl({ offsetWidth: w }))
  return row
}

function setup() {
  const freeVar = ref(300)
  const toggleWidth = ref(260)
  const row = buildRow(() => freeVar.value, [() => 100, () => toggleWidth.value])
  const groups = [fakeEl({ offsetWidth: () => 30 }), fakeEl({ offsetWidth: () => 30 })]
  const scope = effectScope()
  const api = scope.run(() =>
    useCollapsibleRow({
      rowRef: () => row,
      groups: () => groups,
      signature: () => 'static',
    }),
  )!
  return { api, freeVar, toggleWidth, stop: () => scope.stop() }
}

describe('useCollapsibleRow 翻转熔断', () => {
  it('判定文件不再含 watch(collapsed) 自触发（振荡放大器）', async () => {
    const source = await import('node:fs').then((fs) =>
      fs.readFileSync('src/views/workbench/components/use-collapsible-row.ts', 'utf8'),
    )
    expect(source).not.toMatch(/watch\(\s*collapsed\s*,/)
    // 展开判定必须带余量
    expect(source).toMatch(/EXPAND_MARGIN/)
  })

  it('振荡环境（每次测量都满足反向判定）下翻转被熔断', async () => {
    const { api, toggleWidth, stop } = setup()
    await nextTick()
    // 收纳态/展开态判定交替成立的口径：
    //  展开态 T=260：needed=368 > 301 → 收纳
    //  收纳态 T=40：148-36+68+8=188 ≤ 300 → 展开
    let flips = 0
    let last = api.collapsed.value
    for (let i = 0; i < 60; i++) {
      toggleWidth.value = i % 2 === 0 ? 260 : 40
      api.measure()
      if (api.collapsed.value !== last) { flips += 1; last = api.collapsed.value }
    }
    expect(flips).toBeLessThanOrEqual(4)
    stop()
  })

  it('行宽实质变化后解锁，判定恢复工作', async () => {
    const { api, freeVar, toggleWidth, stop } = setup()
    await nextTick()
    for (let i = 0; i < 60; i++) {
      toggleWidth.value = i % 2 === 0 ? 260 : 40
      api.measure()
    }
    expect(api.collapsed.value).toBe(false) // 第 4 次翻到展开后被熔断锁住
    // 用户把窗口拉宽：行宽变化解锁
    freeVar.value = 500
    toggleWidth.value = 260
    api.measure()
    // 宽行下 368 ≤ 501，保持展开不翻转
    expect(api.collapsed.value).toBe(false)
    // 拉窄到放不下：恢复收纳
    freeVar.value = 280
    api.measure()
    expect(api.collapsed.value).toBe(true)
    stop()
  })

  it('静止环境下行为不变：放不下收纳、放得下展开', async () => {
    const { api, freeVar, toggleWidth, stop } = setup()
    await nextTick()
    toggleWidth.value = 260 // needed=368 > 301
    api.measure()
    expect(api.collapsed.value).toBe(true)
    // 换宽行：收纳态下 368-36+68+8=408 ≤ 600 → 展开
    freeVar.value = 600
    api.measure()
    expect(api.collapsed.value).toBe(false)
    stop()
  })
})
