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

  function measure(): void {
    const row = rowRef()
    if (!row) return
    const widths = groups().map((group) => (group ? Math.max(group.offsetWidth, group.scrollWidth) : 0)).filter((width) => width > 0)
    if (widths.length) groupWidth = widths.reduce((sum, width) => sum + width, 0) + GAP * (widths.length - 1)
    const free = row.clientWidth
    if (free <= 0) return
    const needed = naturalWidth(row)
    if (!collapsed.value) {
      if (needed > free + 1) collapsed.value = true
      return
    }
    // 行内已含「更多」按钮：放回次要组时要把它换掉
    if (needed - MORE_WIDTH + groupWidth <= free) collapsed.value = false
  }

  onMounted(() => {
    const row = rowRef()
    if (typeof ResizeObserver === 'function' && row) {
      observer = new ResizeObserver(() => measure())
      observer.observe(row)
    }
    void nextTick(measure)
  })
  onBeforeUnmount(() => {
    observer?.disconnect()
    observer = null
  })
  watch(signature, () => void nextTick(measure))

  // 收纳切换后重测一次：收起时行内需求变小，展开条件用最新读数判定（不会来回抖）
  watch(collapsed, () => void nextTick(measure))

  return { collapsed, measure }
}
