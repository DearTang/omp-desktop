import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, KeepAlive, nextTick, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { invokeCommand, isTauriRuntime } from '@/api/omp/bridge'
import {
  ensureRemoteBlob,
  REMOTE_BLOB_CACHE_MAX_BYTES,
  REMOTE_BLOB_CACHE_MAX_ENTRIES,
  remoteBlobCacheStats,
  resetRemoteBlobCacheForTest,
} from '@/services/omp/image-src'
import { useImageSrcs } from '@/composables/useImageSrcs'
import type { ChatMessageImage } from '@/services/omp/transcript'

vi.mock('@/api/omp/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/bridge')>()
  return { ...actual, invokeCommand: vi.fn(), isTauriRuntime: vi.fn(() => false) }
})

const readBlob = vi.mocked(invokeCommand)
const runtimeProbe = vi.mocked(isTauriRuntime)

afterEach(() => {
  runtimeProbe.mockReset()
  runtimeProbe.mockReturnValue(false)
})

afterEach(() => {
  resetRemoteBlobCacheForTest()
  readBlob.mockReset()
})

function readResult(hash: string): string {
  return Buffer.from(hash).toString('base64')
}

const image = (hash: string): ChatMessageImage => ({
  mimeType: 'image/png',
  data: `blob:sha256:${hash}`,
})

describe('远程 blob 缓存', () => {
  it('happy-dom 探测为远程运行时', () => {
    expect(runtimeProbe()).toBe(false)
  })
  it('条数达到 256 后 LRU 淘汰最旧项，命中刷新顺序', async () => {
    const reads: string[] = []
    readBlob.mockImplementation(async (_cmd, args) => {
      reads.push(args!.hash as string)
      return readResult(args!.hash as string)
    })

    for (let index = 0; index < REMOTE_BLOB_CACHE_MAX_ENTRIES; index += 1) {
      await ensureRemoteBlob(index.toString(16).padStart(4, '0'))
    }
    expect(remoteBlobCacheStats().entries).toBe(REMOTE_BLOB_CACHE_MAX_ENTRIES)
    await ensureRemoteBlob('0000') // 0000 变为最新
    await ensureRemoteBlob('overflow')

    expect(remoteBlobCacheStats().entries).toBe(REMOTE_BLOB_CACHE_MAX_ENTRIES)
    expect(reads.at(-1)).toBe('overflow')
    // 命中 0000 后它移到尾部，最旧的 0001 被 overflow 挤出。
    expect(reads.filter((hash) => hash === '0001')).toHaveLength(1)
    expect(reads.filter((hash) => hash === '0000')).toHaveLength(1)
    await ensureRemoteBlob('0001')
    expect(reads.filter((hash) => hash === '0001')).toHaveLength(2)
    expect(remoteBlobCacheStats().entries).toBe(REMOTE_BLOB_CACHE_MAX_ENTRIES)
  })

  it('在途 pending 合并且不参与淘汰', async () => {
    const pending = Promise.withResolvers<string>()
    readBlob.mockResolvedValueOnce(readResult('aaaa'))
    readBlob.mockReturnValueOnce(pending.promise)
    readBlob.mockResolvedValue(readResult('bbbb'))

    await ensureRemoteBlob('aaaa')
    const first = ensureRemoteBlob('eeee')
    const second = ensureRemoteBlob('eeee')
    await ensureRemoteBlob('bbbb')
    expect(readBlob).toHaveBeenCalledTimes(3)
    pending.resolve(readResult('eeee'))

    await expect(first).resolves.toContain('ZWVlZQ==')
    await expect(second).resolves.toBe(await first)
    expect(remoteBlobCacheStats().entries).toBe(3)
  })

  it('总字节超 64 MiB 时淘汰旧项，重新请求可恢复', async () => {
    const large = 'A'.repeat(28 * 1024 * 1024)
    readBlob.mockResolvedValue(large)

    await ensureRemoteBlob('aaaa')
    await ensureRemoteBlob('bbbb')

    expect(remoteBlobCacheStats().entries).toBe(1)
    expect(remoteBlobCacheStats().chars).toBeLessThanOrEqual(REMOTE_BLOB_CACHE_MAX_BYTES)
    expect(readBlob).toHaveBeenCalledTimes(2)
    await ensureRemoteBlob('aaaa')
    expect(readBlob).toHaveBeenCalledTimes(3)
  })

  it('失败返回空串，不把失败结果写入缓存', async () => {
    readBlob.mockRejectedValueOnce(new Error('missing'))
    await expect(ensureRemoteBlob('deadbeef')).resolves.toBe('')
    expect(remoteBlobCacheStats().entries).toBe(0)
  })

  it('单图超过总预算时明确失败且不进入缓存', async () => {
    readBlob.mockResolvedValue('A'.repeat(33 * 1024 * 1024))
    await expect(ensureRemoteBlob('oversized')).resolves.toBe('')
    expect(remoteBlobCacheStats().entries).toBe(0)
    expect(remoteBlobCacheStats().chars).toBe(0)
  })
})

