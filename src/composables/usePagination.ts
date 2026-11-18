/**
 * 分页组合式函数。
 *
 * 包含：分页状态（page/pageSize/total）、页码与页容量变化处理、查询重置页码。
 * 与 el-pagination 配合使用：
 *   <el-pagination v-model:current-page="page" v-model:page-size="pageSize"
 *     :total="total" :page-sizes="pageSizes" @current-change="onPaginationChange"
 *     @size-change="onPaginationChange" ... />
 * 查询按钮调用 search()（重置到第 1 页后重新拉取），筛选重置后同样调 search()。
 */
import { ref } from 'vue'
import { DEFAULT_PAGE_SIZES } from '@/components/MyUI'

export function usePagination(fetch: () => unknown, defaultPageSize = 20) {
  const page = ref(1)
  const pageSize = ref(defaultPageSize)
  const total = ref(0)

  /** el-pagination 的 page-sizes 选项：取库的单一真源（myui v1.9.12 收口），
   *  不再本地硬编码——历史上四处各写一份 [20,50,100]，改漏一处就出现
   *  「表格 200 条一页、分页器只给 100」的错配。 */
  const pageSizes = DEFAULT_PAGE_SIZES

  /** 页码/页容量变化时重新拉取（绑定 current-change 与 size-change） */
  function onPaginationChange() {
    void fetch()
  }

  /** 查询：重置到第 1 页后重新拉取 */
  function search() {
    page.value = 1
    void fetch()
  }

  return { page, pageSize, total, pageSizes, onPaginationChange, search }
}
