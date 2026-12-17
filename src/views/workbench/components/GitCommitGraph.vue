<script setup lang="ts">
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon, MyResultState, MySpinner, toast } from '@/components/MyUI'
import { gitCommitFiles } from '@/api/omp/commands'
import type { GitCommitFile, GitLogEntry } from '@/api/omp/types'
import { layoutGitLanes, type GitLaneNode } from '@/services/omp/git-graph'
import { formatDateTime, formatRelativeTime } from '@/utils/format'

const props = defineProps<{ workspace: string; commits: GitLogEntry[]; loading: boolean }>()
const { t } = useLocale()

/** 单条轨道间距（px）。够放圆点与竖线，不必更宽 */
const LANE_W = 14
/** 竖线粗细 */
const RAIL = 2

const expanded = ref<string[]>([])
const files = ref<Record<string, GitCommitFile[]>>({})
const filesError = ref<Record<string, string>>({})
const filesLoading = ref('')

const layout = computed(() => layoutGitLanes(props.commits))
const graphWidth = computed(() => Math.max(LANE_W, layout.value.laneCount * LANE_W))

function laneX(lane: number): number {
  return lane * LANE_W + LANE_W / 2
}

/** 横向连接线：从 from 轨道拉到 to 轨道 */
function armStyle(from: number, to: number): Record<string, string> {
  const left = Math.min(laneX(from), laneX(to))
  return { left: `${left}px`, width: `${Math.abs(laneX(to) - laneX(from))}px` }
}

interface RailSegment {
  lane: number
  style: Record<string, string>
}

/**
 * 本行要画的竖线：一行高度拆两半。
 * 轨道在本行前后都活着 → 贯穿；只在前 → 上半段；只在后 → 下半段。
 */
function railsOf(node: GitLaneNode): RailSegment[] {
  const lanes = [...new Set([...node.lanesBefore, ...node.lanesAfter])].sort((a, b) => a - b)
  return lanes.map((lane) => {
    const before = node.lanesBefore.includes(lane)
    const after = node.lanesAfter.includes(lane)
    return {
      lane,
      style: {
        left: `${laneX(lane) - RAIL / 2}px`,
        top: before ? '0' : '50%',
        height: before && after ? '100%' : '50%',
        width: `${RAIL}px`,
      },
    }
  })
}

function isExpanded(hash: string): boolean {
  return expanded.value.includes(hash)
}

async function toggle(node: GitLaneNode): Promise<void> {
  const hash = node.commit.hash
  const next = isExpanded(hash) ? expanded.value.filter((item) => item !== hash) : [...expanded.value, hash]
  expanded.value = next
  if (next.length === 0 || files.value[hash] !== undefined) return
  filesLoading.value = hash
  try {
    const result = await gitCommitFiles(props.workspace, hash)
    files.value = { ...files.value, [hash]: result }
    filesError.value = { ...filesError.value, [hash]: '' }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    filesError.value = { ...filesError.value, [hash]: message }
    toast(t('omp.gitActionFailed', { reason: message }), { type: 'error' })
  } finally {
    if (filesLoading.value === hash) filesLoading.value = ''
  }
}

function authorOf(commit: GitLogEntry): string {
  return commit.author || t('omp.gitUnknownAuthor')
}

/** rebase / cherry-pick 会让提交人与作者不同，这时才值得单独提示 */
function committerDiffers(commit: GitLogEntry): boolean {
  return !!commit.committer && commit.committer !== commit.author
}

function exactTime(commit: GitLogEntry): string {
  return formatDateTime(commit.timestamp * 1000)
}

function shortPath(path: string): string {
  const parts = path.split('/')
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path
}
</script>

