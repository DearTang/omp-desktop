/**
 * 会话内图片的挂载引导 + 放大预览态（消息图片与工具结果图片共用）。
 *
 * `image-src.ts` 只解决了 URL 解析这一段；配套的三件事——blob 目录异步引导、
 * 解析后的 URL 列表、大图预览的开关与索引——此前在 MessageRow 与 ToolCard 里
 * 各抄了一份（内容逐字相同），注定会漂移。这里合并为单一实现。
 *
 * 远程端（浏览器）拿不到本机文件：blob 图要经命令代理让桌面端读字节，
 * 因此取图是异步的——读到之后 `urls` 会自动补上（computed 依赖版本号）。
 */
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch, type ComputedRef, type Ref } from 'vue'
import {
  blobHashesOf,
  cachedBlobsDir,
  ensureBlobsDir,
  ensureRemoteBlob,
  imageSrcsOf,
} from '@/services/omp/image-src'
import { isTauriRuntime } from '@/api/omp/bridge'
import type { ChatMessageImage } from '@/services/omp/transcript'

export interface UseImageSrcsOptions {
  /**
   * 是否放行 http(s) 外链。默认 true（消息图片）。
   * 工具结果图片必须传 false —— 内容由模型/agent 决定，展开即请求任意远端 URL。
   */
  allowRemote?: boolean
}

export interface UseImageSrcs {
  /** 解析后的可渲染 URL（blob 目录未就位时 blob 引用被过滤掉） */
  urls: ComputedRef<string[]>
  previewOpen: Ref<boolean>
  previewIndex: Ref<number>
  /** 打开预览的缩略图，关闭后恢复焦点 */
  previewTrigger: Ref<HTMLElement | null>
  openImagePreview: (index: number, trigger: EventTarget | null) => void
}

/**
 * @param images 图片来源（getter，保持响应性）
 */
export function useImageSrcs(
  images: () => readonly ChatMessageImage[] | undefined,
  options: UseImageSrcsOptions = {},
): UseImageSrcs {
  const allowRemote = options.allowRemote ?? true

  // blob 目录就位前 blob 引用解析为空；就位后 computed 自动补上
  const blobsDir = ref(cachedBlobsDir())
  /**
   * 远程端已取到的 blob 数量。blob 图是异步取回的，取到一张就 +1，
   * computed 依赖它重算——不用给每张图单独存 ref（几十张 ToolCard 会成一片状态）。
   */
  const remoteBlobCount = ref(0)
  const hashKey = computed(() => blobHashesOf(images()).join(','))
  const visible = ref(false)
  let requestedKey = ''

  function ensureVisibleBlobs(): void {
    if (isTauriRuntime() || !visible.value) return
    const key = hashKey.value
    // 同一批目标只自动请求一次；hash 变化或面板重新激活时允许对被淘汰项补取。
    if (!key || key === requestedKey) return
    requestedKey = key
    void Promise.all(key.split(',').map((hash) => ensureRemoteBlob(hash))).then(() => {
      remoteBlobCount.value += 1
    })
  }

  onMounted(() => {
    visible.value = true
    if (!blobsDir.value) {
      void ensureBlobsDir().then((dir) => {
        blobsDir.value = dir
      })
    }
    ensureVisibleBlobs()
  })
  onActivated(() => {
    visible.value = true
    requestedKey = ''
    ensureVisibleBlobs()
  })
  onDeactivated(() => {
    visible.value = false
  })
  onBeforeUnmount(() => {
    visible.value = false
  })
  watch(
    hashKey,
    () => {
      requestedKey = ''
      ensureVisibleBlobs()
    },
  )

  const urls = computed(() => {
    // 依赖 remoteBlobCount：远程端取回 blob 后触发重算
    void remoteBlobCount.value
    return imageSrcsOf(images(), blobsDir.value, allowRemote)
  })

  /** 大图预览（AppImageViewer）：previewIndex = 多图时点击的那张 */
  const previewOpen = ref(false)
  const previewIndex = ref(0)
  const previewTrigger = shallowRef<HTMLElement | null>(null)
  function openImagePreview(index: number, trigger: EventTarget | null): void {
    if (!(trigger instanceof HTMLElement)) return
    previewIndex.value = index
    previewTrigger.value = trigger
    previewOpen.value = true
  }

  return { urls, previewOpen, previewIndex, previewTrigger, openImagePreview }
}
