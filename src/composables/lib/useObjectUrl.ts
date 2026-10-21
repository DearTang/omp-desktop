import { onScopeDispose, shallowRef, toValue, watch, type MaybeRefOrGetter, type ShallowRef } from 'vue'

export interface UseObjectUrlReturn {
  url: Readonly<ShallowRef<string>>
  revoke: () => void
}

/**
 * 为 Blob/File 创建可响应的 Object URL。
 * 来源替换、置空以及所属 effect scope 销毁时会自动回收旧 URL。
 */
export function useObjectUrl(source: MaybeRefOrGetter<Blob | File | null | undefined>): UseObjectUrlReturn {
  const url = shallowRef('')

  function revoke(): void {
    if (!url.value) return
    URL.revokeObjectURL(url.value)
    url.value = ''
  }

  watch(
    () => toValue(source),
    (value) => {
      revoke()
      if (value instanceof Blob) url.value = URL.createObjectURL(value)
    },
    { immediate: true },
  )

  onScopeDispose(revoke)

  return { url, revoke }
}
