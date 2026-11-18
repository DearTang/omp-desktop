import { getCurrentScope, onScopeDispose, ref, reactive } from 'vue'
import type { PagedResponse } from '@/types/http'
import { DEFAULT_PAGE_SIZES } from '@/components/MyUI'

export interface UseTableQueryOptions {
  filter?: Record<string, unknown>
  pageSize?: number
  omitEmpty?: boolean
}

type TableFetcher<T> = (
  query: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<PagedResponse<T>>

function isAbortError(error: unknown): boolean {
  return typeof DOMException !== 'undefined' && error instanceof DOMException
    ? error.name === 'AbortError'
    : error instanceof Error && error.name === 'AbortError'
}

/** 列表查询：筛选、分页、竞态保护，并主动取消过期/卸载请求。 */
export function useTableQuery<T, F extends Record<string, unknown> = Record<string, unknown>>(
  fetcher: TableFetcher<T>,
  options: UseTableQueryOptions = {},
) {
  const { filter: initialFilter = {} as F, pageSize: initialPageSize = 20, omitEmpty = true } = options
  const list = ref<T[]>([])
  const total = ref(0)
  const loading = ref(false)
  const error = ref<Error | null>(null)
  const page = ref(1)
  const pageSize = ref(initialPageSize)
  const pageSizes = DEFAULT_PAGE_SIZES
  const filter = reactive({ ...initialFilter }) as F
  let seq = 0
  let controller: AbortController | null = null

  function cancel() {
    controller?.abort()
    controller = null
    seq++
    loading.value = false
  }

  async function fetchData() {
    controller?.abort()
    const current = ++seq
    const currentController = new AbortController()
    controller = currentController
    loading.value = true
    error.value = null

    try {
      const extra = omitEmpty
        ? Object.fromEntries(Object.entries(filter).filter(([, value]) => value !== '' && value !== null && value !== undefined))
        : { ...filter }
      const result = await fetcher(
        { page: page.value, page_size: pageSize.value, ...extra },
        currentController.signal,
      )
      if (current !== seq) return
      list.value = result.items
      total.value = result.total
    } catch (caught) {
      if (!isAbortError(caught) && current === seq) {
        error.value = caught instanceof Error ? caught : new Error(String(caught))
      }
    } finally {
      if (current === seq) {
        controller = null
        loading.value = false
      }
    }
  }

  function onPaginationChange() {
    return fetchData()
  }

  function search() {
    page.value = 1
    return fetchData()
  }

  function resetFields() {
    Object.assign(filter as Record<string, unknown>, initialFilter)
    Object.keys(filter as Record<string, unknown>).forEach((key) => {
      if (!(key in (initialFilter as Record<string, unknown>))) {
        delete (filter as Record<string, unknown>)[key]
      }
    })
    return search()
  }

  if (getCurrentScope()) onScopeDispose(cancel)

  return {
    list,
    total,
    loading,
    error,
    page,
    pageSize,
    pageSizes,
    filter,
    fetchData,
    onPaginationChange,
    search,
    resetFields,
    cancel,
  }
}
