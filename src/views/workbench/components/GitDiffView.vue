<script setup lang="ts">
import { computed } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyResultState, MySpinner } from '@/components/MyUI'
import type { GitDiffResult } from '@/api/omp/types'

/**
 * 单文件 unified diff 渲染。
 *
 * 只做行级着色（+/-/@@/元信息），不做语法高亮：ZCode 那套 diff 基础设施
 * （MultiFileDiff + worker 池 + shiki）约 900 行，且历史上因为 shiki-js 的正则
 * 把 V8 code cage 撑满导致 renderer OOM。纯行着色零依赖、零 worker，
 * 对「看清改了什么」这个诉求已经够用。
 */
const props = defineProps<{
  loading: boolean
  diff: GitDiffResult | null
  error: string
}>()
const { t } = useLocale()

type DiffLineKind = 'meta' | 'hunk' | 'add' | 'del' | 'ctx'

interface DiffLine {
  kind: DiffLineKind
  text: string
  /** 旧行号 / 新行号，用于左侧留白 */
  oldNo: number | null
  newNo: number | null
}

const lines = computed<DiffLine[]>(() => {
  const patch = props.diff?.patch
  if (!patch) return []
  const out: DiffLine[] = []
  let oldNo = 0
  let newNo = 0
  for (const raw of patch.split('\n')) {
    if (raw.startsWith('diff --git') || raw.startsWith('index ') || raw.startsWith('--- ') || raw.startsWith('+++ ')) {
      out.push({ kind: 'meta', text: raw, oldNo: null, newNo: null })
      continue
    }
    if (raw.startsWith('@@')) {
      // @@ -old[,count] +new[,count] @@ 头部同时给出两侧起始行号。
      // 原来只解析 - 侧、把旧起始行直接赋给新侧，于是任何「上方有过插入」的 hunk
      // 右侧行号全部错位——而对着 diff 核行号正是这个面板的主要用途。
      const match = /^@@\s*-\d+(?:,\d+)?\s*\+(\d+)/.exec(raw)
      const oldMatch = /^@@\s*-(\d+)/.exec(raw)
      oldNo = oldMatch ? Number(oldMatch[1]) : 0
      newNo = match ? Number(match[1]) : oldNo
      out.push({ kind: 'hunk', text: raw, oldNo: null, newNo: null })
      continue
    }
    if (raw.startsWith('+')) {
      newNo += 1
      out.push({ kind: 'add', text: raw, oldNo: null, newNo })
      continue
    }
    if (raw.startsWith('-')) {
      oldNo += 1
      out.push({ kind: 'del', text: raw, oldNo, newNo: null })
      continue
    }
    if (raw.startsWith('\\')) {
      out.push({ kind: 'meta', text: raw, oldNo: null, newNo: null })
      continue
    }
    oldNo += 1
    newNo += 1
    out.push({ kind: 'ctx', text: raw, oldNo, newNo })
  }
  return out
})
</script>

<template>
  <div class="git-diff">
    <div v-if="loading" class="git-diff-state">
      <MySpinner />
    </div>
    <div v-else-if="error" class="git-diff-state is-error">{{ error }}</div>
    <MyResultState
      v-else-if="!diff || diff.availability === 'empty'"
      type="empty"
      :title="t('omp.gitDiffNoChange')"
      compact
    />
    <div v-else-if="diff.availability === 'binary'" class="git-diff-state">
      {{ diff.summary || t('omp.gitDiffBinary') }}
    </div>
    <div v-else class="git-diff-body">
      <p v-if="diff?.summary" class="git-diff-note">{{ diff.summary }}</p>
      <div class="git-diff-scroll">
        <div v-for="(line, index) in lines" :key="index" class="git-diff-line" :class="`is-${line.kind}`">
          <span class="git-diff-no">{{ line.oldNo ?? '' }}</span>
          <span class="git-diff-no">{{ line.newNo ?? '' }}</span>
          <span class="git-diff-text">{{ line.text }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.git-diff { min-height: 0; }
.git-diff-state { min-height: 80px; display: grid; place-items: center; color: var(--text-tertiary); font-size: $fs-sm; }
.git-diff-state.is-error { color: var(--danger); }
.git-diff-note { margin: 0 0 6px; color: var(--text-tertiary); font-size: $fs-xs; }
.git-diff-scroll { max-height: 420px; overflow: auto; border: 1px solid var(--border-base); border-radius: $radius-md; background: var(--bg-surface); }
.git-diff-line { display: grid; grid-template-columns: 44px 44px minmax(0, 1fr); font: $fs-xs var(--font-mono); line-height: 1.6; }
.git-diff-no { padding: 0 6px; text-align: right; color: var(--text-tertiary); user-select: none; }
.git-diff-text { padding: 0 8px; white-space: pre-wrap; overflow-wrap: anywhere; }
.git-diff-line.is-meta, .git-diff-line.is-hunk { color: var(--text-tertiary); background: var(--bg-elevated); }
.git-diff-line.is-add { color: var(--success); background: color-mix(in srgb, var(--success) 10%, transparent); }
.git-diff-line.is-del { color: var(--danger); background: color-mix(in srgb, var(--danger) 10%, transparent); }
</style>
