<script setup lang="ts">
/**
 * 待提交队列项的编辑对话框。
 *
 * 为什么要有独立对话框（原先是队列行内编辑）：
 * - 行内输入框在窄队列面板里只有一两行高，改长文本几乎没法看；
 * - 图片与附件**只能看不能删**——用户想去掉一张误附的图只能重发一条消息；
 * - 队列项的 images / attachments 快照本来就存在队列项里（入队后输入框已清空），
 *   数据一直都在，缺的只是编辑 UI。
 *
 * 与主输入框的关系：**不共用 extras**。extras 里挂的是「下一条消息」的附件，
 * 拿来改队列项会把两者的附件混在一起。这里只读队列项自己的快照，
 * 改动经 replaceAttachments 写回，正文载荷由调用方用 buildMessage 重建。
 *
 * 添加与删除走同一条判定口径（isImagePath）：按扩展名分流，图片进图片通道，
 * 其余文件进附件通道 —— 与主输入栏拖入 / 选文件同一套规则，避免「从对话框选的
 * 图片变成一行路径文本」而模型收不到图像。
 */
import { ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyIcon, toast } from '@/components/MyUI'
import { pickFiles, readImageFile } from '@/api/omp/commands'
import { isImagePath, nextImageId } from './composer-extras'
import type { QueuedMessage } from '@/stores/modules/omp-queue'

const props = defineProps<{
  open: boolean
  /** 正在编辑的队列项；open 为 true 时必须存在 */
  item: QueuedMessage | null
  /** 正文（不含模式指令与附件清单），由调用方托管并在保存时读回 */
  body: string
}>()
const emit = defineEmits<{
  'update:open': [open: boolean]
  /** 保存：调用方负责重建载荷并写回 store */
  save: [payload: { text: string; images: QueuedMessage['images']; attachments: string[] }]
}>()

const { t } = useLocale()

/** 编辑副本：取消时原样丢弃，不回写 store */
const draftText = ref('')
const draftImages = ref<QueuedMessage['images']>([])
const draftAttachments = ref<string[]>([])

watch(
  () => [props.open, props.item?.id] as const,
  ([open]) => {
    if (!open || !props.item) return
    draftText.value = props.body
    draftImages.value = [...props.item.images]
    draftAttachments.value = [...props.item.attachments]
  },
  { immediate: true },
)

function removeImage(index: number): void {
  draftImages.value.splice(index, 1)
}

function removeAttachment(index: number): void {
  draftAttachments.value.splice(index, 1)
}

/** 选择文件进行中：防重复点击把同一个文件加两遍 */
const adding = ref(false)

/**
 * 添加附件 / 图片。
 *
 * 与主输入栏 `addDroppedPathsSplit` 同一套分流：按扩展名判图片，图片读成 base64
 * 进 images 通道（随 RPC 多模态下发），其余按路径进附件通道（omp 自行读取）。
 * 附件按路径去重（同一文件选两次只留一份）。
 */
async function addAttachments(): Promise<void> {
  if (adding.value) return
  adding.value = true
  try {
    const picked = await pickFiles(t('omp.attachFiles'))
    for (const raw of picked) {
      const path = raw.trim()
      if (!path) continue
      if (isImagePath(path)) {
        try {
          const { data, mimeType } = await readImageFile(path)
          draftImages.value.push({
            id: nextImageId(),
            name: baseName(path),
            mimeType,
            data,
            preview: `data:${mimeType};base64,${data}`,
          })
        } catch (error) {
          toast(t('common.actionFailed', { reason: error instanceof Error ? error.message : String(error) }), {
            type: 'error',
          })
        }
      } else if (!draftAttachments.value.includes(path)) {
        draftAttachments.value.push(path)
      }
    }
  } finally {
    adding.value = false
  }
}

function save(): void {
  const text = draftText.value.trim()
  // 空正文直接关闭：删消息有独立的 × 按钮，空条目留在队列里只会误导
  if (!text) {
    emit('update:open', false)
    return
  }
  emit('save', {
    text,
    images: [...draftImages.value],
    attachments: [...draftAttachments.value],
  })
  emit('update:open', false)
}

/** 文件名（路径末段）：对话框空间有限，只给名字不给全路径（悬停给全路径） */
function baseName(path: string): string {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] || path
}
</script>

