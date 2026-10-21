/**
 * 会话内图片的显示 URL 解析（消息图片与工具结果图片共用）。
 *
 * omp 把图片二进制落在 `~/.omp/agent/blobs/<hash>`，消息里只存 `blob:sha256:<hash>`
 * 引用；也兼容 data: URL / http(s) 地址 / 纯 base64。此处统一解析成可渲染 URL。
 *
 * 提取到共享模块的原因：`MessageRow`（消息图片）与 `ToolCard`（工具结果图片，
 * 如 read/inspect_image 读图、bash 提取的终端图形、generate_image 生成图）都要用，
 * 两处各写一份必然漂移——尤其 hash 校验这类安全相关逻辑。
 */
import { convertFileSrc } from '@tauri-apps/api/core'
import { isTauriRuntime } from '@/api/omp/bridge'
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
    if (!blobsDir || !/^[0-9a-f]+$/i.test(hash)) return ''
    return convertFileSrc(`${blobsDir}/${hash}`)
  }
  return `data:${image.mimeType};base64,${image.data}`
}

/** 一组图片 → 可显示 URL 列表（解析失败的被过滤，不留空占位） */
export function imageSrcsOf(
  images: readonly ChatMessageImage[] | undefined,
  blobsDir: string,
  allowRemote = true,
): string[] {
  return (images ?? []).map((image) => imageSrcOf(image, blobsDir, allowRemote)).filter(Boolean)
}
