/**
 * 输入栏底栏的「放不下就整组收进更多」判定。
 *
 * 底栏改成 flex-wrap:nowrap 后，行内文字控件（模型名、人格名）仍允许收缩到
 * 省略号，所以「行有没有溢出」量不出真实需求 —— 这里按**每个子项的自然宽度**
 * 求和（offsetWidth 与 scrollWidth 取大），弹性占位不计，得到「全展开需要多宽」。
 * 超过行宽就把次要控件整组收进「更多」，宁可少几个次要按钮，也不把模型名截断。
 *
 * 次要组收起后不在 DOM 里、量不到宽度，回收判定沿用展开期间最后一次实测值：
 * 宁可晚一步展开，也不在阈值附近来回抖。
 */
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Ref } from 'vue'

/** 底栏 gap（$space-2） */
const GAP = 8
/** 「更多」按钮自身占宽：28px 按钮 + 一个 gap */
const MORE_WIDTH = 36
/** 展开判定额外余量：收纳态下 cached 组宽与重挂后的实测宽存在测量差（el-select
 *  初挂宽度、图标字体等），无余量时两条判定可交替成立，collapsed 每拍翻转一次 */
const EXPAND_MARGIN = 8
/** 翻转熔断：窗口期内超过该次数即锁定当前态，直到行宽实质变化（用户改窗口）才解锁。
 *  正常使用一辈子碰不到；碰到了就是测量口径又出了岔子——锁定比振荡重挂便宜得多
 *  （每次翻转都是一整组 tooltip/下拉的卸载与重挂，实测可达每秒上千次挂载） */
const FLIP_STORM_WINDOW_MS = 1000
const FLIP_STORM_LIMIT = 4

/** 子项自然宽度求和：弹性占位（grow>0）吸收剩余空间，不计入需求 */
function naturalWidth(row: HTMLElement): number {
  let total = 0
  let count = 0
  for (const child of Array.from(row.children) as HTMLElement[]) {
    if (parseFloat(getComputedStyle(child).flexGrow) > 0) continue
    total += Math.max(child.offsetWidth, child.scrollWidth)
    count += 1
  }
  return total + GAP * Math.max(count - 1, 0)
}

export function useCollapsibleRow(options: {
  /** 底栏容器（测可用宽与内容需求） */
  rowRef: () => HTMLElement | null
  /** 次要控件组（可多段，测自然宽度；收起后为 null） */
  groups: () => (HTMLElement | null)[]
  /** 影响行宽的内容签名：模型名、思考档位、运行指示等变化时重测 */
  signature: () => string
}): { collapsed: Ref<boolean>; measure: () => void } {
  const { rowRef, groups, signature } = options
  const collapsed = ref(false)
  let groupWidth = 0
  let observer: ResizeObserver | null = null
  let measureFrame: number | null = null
  let flipTimes: number[] = []
  let stormLocked = false
  let lastFree = 0

  function measure(): void {
    const row = rowRef()
    if (!row) return
    const widths = groups().map((group) => (group ? Math.max(group.offsetWidth, group.scrollWidth) : 0)).filter((width) => width > 0)
    if (widths.length) groupWidth = widths.reduce((sum, width) => sum + width, 0) + GAP * (widths.length - 1)
    const free = row.clientWidth
    if (free <= 0) return
    // 行宽真实变化（用户调整窗口/面板）才解除熔断：签名每秒都在变（运行计时），
    // 拿它解锁会让熔断变成「每秒放行 N 次翻转」的慢性振荡。
    if (stormLocked && lastFree > 0 && Math.abs(free - lastFree) >= 4) {
      stormLocked = false
      flipTimes = []
    }
    lastFree = free
    const needed = naturalWidth(row)
    if (!collapsed.value) {
      if (needed > free + 1) {
        if (!tryFlip(true)) return
      }
      return
    }
    // 行内已含「更多」按钮：放回次要组时要把它换掉。额外要求一段余量——
    // cached 组宽是收纳前测的，重挂回来后实测宽常有几像素出入，不留余量
    // 会出现「展开即又判定收纳」的翻转振荡。
    if (needed - MORE_WIDTH + groupWidth + EXPAND_MARGIN <= free) {
      void tryFlip(false)
    }
  }

  /** 带熔断的翻转：窗口期内翻转过频则锁定当前态，直到行宽实质变化才解锁 */
  function tryFlip(next: boolean): boolean {
    if (stormLocked) return false
    if (next === collapsed.value) return false
    const now = Date.now()
    flipTimes = flipTimes.filter((t) => now - t < FLIP_STORM_WINDOW_MS)
    if (flipTimes.length >= FLIP_STORM_LIMIT) {
      stormLocked = true
      return false
    }
    flipTimes.push(now)
    collapsed.value = next
    return true
  }

  function scheduleMeasure(): void {
    if (measureFrame !== null) return
    measureFrame = requestAnimationFrame(() => {
      measureFrame = null
      measure()
    })
  }

  onMounted(() => {
    const row = rowRef()
    if (typeof ResizeObserver === 'function' && row) {
      observer = new ResizeObserver(scheduleMeasure)
      observer.observe(row)
    }
    void nextTick(measure)
  })
  onBeforeUnmount(() => {
    observer?.disconnect()
    observer = null
    if (measureFrame !== null) cancelAnimationFrame(measureFrame)
    measureFrame = null
  })
  watch(signature, () => void nextTick(measure))
  // 不再 watch(collapsed) 回测：翻转本身会改行内 DOM，测出的数值与展开态口径
  // 不一致，历史上曾借这条边沿把翻转级联成每秒上千次的整组重挂（v1.65.0 冻结）。
  // 展开的再评估交给下一拍签名变化（运行指示每秒重测）或行宽变化（RO）。

  return { collapsed, measure }
}
