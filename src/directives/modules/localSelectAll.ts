import type { Directive } from 'vue'

const cleanups = new WeakMap<HTMLElement, () => void>()

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'

const isVisible = (node: Element): boolean => {
  for (let el: Element | null = node; el; el = el.parentElement) {
    if (el.hasAttribute('hidden') || (el instanceof HTMLElement && el.style.display === 'none')) return false
  }
  return true
}

const selectAllContents = (targets: Iterable<Element>): Range | null => {
  const range = document.createRange()
  let first = true
  for (const target of targets) {
    if (!target.textContent || !isVisible(target)) continue
    // 工具栏和行号不参与选区。
    const contents = Array.from(target.childNodes).filter(
      (node) => !(node instanceof Element && node.closest('[data-select-all-exclude]')),
    )
    for (const content of contents) {
      if (first) {
        range.selectNodeContents(content)
        first = false
      } else {
        range.setEndAfter(content)
      }
    }
  }
  return first ? null : range
}

/**
 * Ctrl/Cmd+A 只选中当前内容区，而不是浏览器默认的整个文档。
 * 输入控件保留原生行为；内容区通过 tabindex="-1" 获得点击焦点。
 */
export const localSelectAll: Directive<HTMLElement, string | null | undefined> = {
  mounted(el, binding) {
    const onKeydown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== 'a' || event.isComposing || event.keyCode === 229) return
      if (event.target instanceof Element && event.target.closest(EDITABLE)) return
      if (binding.value === undefined) return

      event.preventDefault()
      event.stopPropagation()
      const selection = window.getSelection()
      if (!selection) return

      const targets = binding.value ? el.querySelectorAll<HTMLElement>(binding.value) : [el]
      const range = selectAllContents(targets)
      if (!range) {
        selection.removeAllRanges()
        return
      }
      const scrollers: Array<[Element, number, number]> = []
      for (let node: Element | null = el; node; node = node.parentElement) {
        scrollers.push([node, node.scrollTop, node.scrollLeft])
      }

      el.focus({ preventScroll: true })
      selection.removeAllRanges()
      selection.addRange(range)

      // 程序化选区可能把长消息流滚到底部；下一帧恢复原滚动位置。
      const moved = scrollers.filter(([node, top, left]) => node.scrollTop !== top || node.scrollLeft !== left)
      if (moved.length > 0) {
        requestAnimationFrame(() => {
          for (const [node, top, left] of moved) {
            node.scrollTop = top
            node.scrollLeft = left
          }
        })
      }
    }

    el.addEventListener('keydown', onKeydown)
    cleanups.set(el, () => el.removeEventListener('keydown', onKeydown))
  },
  unmounted(el) {
    cleanups.get(el)?.()
    cleanups.delete(el)
  },
}
