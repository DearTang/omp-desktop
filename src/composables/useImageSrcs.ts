/**
 * 会话内图片的挂载引导 + 放大预览态（消息图片与工具结果图片共用）。
 *
 * `image-src.ts` 只解决了 URL 解析这一段；配套的三件事——blob 目录异步引导、
 * 解析后的 URL 列表、大图预览的开关与索引——此前在 MessageRow 与 ToolCard 里
 * 各抄了一份（内容逐字相同），注定会漂移。这里合并为单一实现。
 */
import { computed, onMounted, ref, type ComputedRef } from 'vue'
import { cachedBlobsDir, ensureBlobsDir, imageSrcsOf } from '@/services/omp/image-src'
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
  previewOpen: ReturnType<typeof ref<boolean>>
  previewIndex: ReturnType<typeof ref<number>>
  openImagePreview: (index: number) => void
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
  onMounted(() => {
    if (!blobsDir.value) {
      void ensureBlobsDir().then((dir) => {
        blobsDir.value = dir
      })
    }
  })

  const urls = computed(() => imageSrcsOf(images(), blobsDir.value, allowRemote))

  /** 大图预览（AppImageViewer）：previewIndex = 多图时点击的那张 */
  const previewOpen = ref(false)
  const previewIndex = ref(0)
  function openImagePreview(index: number): void {
    previewIndex.value = index
    previewOpen.value = true
  }

  return { urls, previewOpen, previewIndex, openImagePreview }
}