<template>
  <MyDialog
    :model-value="props.open"
    :title="t('omp.queueEditTitle')"
    width="min(620px, calc(100vw - 48px))"
    :dismissable="false"
    @update:model-value="emit('update:open', $event)"
  >
    <div class="qe-body">
      <textarea
        v-model="draftText"
        class="qe-text"
        rows="9"
        :placeholder="t('omp.queueEditPlaceholder')"
        :aria-label="t('omp.queueEditTitle')"
      />

      <!-- 添加附件：图片按扩展名走多模态通道，其余按路径进附件通道（同输入栏）。
           图标用 Plus 而不是 Paperclip：与主输入栏的附件按钮保持一致（Paperclip
           在 v1.48.3 起已进图标表，不再回退成 Unknown，此处纯为同屏一致性）。 -->
      <div class="qe-actions">
        <MyButton variant="secondary" size="small" :loading="adding" @click="addAttachments">
          <MyIcon name="Plus" :size="13" decorative />
          <span>{{ t('omp.attachFiles') }}</span>
        </MyButton>
      </div>

      <!-- 图片：可逐张删除（原先只能看，删不掉） -->
      <section v-if="draftImages.length > 0" class="qe-section">
        <h4 class="qe-title">{{ t('omp.queueImages', { n: draftImages.length }) }}</h4>
        <ul class="qe-image-grid">
          <li v-for="(image, index) in draftImages" :key="image.id || index" class="qe-image">
            <img :src="image.preview || `data:${image.mimeType};base64,${image.data}`" :alt="image.name || t('omp.toolImageAlt', { n: index + 1 })" />
            <button
              type="button"
              class="qe-image-remove"
              :aria-label="t('common.delete')"
              :title="t('common.delete')"
              @click="removeImage(index)"
            >
              <MyIcon name="Close" />
            </button>
          </li>
        </ul>
      </section>

      <!-- 附件：按路径列出，可逐条删除 -->
      <section v-if="draftAttachments.length > 0" class="qe-section">
        <h4 class="qe-title">{{ t('omp.queueFiles', { n: draftAttachments.length }) }}</h4>
        <ul class="qe-attach-list">
          <li v-for="(path, index) in draftAttachments" :key="path" class="qe-attach">
            <MyIcon name="Document" class="qe-attach-icon" />
            <span class="qe-attach-name" :title="path">{{ baseName(path) }}</span>
            <button
              type="button"
              class="qe-attach-remove"
              :aria-label="t('common.delete')"
              :title="t('common.delete')"
              @click="removeAttachment(index)"
            >
              <MyIcon name="Close" />
            </button>
          </li>
        </ul>
      </section>
    </div>

    <template #footer>
      <MyButton variant="secondary" @click="emit('update:open', false)">
        {{ t('common.cancel') }}
      </MyButton>
      <MyButton variant="primary" :disabled="!draftText.trim()" @click="save">{{ t('common.save') }}</MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.qe-body {
  display: flex;
  flex-direction: column;
  gap: $space-3;
  min-height: 0;
}

.qe-text {
  width: 100%;
  min-height: 180px;
  padding: $space-2;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-surface);
  color: var(--text-primary);
  font-family: inherit;
  font-size: $fs-md;
  line-height: 1.6;
  resize: vertical;

  &:focus {
    outline: 2px solid var(--accent);
    outline-offset: -1px;
  }
}

.qe-actions {
  display: flex;
  gap: $space-2;
}

.qe-section {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.qe-title {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.qe-image-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(72px, 1fr));
  gap: $space-2;
  margin: 0;
  padding: 0;
  list-style: none;
}

.qe-image {
  position: relative;
  aspect-ratio: 1;
  border-radius: $radius-sm;
  overflow: hidden;
  background: var(--bg-elevated);

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
}

.qe-image-remove {
  position: absolute;
  top: 2px;
  right: 2px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border: none;
  border-radius: $radius-sm;
  background: rgb(0 0 0 / 55%);
  color: #fff;
  cursor: pointer;

  &:hover {
    background: var(--danger);
  }
}

.qe-attach-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.qe-attach {
  display: flex;
  align-items: center;
  gap: $space-1;
  padding: 3px 6px;
  border-radius: $radius-sm;
  background: var(--bg-elevated);
}

.qe-attach-icon {
  flex-shrink: 0;
  color: var(--text-tertiary);
}

.qe-attach-name {
  flex: 1;
  min-width: 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.qe-attach-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    background: var(--danger);
    color: #fff;
  }
}
</style>