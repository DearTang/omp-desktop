<script setup lang="ts">
/**
 * diff 行评论：选区 → 评论弹窗 → 填入工作台输入框。
 * 只产出评审提示，不修改文件、不自动发送。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyTextArea } from '@/components/MyUI'
import { buildDiffCommentPrompt } from '@/services/omp/diff-comment'
import {
  createReviewComment,
  deleteReviewComment,
  saveReviewComment,
  type ReviewComment,
} from '@/services/omp/review-comments'
import { INSERT_DRAFT_EVENT, type DraftDropPayload } from './use-text-drag'

const props = defineProps<{
  path: string
  startLine: number
  endLine: number
  text: string
  workspace?: string
  section?: string
  diffText?: string
  existing?: ReviewComment | null
}>()
const emit = defineEmits<{ close: []; 'comment-applied': []; saved: [comment: ReviewComment]; deleted: [] }>()

const { t } = useLocale()
const comment = ref(props.existing?.comment ?? '')
const error = ref('')
const canApply = computed(() => !!comment.value.trim())

function save(): ReviewComment | null | undefined {
  if (!props.existing && !props.workspace) return undefined
  error.value = ''
  const section = props.existing?.section ?? props.section ?? 'unstaged'
  const input = {
    path: props.path,
    section,
    startLine: props.startLine,
    endLine: props.endLine,
    text: props.text,
    comment: comment.value,
    // 编辑旧评论时保留它当初的 diff 基线：只改意见不能让过期评论重新变成「当前」。
    ...(props.existing || props.diffText === undefined ? {} : { diffText: props.diffText }),
  }
  try {
    const saved = props.existing
      ? saveReviewComment({ ...props.existing, ...input })
      : createReviewComment({ workspace: props.workspace ?? '', ...input })
    emit('saved', saved)
    return saved
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason)
    return null
  }
}

function apply(): void {
  if (!canApply.value) return
  const saved = save()
  if (saved === null) return
  const prompt = buildDiffCommentPrompt({
    path: props.path,
    startLine: props.startLine,
    endLine: props.endLine,
    text: props.text,
    comment: comment.value,
  })
  if (!prompt) return
  const payload: DraftDropPayload = { path: prompt, rawText: true }
  window.dispatchEvent(new CustomEvent(INSERT_DRAFT_EVENT, { detail: payload }))
  emit('comment-applied')
  emit('close')
}

function remove(): void {
  if (!props.existing || !props.workspace) return
  try {
    deleteReviewComment(props.workspace, props.existing.id)
    emit('deleted')
    emit('close')
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason)
  }
}
</script>

<template>
  <MyDialog
    :model-value="true"
    :title="t('omp.diffCommentTitle')"
    size="md"
    body-scroll
    dismissable
    @update:model-value="emit('close')"
  >
    <p class="diff-comment-range">{{ path }} · {{ startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}` }}</p>
    <p v-if="existing?.stale" class="diff-comment-stale" role="status">{{ t('omp.reviewCommentStale') }}</p>
    <pre v-if="text" class="diff-comment-excerpt">{{ text }}</pre>
    <MyTextArea
      v-model="comment"
      class="diff-comment-textarea"
      :rows="5"
      :aria-label="t('omp.diffCommentPlaceholder')"
      :placeholder="t('omp.diffCommentPlaceholder')"
      @keydown.ctrl.enter.prevent="apply"
      @keydown.meta.enter.prevent="apply"
    />
    <p v-if="error" class="diff-comment-stale" role="alert">{{ error }}</p>
    <template #footer>
      <MyButton v-if="existing" variant="ghost-danger" @click="remove">{{ t('omp.reviewCommentDelete') }}</MyButton>
      <MyButton variant="secondary" @click="emit('close')">{{ t('common.cancel') }}</MyButton>
      <MyButton variant="primary" :disabled="!canApply" @click="apply">{{ t('omp.diffCommentApply') }}</MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.diff-comment-range {
  margin: 0 0 $space-2;
  color: var(--text-secondary);
  font: $fs-xs var(--font-mono);
  overflow-wrap: anywhere;
}
.diff-comment-stale {
  margin: 0 0 $space-2;
  color: var(--warning);
  font-size: $fs-xs;
}
.diff-comment-excerpt {
  margin: 0 0 $space-3;
  padding: $space-2;
  max-height: 160px;
  overflow: auto;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font: $fs-xs var(--font-mono);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
