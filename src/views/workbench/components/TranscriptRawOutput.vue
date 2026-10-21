<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon, toast } from '@/components/MyUI'
import { openInApp, saveTranscriptOutput, type SavedTranscriptOutput } from '@/api/omp/commands'
import { formatFileSize } from '@/utils/format'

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

const lineCount = computed(() => (props.text ? props.text.split(/\r\n|\r|\n/).length : 0))
const byteCount = computed(() => new TextEncoder().encode(props.text).length)
/** unified diff 识别：至少一个 hunk 头，且存在 +/- 内容行（编辑类工具输出的常态）。
 *  素材输出（读类工具的 default-collapsed 正文）不认：read 读 .patch/.diff 文件时
 *  内容本身含 hunk 与 +/- 行，误判会把整段文件内容按增删着色且永不落盘。 */
const DIFF_HUNK_RE = /(^|\n)@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/
const isDiff = computed(
  () => props.defaultCollapsed !== true && DIFF_HUNK_RE.test(props.text) && /^[+-]/m.test(props.text),
)

/**
 * 超长即落盘。**diff 除外**（超限的 diff 除外，见下限）：落盘成功后正文换成文件卡，
 * 着色与逐行增删标记就都看不到了——而编辑类工具的 diff 恰恰经常超过 24 行。diff 改用
 * `.is-fallback` 的 320px 滚动上限控制高度，DOM 大小与「落盘失败回退」
 * 同一档，视觉边界仍然受控。但 DOM 终究全量：超过 DIFF_DOM_LIMIT_BYTES 的
 * diff（误把整仓 `git diff` 塞进输出那种）回落旧路径落盘出文件卡，别同步建
 * 几十万 span 卡死主线程（ocr 第三轮审计）。
 */
const DIFF_DOM_LIMIT_BYTES = 64 * 1024
const isLong = computed(
  () =>
    (!isDiff.value || byteCount.value > DIFF_DOM_LIMIT_BYTES) &&
    (lineCount.value > LONG_OUTPUT_LINES || byteCount.value > LONG_OUTPUT_BYTES),
)

/**
 * diff 行着色：+/−/hunk/文件头四类，正文其余行原色（对齐 opencode/ZCode 的 diff 呈现）。
 *
 * 文件头只认前四行：`diff --git a/x b/x` / `index` / `--- a/x` / `+++ b/x`。
 * 上限取 4 是因为 git 形态头三行是 `diff --git`/`index`/`mode` 前缀，`+++` 落在
 * 第 2~4 行——只认前两行会把 `+++ b/x` 染成新增绿（ocr 第三轮审计）。按前缀
 * 无限判定则可能把正文里以 `+++`/`---` 开头的内容行错标成文件头（弱化色）。
 */
const diffLines = computed(() =>
  props.text.split(/\r?\n/).map((text, index) => ({
    text,
    cls:
      index < 4 && (text.startsWith('+++') || text.startsWith('---'))
        ? 'd-file'
        : text.startsWith('@@')
          ? 'd-hunk'
          : text.startsWith('+')
            ? 'd-add'
            : text.startsWith('-')
              ? 'd-del'
              : '',
  })),
)

/**
 * 正文折叠态。两种来源合并到这里，模板只认一个：
 * - 调用方按工具语义要求（读类工具的素材输出）；
 * - 落盘失败时的超长回退（失败路径要先看结论再翻全文）。
 * 用户手动点过之后就交给他自己，不再被这两种来源推回去。
 */
const bodyCollapsed = ref(props.defaultCollapsed === true)
const userToggledBody = ref(false)
const savedFile = shallowRef<SavedTranscriptOutput | null>(null)
const saving = shallowRef(false)
const saveFailed = shallowRef(false)

/**
 * 正文是否处于「可展开 / 可折回」的状态：只在该真有正文可展开时给按钮。
 *
 * 必须与 `<pre>` 自己的渲染条件一致（`!isLong || saveFailed`）：长输出落盘成功后
 * pre 根本不渲染（只给文件路径），此时再出「展开全部 N 行」按钮，点下去只是把
 * 按钮换成「收起」而没有任何内容可展开——死按钮。
 */
const canShowBody = computed(
  () => (props.defaultCollapsed === true || saveFailed.value) && (!isLong.value || saveFailed.value),
)

watch(
  [() => props.defaultCollapsed, () => props.text],
  () => {
    if (userToggledBody.value) return
    bodyCollapsed.value = props.defaultCollapsed === true
  },
)

// 落盘失败发生在挂载之后（落盘是异步的），那一刻才该把超长回退折起来
watch(saveFailed, (failed) => {
  if (!failed || userToggledBody.value) return
  bodyCollapsed.value = true
})
let saveVersion = 0
let mounted = true

async function persistLongOutput(): Promise<void> {
  const version = ++saveVersion
  savedFile.value = null
  saveFailed.value = false
  if (!isLong.value || props.streaming || !props.text) return

  saving.value = true
  try {
    const file = await saveTranscriptOutput(props.fileStem, props.text)
    if (mounted && version === saveVersion) savedFile.value = file
  } catch {
    if (mounted && version === saveVersion) saveFailed.value = true
  } finally {
    if (mounted && version === saveVersion) saving.value = false
  }
}

