import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue'
import { toast } from '@/components/MyUI'
import { isTauriRuntime } from '@/api/omp/bridge'
import type ComposerBar from './ComposerBar.vue'
import type { useComposerExtras } from './composer-extras'

interface DropOptions {
  composerRef: Ref<InstanceType<typeof ComposerBar> | null>
  extras: ReturnType<typeof useComposerExtras>
  currentProjectRemote: Ref<boolean>
  t: ReturnType<typeof import('@/composables/useLocale').useLocale>['t']
}

/** 工作台文件拖入：图片进多模态通道，其余进附件清单。 */
export function useWorkbenchDrop(options: DropOptions) {
  const { composerRef, extras, currentProjectRemote, t } = options
  const dragOver = ref(false)
  let unlistenDragDrop: (() => void) | null = null

  async function addDroppedPaths(paths: string[]): Promise<void> {
    if (currentProjectRemote.value) {
      toast(t('omp.remoteDev.attachmentsLocalOnly'), { type: 'info' })
      return
    }
    const composer = composerRef.value
    const added = composer
      ? await composer.addDroppedPathsSplit(paths)
      : await extras.addDroppedPathsSplit(paths)
    if (added.images > 0) toast(t('omp.imageAttached', { n: added.images }), { type: 'success' })
    if (added.files > 0) toast(t('omp.attachmentsAdded', { n: added.files }), { type: 'success' })
  }

  function onHtmlDragOver(event: DragEvent): void {
    if (isTauriRuntime()) return
    event.preventDefault()
    dragOver.value = true
  }

  async function onHtmlDrop(event: DragEvent): Promise<void> {
    if (isTauriRuntime()) return
    event.preventDefault()
    dragOver.value = false
    if (currentProjectRemote.value) {
      toast(t('omp.remoteDev.attachmentsLocalOnly'), { type: 'info' })
      return
    }
    const files = Array.from(event.dataTransfer?.files ?? []).filter((file) => file.type.startsWith('image/'))
    const added = await extras.addImageFiles(files)
    if (added > 0) toast(t('omp.imageAttached', { n: added }), { type: 'success' })
  }

  onMounted(() => {
    if (!isTauriRuntime()) return
    void import('@tauri-apps/api/webview')
      .then(({ getCurrentWebview }) =>
        getCurrentWebview().onDragDropEvent((event) => {
          const payload = event.payload
          if (payload.type === 'enter' || payload.type === 'over') dragOver.value = true
          else if (payload.type === 'leave') dragOver.value = false
          else if (payload.type === 'drop') {
            dragOver.value = false
            if (payload.paths.length) void addDroppedPaths(payload.paths)
          }
        }),
      )
      .then((unlisten) => {
        unlistenDragDrop = unlisten
      })
      .catch(() => {
        // 拖拽事件不可用（低版本运行时）：静默降级
      })
  })

  onBeforeUnmount(() => {
    unlistenDragDrop?.()
    unlistenDragDrop = null
  })

  return { dragOver, onHtmlDragOver, onHtmlDrop }
}
