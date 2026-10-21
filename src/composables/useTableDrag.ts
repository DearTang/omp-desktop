/**
 * 表格列拖拽排序组合式函数。
 *
 * 包含：基于 Sortable.js 为 el-table 表头启用列拖拽排序，自动同步表体列顺序，组件卸载时自动销毁实例。
 */
import { onMounted, onUnmounted, type Ref, nextTick } from 'vue'
import Sortable from 'sortablejs'

/**
 * 为 el-table 启用表头列拖拽排序。
 * @param tableRef - el-table 的 ref
 */
export function useTableDrag(tableRef: Ref) {
  let sortableInstance: Sortable | null = null

  function init() {
    const el = tableRef.value?.$el ?? tableRef.value
    if (!el) return

    const headerRow = el.querySelector('.el-table__header-wrapper thead tr')
      ?? el.querySelector('.el-table__header-wrapper tr')
    if (!headerRow) return

    sortableInstance = Sortable.create(headerRow, {
      animation: 150,
      handle: 'th',
      draggable: 'th',
      filter: '.el-table__column--selection, .el-table__expand-column, th.is-hidden',
      onEnd(evt) {
        const { oldIndex, newIndex } = evt
        if (oldIndex === newIndex || oldIndex == null || newIndex == null) return

        const bodyRows = el.querySelectorAll('.el-table__body-wrapper tbody tr')
        bodyRows.forEach((row: Element) => {
          const cells = Array.from(row.children)
          const moving = cells[oldIndex]
          if (!moving) return
          // cells 是移动前快照：向右拖时参照格取 newIndex+1（移动者被移除后
          // 参照格会左移一位，直接用 cells[newIndex] 会插错位置，表头表体错列）
          const anchor = newIndex > oldIndex ? (cells[newIndex + 1] ?? null) : (cells[newIndex] ?? null)
          row.insertBefore(moving, anchor)
        })
      },
    })
  }

  onMounted(() => {
    nextTick(init)
  })

  onUnmounted(() => {
    sortableInstance?.destroy()
    sortableInstance = null
  })
}