watch(
  [() => props.text, () => props.streaming],
  () => void persistLongOutput(),
  { immediate: true },
)

onBeforeUnmount(() => {
  mounted = false
  saveVersion += 1
})

/** 展开正文：标记用户已介入，此后不再被 defaultCollapsed / 落盘失败推回去 */
function expandBody(): void {
  userToggledBody.value = true
  bodyCollapsed.value = false
}

/** 折回正文：同样标记用户已介入 */
function collapseBody(): void {
  userToggledBody.value = true
  bodyCollapsed.value = true
}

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
  <div class="raw-output" :class="{ 'is-long': isLong }">
    <div class="raw-output-toolbar">
      <span class="raw-output-label">{{ props.label }}</span>
      <span v-if="isLong || isDiff" class="raw-output-count">{{ t('omp.rawOutputLines', { n: lineCount }) }}</span>
      <button
        v-if="!isLong || saveFailed || isDiff"
        type="button"
        class="raw-output-action"
        :aria-label="t('omp.copyRawOutput')"
        :title="t('omp.copyRawOutput')"
        @click.stop="copy(props.text)"
      >
        <MyIcon name="CopyDocument" class="raw-output-action-icon" />
        <span>{{ t('omp.copyRawOutput') }}</span>
      </button>
    </div>

    <div v-if="isLong && props.streaming" class="raw-output-state" aria-live="polite">
      <MyIcon name="Document" class="raw-output-state-icon" />
      <span>{{ t('omp.rawOutputPending') }}</span>
    </div>
    <div v-else-if="isLong && saving" class="raw-output-state" aria-live="polite">
      <MyIcon name="Document" class="raw-output-state-icon" />
      <span>{{ t('omp.rawOutputSaving') }}</span>
    </div>
    <div v-else-if="isLong && savedFile" class="raw-output-file">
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
    <div v-else-if="isLong && saveFailed" class="raw-output-failed" aria-live="polite">
      {{ t('omp.rawOutputSaveFailed') }}
    </div>

    <!-- 正文：落盘路径给出文件卡；否则渲染原文。
         两处折叠口径合并成一个 bodyCollapsed：
         - 落盘失败 + 超长 → 折叠（失败路径要先看结论再翻全文）
         - 调用方要求 defaultCollapsed（读类工具的素材输出）→ 无论长短都折叠
         折叠态正文整棵不建：几百行 HTML 的解析与建树不该在收起时照付。

         diff 着色与普通正文共用这一棵树（只靠 class 区分）：再开一个
         `&& isDiff` 的 v-if 会让两者互斥，改一处漏一处。 -->
    <pre
      v-if="!isLong || saveFailed"
      class="raw-output-body"
      :class="{ 'is-fallback': isLong || isDiff, 'is-hidden': bodyCollapsed, 'is-diff': isDiff }"
      :tabindex="isLong ? 0 : undefined"
      :aria-label="props.label"
    ><template v-if="isDiff"><span v-for="(line, index) in diffLines" :key="index" :class="line.cls">{{ line.text }}</span>{{ '\n' }}</template><template v-else>{{ props.text }}</template></pre>
    <button
      v-if="canShowBody && bodyCollapsed"
      type="button"
      class="raw-output-action raw-output-reveal"
      :aria-expanded="false"
      @click.stop="expandBody"
    >
      <MyIcon name="ArrowDown" class="raw-output-action-icon" />
      <span>{{ t('omp.rawOutputShowAll', { n: lineCount }) }}</span>
    </button>
    <!-- 展开态给折回入口：素材输出可能几百行，展开后没有抓手就回不去 -->
    <button
      v-if="canShowBody && !bodyCollapsed"
      type="button"
      class="raw-output-action raw-output-reveal"
      :aria-expanded="true"
      @click.stop="collapseBody"
    >
      <MyIcon name="ArrowUp" class="raw-output-action-icon" />
      <span>{{ t('omp.rawOutputCollapse') }}</span>
    </button>
  </div>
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

.raw-output-toolbar {
  display: flex;
  align-items: center;
  min-height: 30px;
  padding: 2px 4px 2px $space-2;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}

.raw-output-label {
  font-size: 10px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-disabled);
}

.raw-output-count {
  margin-left: auto;
  font-family: $font-mono;
  font-size: 10px;
  color: var(--text-disabled);
}

.raw-output-action {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin-left: $space-2;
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

.raw-output-body {
  margin: 0;
  padding: $space-2;
  font-family: $font-mono;
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-secondary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.raw-output-body.is-fallback {
  max-height: 320px;
  overflow: auto;
  scrollbar-gutter: stable;
}

/* 折叠态：连高度都不占，正文整棵不建（与 MarkdownCodeBlock 的收起态同口径） */
.raw-output-body.is-hidden {
  display: none;
}

/* diff 着色：增绿删红、hunk 头强调、文件头弱化（编辑类输出一眼分清改了什么） */
.raw-output-body.is-diff .d-add {
  color: var(--success);
}

.raw-output-body.is-diff .d-del {
  color: var(--danger);
}

.raw-output-body.is-diff .d-hunk {
  color: var(--accent);
  font-weight: 600;
}

.raw-output-body.is-diff .d-file {
  color: var(--text-tertiary);
}

.raw-output-reveal {
  margin: $space-1 $space-2 $space-2;
}
</style>
