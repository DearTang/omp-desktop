<script setup lang="ts">
import { onBeforeUnmount, shallowRef, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon, MyRawOutput, toast, type MyRawOutputOverflowPayload } from '@/components/MyUI'
import { openInApp, saveTranscriptOutput, type SavedTranscriptOutput } from '@/api/omp/commands'
import { formatFileSize } from '@/utils/format'

defineOptions({ name: 'TranscriptRawOutput' })

const props = withDefaults(
  defineProps<{
    text: string
    label: string
    /** Rust 生成文件名时使用的稳定标识（工具名 + 参数/输出）。 */
    fileStem: string
    /** 工具仍在输出时等完成再落盘，避免流式分片生成几十个文件。 */
    streaming?: boolean
    /**
     * 调用方要求默认折叠（不论长度）。
     *
     * 长度阈值管的是「大到必须落盘」，而读文件 / 搜索的输出哪怕只有二十行
     * 也是原料——摊开它用户看到的仍是一屏无关的行号正文。对齐 ZCode 的
     * 「读类工具只给摘要」：由调用方按工具语义决定，与长度无关。
     */
    defaultCollapsed?: boolean
  }>(),
  { streaming: false, defaultCollapsed: false },
)

const { t } = useLocale()

/** 超过任一阈值即自动落盘；字节阈值兜住压缩成单行的巨大 JSON。 */
const LONG_OUTPUT_LINES = 24
const LONG_OUTPUT_BYTES = 4000
const DIFF_DOM_LIMIT_BYTES = 64 * 1024

function isDiffText(text: string): boolean {
  return /(^|\n)@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(text) && /^[+-]/m.test(text)
}

/** 编辑类工具超限 diff 保留逐行增删标记；只有极大的 diff 为避免海量 DOM 回落文件卡。 */
const fileOutput = shallowRef(false)
const savedFile = shallowRef<SavedTranscriptOutput | null>(null)
const saving = shallowRef(false)
const saveFailed = shallowRef(false)
/**
 * 落盘失败后的回退态：原文仍在，但默认折叠（用户点开才铺开）。
 *
 * 不折叠的话几百行原文直接糊在消息流里——落盘失败本身就是「正文太大」的
 * 信号，展开与否交给用户。
 */
const failedFallback = shallowRef(false)
const renderedText = shallowRef('')
const overflow = shallowRef<MyRawOutputOverflowPayload | null>(null)

let saveVersion = 0
let mounted = true

function handleOverflow(payload: MyRawOutputOverflowPayload): void {
  // 流式期间不落盘（等停止后再识别）：流式分片会生成几十个文件。
  //
  // **素材输出（defaultCollapsed）同样要落盘**：读类工具的输出哪怕只有几十行，
  // 全量摊开也是一屏无关正文；但超长的那部分必须进文件，否则 DOM 里挂着几百行
  // 原文。折叠只是默认展开与否，落盘与否看长度。
  if (props.streaming) return
  overflow.value = payload
  renderedText.value = payload.text
  if (payload.byteCount > DIFF_DOM_LIMIT_BYTES || !isDiffText(payload.text)) {
    void persistOutput(payload)
  }
}

async function persistOutput({ text, byteCount }: MyRawOutputOverflowPayload): Promise<void> {
  const version = ++saveVersion
  savedFile.value = null
  saving.value = false

  // 64 KiB 内的 diff 留在正文里，保留增删语义；其余超长输出仍由 Rust 落盘。
  if (byteCount <= DIFF_DOM_LIMIT_BYTES && isDiffText(text)) return
  fileOutput.value = true
  saving.value = true
  try {
    const file = await saveTranscriptOutput(props.fileStem, text)
    if (mounted && version === saveVersion) savedFile.value = file
  } catch {
    if (mounted && version === saveVersion) {
      saveFailed.value = true
      // 落盘失败 → 回退到原文（不是文件卡）：内容还在，只是没写成文件。
      // 不回退的话用户只看到一句「保存失败」，正文整个消失。
      fileOutput.value = false
      failedFallback.value = true
      renderedText.value = text
    }
  } finally {
    if (mounted && version === saveVersion) saving.value = false
  }
}

watch(
  () => [props.text, props.streaming],
  () => {
    if (fileOutput.value) saveVersion += 1
    fileOutput.value = false
    savedFile.value = null
    saving.value = false
    saveFailed.value = false
    failedFallback.value = false
    overflow.value = null
    renderedText.value = ''
  },
)

onBeforeUnmount(() => {
  mounted = false
  saveVersion += 1
})

async function copy(value: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value)
    toast(t('message.copyOk'), { type: 'success' })
  } catch {
    toast(t('message.copyFail'), { type: 'warning' })
  }
}

async function openOutputFolder(): Promise<void> {
  const folder = savedFile.value?.folder
  if (!folder) return
  try {
    await openInApp('explorer', folder)
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.openFailed'), { type: 'warning' })
  }
}
</script>

