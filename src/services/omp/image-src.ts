/**
 * 会话内图片的显示 URL 解析（消息图片与工具结果图片共用）。
 *
 * omp 把图片二进制落在 `~/.omp/agent/blobs/<hash>`，消息里只存 `blob:sha256:<hash>`
 * 引用；也兼容 data: URL / http(s) 地址 / 纯 base64。此处统一解析成可渲染 URL。
 *
 * 提取到共享模块的原因：`MessageRow`（消息图片）与 `ToolCard`（工具结果图片，
 * 如 read/inspect_image 读图、bash 提取的终端图形、generate_image 生成图）都要用，
 * 两处各写一份必然漂移——尤其 hash 校验这类安全相关逻辑。
 *
 * ## 两端的不同取图路径
 *
 * - 桌面端：asset 协议（`convertFileSrc`），浏览器侧拿不到本机文件；
 * - 远程端：没有本机文件系统，`convertFileSrc` 在浏览器里是 undefined，
 *   改为经命令代理让桌面端把字节读出来（`read_omp_blob`），拿 base64 拼 data URL。
 *
 * 因此 blob 引用的解析在远程端是**异步**的：先用缓存表里的既有结果，没有就
 * 留空并发起读取，读完由调用方刷新列表（见 `useImageSrcs`）。
 */
import { invokeCommand, isTauriRuntime } from '@/api/omp/bridge'
import type { ChatMessageImage } from '@/services/omp/transcript'

/** omp 图片 blob 目录段：必须与 src-tauri/tauri.conf.json 的 assetProtocol scope
 * （$HOME/.omp/agent/blobs/**）保持一致——两边 drift 会导致 blob 图静默不渲染（解析为空被过滤） */
const OMP_BLOBS_DIR_SEGMENTS = ['.omp', 'agent', 'blobs']

/** omp 图片 blob 目录（~/.omp/agent/blobs，asset protocol scope 已含）：模块级缓存，所有行共享 */
let blobsDirCache: string | null = null
/**
 * 在途解析的 Promise。缓存它而不只是缓存结果：同一 tick 内挂载的多张卡片
 * （长会话一屏几十张 ToolCard，加上 MessageRow）若只看到 `blobsDirCache === null`
 * 就各自发一次 homeDir()+join() 的 Tauri IPC，白打几十次跨进程调用。
 */
let blobsDirPromise: Promise<string> | null = null

async function resolveBlobsDir(): Promise<string> {
  if (blobsDirCache !== null) return blobsDirCache
  if (!isTauriRuntime()) return (blobsDirCache = '')
  blobsDirPromise ??= (async () => {
    try {
      const { homeDir, join } = await import('@tauri-apps/api/path')
      return await join(await homeDir(), ...OMP_BLOBS_DIR_SEGMENTS)
    } catch {
      // 瞬时失败不写缓存：写空串会把模块级缓存永久钉死，此后新挂载的行再也解析不出
      // blob 图（已挂载的旧行各自持有 ref 反而正常）——表现为「有的图有、有的永远没有」。
      // 置回 null 让下一次挂载重试。
      blobsDirPromise = null
      return ''
    }
  })()
  const resolved = await blobsDirPromise
  if (resolved) blobsDirCache = resolved
  return resolved
}

/** 已就位的 blob 目录（未就位时为空串；调用方挂 onMounted 触发解析后重算） */
export function cachedBlobsDir(): string {
  return blobsDirCache ?? ''
}

/** 触发 blob 目录解析（幂等）；返回目录或空串 */
export async function ensureBlobsDir(): Promise<string> {
  return resolveBlobsDir()
}

/**
 * 远程端已解析的 blob：hash → data URL。
 *
 * 远程端拿不到本机文件，blob 图只能让桌面端读字节（`read_omp_blob`）再拼
 * data URL。读一次缓存下来，避免同一张图在多行里反复走一趟代理。
 */
export const REMOTE_BLOB_CACHE_MAX_BYTES = 64 * 1024 * 1024
export const REMOTE_BLOB_CACHE_MAX_ENTRIES = 256
const remoteBlobCache = new Map<string, string>()
let remoteBlobCacheBytes = 0
/** 在途读取：同一 hash 的并发请求合并成一次；pending 不参与 LRU 淘汰。 */
const remoteBlobPending = new Map<string, Promise<string>>()

function pruneRemoteBlobCache(): void {
  while (remoteBlobCache.size > REMOTE_BLOB_CACHE_MAX_ENTRIES || remoteBlobCacheBytes > REMOTE_BLOB_CACHE_MAX_BYTES) {
    const oldest = remoteBlobCache.keys().next().value
    if (oldest === undefined) break
    const url = remoteBlobCache.get(oldest)!
    remoteBlobCache.delete(oldest)
    remoteBlobCacheBytes -= url.length * 2
  }
}

/** 仅供测试：清空 LRU 与字节记账。 */
export function resetRemoteBlobCacheForTest(): void {
  remoteBlobCache.clear()
  remoteBlobPending.clear()
  remoteBlobCacheBytes = 0
}

/** 仅供测试：LRU 的条数与估算字节占用。 */
export function remoteBlobCacheStats(): { entries: number; chars: number } {
  return { entries: remoteBlobCache.size, chars: remoteBlobCacheBytes / 2 }
}

