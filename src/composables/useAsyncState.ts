import { getCurrentScope, onScopeDispose, ref, shallowRef } from 'vue'

type AsyncFetcher<T> = (signal: AbortSignal) => Promise<T>

function isAbortError(error: unknown): boolean {
  return typeof DOMException !== 'undefined' && error instanceof DOMException
    ? error.name === 'AbortError'
    : error instanceof Error && error.name === 'AbortError'
}

/** 异步状态：最后一次结果生效，并主动取消前一次仍在执行的请求。 */
export function useAsyncState<T>(fetcher: AsyncFetcher<T>, initial: T) {
  const data = shallowRef<T>(initial)
  const loading = ref(false)
  const error = ref<Error | null>(null)
  let seq = 0
  let controller: AbortController | null = null

  function cancel() {
    controller?.abort()
    controller = null
    seq++
    loading.value = false
  }

  async function execute() {
    controller?.abort()
    const current = ++seq
    const currentController = new AbortController()
    controller = currentController
    loading.value = true
    error.value = null

    try {
      const result = await fetcher(currentController.signal)
      if (current === seq) data.value = result
      return result
    } catch (caught) {
      if (isAbortError(caught)) return undefined
      if (current === seq) error.value = caught instanceof Error ? caught : new Error(String(caught))
      throw caught
    } finally {
      if (current === seq) {
        controller = null
        loading.value = false
      }
    }
  }

  function retry() {
    return execute().catch(() => undefined)
  }

  if (getCurrentScope()) onScopeDispose(cancel)

  return { data, loading, error, execute, retry, cancel }
}