<template>
  <section class="raw-output" :class="{ 'is-long': fileOutput }">
    <MyRawOutput
      v-if="!fileOutput || !savedFile"
      :text="fileOutput || failedFallback ? renderedText : props.text"
      :label="props.label"
      :default-collapsed="props.defaultCollapsed || fileOutput || failedFallback"
      :max-lines="LONG_OUTPUT_LINES"
      :max-bytes="LONG_OUTPUT_BYTES"
      :streaming="props.streaming || (fileOutput && !saveFailed)"
      :diff="props.defaultCollapsed ? false : 'auto'"
      :max-height="fileOutput || props.defaultCollapsed || failedFallback ? 320 : 480"
      :copyable="false"
      :line-limit="Number.MAX_SAFE_INTEGER"
      @overflow="handleOverflow"
    />

    <!-- 流式期间的工具还没结束：落盘要等结束（否则每次分片都生成一个文件），
         这里明确告诉用户「等工具完成」，别让他以为输出到此为止。 -->
    <div v-if="props.streaming" class="raw-output-state" aria-live="polite">
      <MyIcon name="Document" class="raw-output-state-icon" />
      <span>{{ t('omp.rawOutputPending') }}</span>
    </div>

    <template v-if="fileOutput">
      <div v-if="saving" class="raw-output-state" aria-live="polite">
        <MyIcon name="Document" class="raw-output-state-icon" />
        <span>{{ t('omp.rawOutputSaving') }}</span>
      </div>
      <div v-else-if="savedFile" class="raw-output-file">
        <MyIcon name="Document" class="raw-output-file-icon" />
        <div class="raw-output-file-main">
          <div class="raw-output-path" :title="savedFile.path">{{ savedFile.path }}</div>
          <div class="raw-output-meta">
            {{ t('omp.rawOutputLines', { n: savedFile.lines }) }} · {{ formatFileSize(savedFile.bytes) }} ·
            {{ savedFile.format.toUpperCase() }}
          </div>
        </div>
        <div class="raw-output-file-actions">
          <button type="button" class="raw-output-action" @click.stop="copy(savedFile.path)">
            <MyIcon name="CopyDocument" class="raw-output-action-icon" />
            <span>{{ t('omp.copyRawOutputPath') }}</span>
          </button>
          <button type="button" class="raw-output-action" @click.stop="openOutputFolder">
            <MyIcon name="FolderOpened" class="raw-output-action-icon" />
            <span>{{ t('omp.openRawOutputFolder') }}</span>
          </button>
        </div>
      </div>
      <button
        v-if="!props.streaming && !saving && !savedFile"
        type="button"
        class="raw-output-action raw-output-reveal"
        @click.stop="copy(props.text)"
      >
        <MyIcon name="CopyDocument" class="raw-output-action-icon" />
        <span>{{ t('omp.copyRawOutput') }}</span>
      </button>
    </template>
    <template v-else>
      <!-- 落盘失败：正文回退为原文（MyRawOutput），并说明没写成文件 -->
      <div v-if="saveFailed" class="raw-output-failed" aria-live="polite">
        {{ t('omp.rawOutputSaveFailed') }}
      </div>
      <button
        type="button"
        class="raw-output-action raw-output-reveal"
        :aria-label="t('omp.copyRawOutput')"
        :title="t('omp.copyRawOutput')"
        @click.stop="copy(props.text)"
      >
        <MyIcon name="CopyDocument" class="raw-output-action-icon" />
        <span>{{ t('omp.copyRawOutput') }}</span>
      </button>
    </template>
  </section>
</template>

<style scoped lang="scss">
.raw-output {
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-elevated);

  & + & {
    margin-top: $space-2;
  }
}

.raw-output-action {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin: $space-1 $space-2 $space-2;
  padding: 2px 5px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  font-size: 10px;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    color: var(--text-primary);
    background: var(--bg-elevated);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.raw-output-action-icon,
.raw-output-state-icon,
.raw-output-file-icon {
  font-size: 12px;
}

.raw-output-file-actions .raw-output-action {
  margin: 0;
}

.raw-output-state {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-height: 48px;
  padding: $space-2 $space-3;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.raw-output-file {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-height: 64px;
  padding: $space-2 $space-3;
}

.raw-output-file-icon {
  flex-shrink: 0;
  font-size: 18px;
  color: var(--accent);
}

.raw-output-file-main {
  flex: 1;
  min-width: 0;
}

.raw-output-path {
  overflow: hidden;
  color: var(--text-secondary);
  font-family: $font-mono;
  font-size: $fs-xs;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.raw-output-meta {
  margin-top: 3px;
  font-family: $font-mono;
  font-size: 10px;
  color: var(--text-disabled);
}

.raw-output-file-actions {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 2px;
}

.raw-output-failed {
  padding: $space-2 $space-3 0;
  font-size: $fs-xs;
  color: var(--warning);
}
</style>