<template>
  <div class="git-graph">
    <div v-if="loading && !commits.length" class="git-graph-state">
      <MySpinner />
    </div>
    <MyResultState
      v-else-if="!commits.length"
      type="empty"
      :title="t('omp.gitHistoryEmpty')"
      compact
    />

    <div
      v-for="node in layout.nodes"
      :key="node.commit.hash"
      class="git-graph-item"
    >
      <button
        type="button"
        class="git-graph-row"
        :aria-expanded="isExpanded(node.commit.hash)"
        @click="toggle(node)"
      >
        <span class="git-lane" :style="{ width: `${graphWidth}px` }">
          <span
            v-for="rail in railsOf(node)"
            :key="rail.lane"
            class="git-rail"
            :style="rail.style"
          />
          <span
            v-if="node.branchFrom !== null && node.branchFrom !== node.lane"
            class="git-arm"
            :style="armStyle(node.branchFrom, node.lane)"
          />
          <span
            v-for="lane in node.mergeLanes"
            :key="`m${lane}`"
            class="git-arm"
            :style="armStyle(lane, node.lane)"
          />
          <span
            class="git-dot"
            :class="{ 'is-merge': node.isMerge, 'is-ref': node.isRef }"
            :style="{ left: `${laneX(node.lane) - 4}px` }"
          />
        </span>

        <span class="git-hash">{{ node.commit.short }}</span>
        <span class="git-subject" :title="node.commit.subject">{{ node.commit.subject }}</span>
        <span v-for="ref in node.commit.refs" :key="ref" class="git-badge">{{ ref }}</span>

        <span class="git-flex" />

        <span class="git-author" :title="node.commit.authorEmail">
          {{ authorOf(node.commit) }}
          <em v-if="committerDiffers(node.commit)" :title="t('omp.gitCommitterDiffers')">
            → {{ node.commit.committer }}
          </em>
        </span>
        <span class="git-time" :title="exactTime(node.commit)">
          {{ exactTime(node.commit) }}
        </span>
        <span class="git-ago">{{ formatRelativeTime(node.commit.timestamp * 1000) }}</span>
        <MyIcon :name="isExpanded(node.commit.hash) ? 'ChevronDown' : 'ChevronRight'" class="git-chevron" />
      </button>

      <div v-if="isExpanded(node.commit.hash)" class="git-commit-detail">
        <dl class="git-meta">
          <dt>{{ t('omp.gitCommitter') }}</dt>
          <dd>{{ node.commit.committer || authorOf(node.commit) }}</dd>
          <dt>{{ t('omp.gitCommittedAt') }}</dt>
          <dd>{{ formatDateTime(node.commit.committerTimestamp * 1000) }}</dd>
        </dl>

        <pre v-if="node.commit.body" class="git-body">{{ node.commit.body }}</pre>

        <div v-if="filesLoading === node.commit.hash" class="git-detail-state">
          <MySpinner />
        </div>
        <p v-else-if="filesError[node.commit.hash]" class="git-detail-state is-error">
          {{ filesError[node.commit.hash] }}
        </p>
        <MyResultState
          v-else-if="(files[node.commit.hash] ?? []).length === 0"
          type="empty"
          :title="node.isMerge ? t('omp.gitMergeNoDiff') : t('omp.gitNoFiles')"
          compact
        />
        <div v-else class="git-file-list">
          <div v-for="file in files[node.commit.hash]" :key="file.path" class="git-file">
            <span class="git-file-path" :title="file.path">{{ shortPath(file.path) }}</span>
            <span class="git-flex" />
            <span class="git-stats">
              <span v-if="file.added" class="is-added">+{{ file.added }}</span>
              <span v-if="file.removed" class="is-removed">-{{ file.removed }}</span>
            </span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.git-graph { display: flex; flex-direction: column; }
.git-graph-state, .git-detail-state { min-height: 80px; display: grid; place-items: center; color: var(--text-tertiary); }
.git-detail-state.is-error { color: var(--danger); }
.git-graph-item { border-bottom: 1px solid var(--border-base); }
.git-graph-row { display: flex; align-items: center; gap: 8px; width: 100%; padding: 7px 10px; border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer; }
.git-graph-row:hover { background: var(--surface-translucent-hover); }
.git-lane { position: relative; flex: none; align-self: stretch; min-height: 22px; }
/* 连线不能用 --border-color：深色主题下它几乎隐形，整张图会退化成几个孤立的点 */
.git-rail { position: absolute; background: color-mix(in srgb, var(--text-tertiary) 55%, transparent); border-radius: 1px; }
.git-arm { position: absolute; top: 50%; height: 2px; background: color-mix(in srgb, var(--text-tertiary) 55%, transparent); border-radius: 1px; }
.git-dot { position: absolute; top: 50%; width: 9px; height: 9px; margin-top: -4.5px; border-radius: 50%; background: var(--bg-elevated); border: 2px solid var(--text-secondary); }
.git-dot.is-ref { border-color: var(--accent); background: var(--accent); }
.git-dot.is-merge { border-color: var(--warning); background: var(--bg-elevated); }
.git-hash { flex: none; color: var(--text-tertiary); font: $fs-xs var(--font-mono); }
.git-subject { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.git-author, .git-time, .git-ago { flex: none; color: var(--text-secondary); font-size: $fs-xs; white-space: nowrap; }
.git-ago { color: var(--text-tertiary); }
.git-author em { color: var(--text-tertiary); font-style: normal; }
.git-chevron { flex: none; color: var(--text-tertiary); }
.git-flex { flex: 1; }
.git-badge { flex: none; padding: 1px 6px; border-radius: 999px; background: var(--bg-elevated); border: 1px solid var(--border-base); color: var(--text-secondary); font-size: $fs-xs; }
.git-commit-detail { padding: 4px 10px 12px 46px; display: grid; gap: 10px; }
.git-meta { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 2px 10px; margin: 0; font-size: $fs-xs; }
.git-meta dt { color: var(--text-tertiary); }
.git-meta dd { margin: 0; color: var(--text-secondary); }
.git-body { margin: 0; padding: 8px 10px; border: 1px solid var(--glass-border); border-radius: $radius-md; background: var(--glass-bg-float); color: var(--text-secondary); white-space: pre-wrap; overflow-wrap: anywhere; font: $fs-xs var(--font-mono); }
.git-file-list { border: 1px solid var(--border-base); border-radius: $radius-md; }
.git-file { display: flex; align-items: center; gap: 8px; padding: 5px 10px; border-bottom: 1px solid var(--border-base); }
.git-file:last-child { border-bottom: 0; }
.git-file-path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: $fs-xs var(--font-mono); }
.git-stats { display: flex; gap: 6px; font: $fs-xs var(--font-mono); }
.git-stats .is-added { color: var(--success); }
.git-stats .is-removed { color: var(--danger); }
</style>