/**
 * 远程端取 blob 的 data URL（未就绪时返回空串）。
 *
 * 返回空串而不是抛错：图片解析失败不该让整条消息渲染不出来（调用方会把
 * 空串过滤掉，等价于「这张图没加载出来」）。
 */
export async function ensureRemoteBlob(hash: string): Promise<string> {
  const cached = remoteBlobCache.get(hash)
  if (cached) {
    remoteBlobCache.delete(hash)
    remoteBlobCache.set(hash, cached)
    return cached
  }
  const pending = remoteBlobPending.get(hash)
  if (pending) return pending
  const task = (async () => {
    try {
      const base64 = await invokeCommand<string>('read_omp_blob', { hash })
      if (base64.length * 2 > REMOTE_BLOB_CACHE_MAX_BYTES) {
        // 调用方只从缓存取渲染 URL；超总预算时若仅返回 data URL，图仍不会显示。
        // 宁可明确失败，也不把超大图钉进缓存或留下无效成功。
        return ''
      }
      const url = `data:image/png;base64,${base64}`
      const previous = remoteBlobCache.get(hash)
      remoteBlobCache.delete(hash)
      remoteBlobCache.set(hash, url)
      remoteBlobCacheBytes += url.length * 2 - (previous?.length ?? 0) * 2
      pruneRemoteBlobCache()
      return url
    } catch {
      // 读不到（文件不存在 / 越界 / 桌面端未连）就当这张图没有
      return ''
    } finally {
      remoteBlobPending.delete(hash)
    }
  })()
  remoteBlobPending.set(hash, task)
  return task
}

/**
 * 图片 → 可显示 URL：data:URL 与 http(s) 原样、blob:sha256 引用映射本地 blob 文件、
 * 纯 base64 拼成 data URL。
 *
 * `allowRemote` 控制是否放行 http(s) 外链：
 * - 消息图片（用户贴的图 / 供应商返回的图）保持放行，这是 omp 的合法形态；
 * - **工具结果图片必须传 false**：README/bash/generate_image 的输出内容由模型与 agent
 *   决定，展开卡片就会去请求任意远端 URL（CSP 的 img-src 放行了 https:），
 *   可当作追踪像素 / 指纹探针。工具图来自本机 agent，只可能是 data: 或 blob 引用。
 */
export function imageSrcOf(image: ChatMessageImage, blobsDir: string, allowRemote = true): string {
  if (/^data:/i.test(image.data)) return image.data
  if (/^https?:/i.test(image.data)) return allowRemote ? image.data : ''
  if (image.data.startsWith('blob:sha256:')) {
    // hash 只认 hex：会话文件若被塞进 ../ 等路径片段，拼出的目标会落出 blobs 目录，
    // 而 asset scope 还授权了 Pictures/Documents 等——宁可显示为空也不能越界渲染本地文件
    const hash = image.data.slice('blob:sha256:'.length)
    if (!/^[0-9a-f]+$/i.test(hash)) return ''
    // 远程端没有 asset 协议（convertFileSrc 在浏览器里是 undefined）：
    // blob 由命令代理取回后进缓存，这里直接命中；桌面端走 asset 协议同步可得。
    // 必须先查缓存：远程端的 blobsDir 永远为空串，提前返回会让已取回的图也消失。
    const remote = remoteBlobCache.get(hash)
    if (remote) return remote
    if (!isTauriRuntime()) return ''
    return convertFileSrc(`${blobsDir}/${hash}`)
  }
  return `data:${image.mimeType};base64,${image.data}`
}

/**
 * asset 协议 URL 转换。
 *
 * `@tauri-apps/api/core` 的 `convertFileSrc` 内部就是
 * `window.__TAURI_INTERNALS__.convertFileSrc(path, 'asset')`。这里直接读内部
 * 对象，而不是 import 那个模块：静态 import 会把 Tauri API 打进 Web 产物，
 * 而它在浏览器里是 undefined——远程端一调就 TypeError（图片一片空白）。
 */
function convertFileSrc(filePath: string): string {
  const internals = (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  if (
    typeof internals === 'object' &&
    internals !== null &&
    'convertFileSrc' in internals &&
    typeof internals.convertFileSrc === 'function'
  ) {
    return internals.convertFileSrc(filePath, 'asset')
  }
  return ''
}

/** 一组图片 → 可显示 URL 列表（解析失败的被过滤，不留空占位） */
export function imageSrcsOf(
  images: readonly ChatMessageImage[] | undefined,
  blobsDir: string,
  allowRemote = true,
): string[] {
  return (images ?? []).map((image) => imageSrcOf(image, blobsDir, allowRemote)).filter(Boolean)
}

/**
 * 图片组里的 blob 引用（远程端用）：hash 列表。
 *
 * 桌面端不需要（asset 协议同步可用），远程端据此发起读取。
 */
export function blobHashesOf(
  images: readonly ChatMessageImage[] | undefined,
): string[] {
  const hashes: string[] = []
  for (const image of images ?? []) {
    if (!image.data.startsWith('blob:sha256:')) continue
    const hash = image.data.slice('blob:sha256:'.length)
    if (/^[0-9a-f]+$/i.test(hash)) hashes.push(hash)
  }
  return hashes
}