describe('远程 blob 可见性恢复', () => {
  it('缓存淘汰后图片 hash 重新可见会补取，computed urls 保持纯函数', async () => {
    const reads: string[] = []
    readBlob.mockImplementation(async (_cmd, args) => {
      reads.push(args!.hash as string)
      return readResult(args!.hash as string)
    })
    await ensureRemoteBlob('aaaa')
    for (let index = 0; index < REMOTE_BLOB_CACHE_MAX_ENTRIES; index += 1) {
      const hash = `f${index.toString(16)}`
      readBlob.mockResolvedValue(readResult(hash))
      await ensureRemoteBlob(hash)
    }
    expect(remoteBlobCacheStats().entries).toBe(REMOTE_BLOB_CACHE_MAX_ENTRIES)
    reads.length = 0
    // 再次挂载/激活时让组件重新请求同一 hash；补取路径复用现有版本号刷新。
    readBlob.mockImplementation(async (_cmd, args) => {
      reads.push(args!.hash as string)
      return readResult(args!.hash as string)
    })

    const images = ref<ChatMessageImage[] | undefined>([image('aaaa')])
    const wrapper = mount(defineComponent({
      setup() {
        const { urls } = useImageSrcs(() => images.value)
        return () => h('div', urls.value.length ? 'has-image' : 'no-image')
      },
    }))
    await flushPromises()

    expect(wrapper.text()).toBe('has-image')
    expect(reads).toEqual(['aaaa'])
    wrapper.unmount()
  })

  it('keep-alive 失活期间图片 hash 变化不取图，激活时补取当前图片', async () => {
    const reads: string[] = []
    readBlob.mockImplementation(async (_cmd, args) => {
      reads.push(args!.hash as string)
      return readResult(args!.hash as string)
    })
    const show = ref(true)
    const images = ref<ChatMessageImage[]>([image('aaaa')])
    const child = defineComponent({
      setup() {
        const { urls } = useImageSrcs(() => images.value)
        return () => h('span', urls.value.length ? 'ready' : 'waiting')
      },
    })
    const wrapper = mount(defineComponent({
      setup() {
        return () => h(KeepAlive, null, {
          default: () => show.value ? h(child) : h('span', 'closed'),
        })
      },
    }))
    await flushPromises()
    expect(reads).toEqual(['aaaa'])
    show.value = false
    await nextTick()
    images.value = [image('bbbb')]
    await flushPromises()
    expect(reads).toEqual(['aaaa'])
    show.value = true
    await flushPromises()
    expect(reads).toEqual(['aaaa', 'bbbb'])
    wrapper.unmount()
  })

  it('面板重新激活时补取同一批已被淘汰的图片', async () => {
    const reads: string[] = []
    readBlob.mockImplementation(async (_cmd, args) => {
      reads.push(args!.hash as string)
      return readResult(args!.hash as string)
    })
    const show = ref(true)
    const child = defineComponent({
      setup() {
        const { urls } = useImageSrcs(() => [image('aaaa')])
        return () => h('span', urls.value.length ? 'ready' : 'waiting')
      },
    })
    const wrapper = mount(defineComponent({
      setup() {
        return () => h(KeepAlive, null, {
          default: () => show.value ? h(child) : h('span', 'closed'),
        })
      },
    }))
    await flushPromises()
    for (let index = 0; index < REMOTE_BLOB_CACHE_MAX_ENTRIES; index += 1) {
      const hash = `f${index.toString(16)}`
      readBlob.mockResolvedValue(readResult(hash))
      await ensureRemoteBlob(hash)
    }
    expect(remoteBlobCacheStats().entries).toBe(REMOTE_BLOB_CACHE_MAX_ENTRIES)
    reads.length = 0

    readBlob.mockImplementation(async (_cmd, args) => {
      reads.push(args!.hash as string)
      return readResult(args!.hash as string)
    })
    show.value = false
    await nextTick()
    show.value = true
    await flushPromises()

    expect(reads).toEqual(['aaaa'])
    wrapper.unmount()
  })
})
