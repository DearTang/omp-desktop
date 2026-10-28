<script setup lang="ts">
/**
 * 回收站弹窗：找回 / 彻底删除 已归档的项目与会话。
 * 剩余天数 = 保留时长 - 已归档天数；到期由 store 的 purgeExpired 真正删除文件。
 *
 * 顶部一行筛选：类型（项目 / 会话，必选，默认项目）+ 名称关键字（不区分大小写）。
 * 类型只决定看哪一类；会话视图下附带「重复副本」分区——副本本质是会话文件，
 * 单列第三种类型会破坏「项目 / 会话」二选一的语义。
 */
import { computed, nextTick, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { confirmDialog, MyButton, MyDialog, MyIcon, MyInput, MySelect, toast } from '@/components/MyUI'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { projectNameOf as folderNameOf, unnamedTitle } from '@/stores/modules/omp-tasks'
import { deleteSessions, listSessionDuplicates, type SessionDuplicate } from '@/api/omp/commands'
import { isTauriRuntime } from '@/api/omp/bridge'
import { formatDateTime } from '@/utils/format'
import ProjectTypeBadge from './ProjectTypeBadge.vue'

const visible = defineModel<boolean>({ default: false })

const { t } = useLocale()
const projects = useOmpProjectsStore()
const purging = ref(false)
/** 折叠副本分区：打开时拉一次，关闭不保留（下次打开重新扫） */
const duplicates = ref<SessionDuplicate[]>([])
const duplicatesLoading = ref(false)

const KIND_PROJECT = 'project'
const KIND_SESSION = 'session'
/** 筛选类型（必选）：项目视图 / 会话视图 */
const kind = ref<string>(KIND_PROJECT)
/** 名称关键字（不区分大小写） */
const keyword = ref('')
const searchRef = ref<InstanceType<typeof MyInput> | null>(null)

const kindOptions = computed(() => [
  { label: t('omp.recycleProjects'), value: KIND_PROJECT },
  { label: t('omp.recycleSessions'), value: KIND_SESSION },
])

const projectRows = computed(() =>
  projects.archivedProjectList.map((meta) => ({
    key: meta.path,
    name: meta.name?.trim() || folderNameOf(meta.path),
    path: meta.path,
    type: meta.type,
    archivedAt: meta.archivedAt ?? 0,
    daysLeft: daysLeftOf(meta.archivedAt ?? 0),
  })),
)

const sessionRows = computed(() =>
  projects.archivedSessionList.map((entry) => ({
    ...entry,
    name: projects.sessionTitleOf(entry.id, entry.title),
    daysLeft: daysLeftOf(entry.archivedAt),
  })),
)

/**
 * 折叠副本行：显示名沿用侧栏兜底（空标题 → 「未命名会话 + 日期」），
 * 「与哪条重复」用家族保留条目的标题，让用户知道删的是哪个会话的副本。
 */
const duplicateRows = computed(() =>
  duplicates.value.map((entry, index) => ({
    key: `${entry.session.id}-${index}`,
    file: entry.session.file,
    // 与侧栏同口径：标题槽为空时不显示裸 ISO 时间戳
    name: projects.sessionTitleOf(entry.session.id, entry.session.title || unnamedTitle(entry.session.timestamp)),
    keptName: projects.sessionTitleOf(entry.keptId, entry.keptId),
    cwd: entry.session.cwd,
    modified: entry.session.modified,
  })),
)

const query = computed(() => keyword.value.trim().toLowerCase())

/** 名称模糊匹配：字号归一后做子串判定，英文大小写不敏感（中文天然无大小写） */
function matchesName(name: string): boolean {
  const text = query.value
  return !text || name.toLowerCase().includes(text)
}

const filteredProjects = computed(() => projectRows.value.filter((row) => matchesName(row.name)))
const filteredSessions = computed(() => sessionRows.value.filter((row) => matchesName(row.name)))
const filteredDuplicates = computed(() => duplicateRows.value.filter((row) => matchesName(row.name)))

/** 有筛选时显示「命中 / 总数」，否则只显示总数 */
function countLabel(hit: number, total: number): string {
  return query.value ? `${hit} / ${total}` : String(total)
}

/** 副本分区：无筛选时始终显示（带说明与空态），筛到零条时整段收起，不制造噪音 */
const showDuplicates = computed(() => !query.value || filteredDuplicates.value.length > 0)

function daysLeftOf(archivedAt: number): number {
  const elapsedDays = (Date.now() - archivedAt) / 86_400_000
  return Math.max(0, projects.recycleRetentionDays - Math.floor(elapsedDays))
}

watch(visible, (open) => {
  if (open) {
    // 每次打开回到默认视图并清空关键字：筛选条件跨次保留会让人以为条目丢了
    kind.value = KIND_PROJECT
    keyword.value = ''
    void nextTick(() => searchRef.value?.focus())
  }
  if (open && !purging.value) {
    purging.value = true
    void projects
      .purgeExpired()
      .catch((error) => {
        toast(error instanceof Error ? error.message : t('omp.recycleDeleteForever'), { type: 'warning' })
      })
      .finally(() => {
        purging.value = false
      })
  }
  // 重复副本分区：每次打开重新扫（副本是别的会话打开时新产生的，缓存会漏）
  if (open) void loadDuplicates()
})

/**
 * 重复副本分区扫描：每次打开重新扫（副本是别的会话打开时新产生的，缓存会漏）。
 *
 * 代数守卫：快速开关弹窗会让上一轮扫描仍在飞，晚到的旧结果会把新结果覆盖成
 * 过期数据（用户看到的是上一次的清单）。只有当前代数才允许写回。
 */
let duplicatesGeneration = 0

async function loadDuplicates(): Promise<void> {
  const generation = ++duplicatesGeneration
  // 浏览器预览模式没有真实会话文件：跳过扫描，避免 mock 数据被当成真副本
  if (!isTauriRuntime()) {
    duplicates.value = []
    return
  }
  duplicatesLoading.value = true
  try {
    const found = await listSessionDuplicates()
    if (generation !== duplicatesGeneration) return
    duplicates.value = found
  } catch (error) {
    if (generation !== duplicatesGeneration) return
    // 扫描失败不阻塞回收站主流程：分区显示空态，原因走 toast
    duplicates.value = []
    toast(error instanceof Error ? error.message : t('omp.recycleDeleteForever'), { type: 'warning' })
  } finally {
    if (generation === duplicatesGeneration) duplicatesLoading.value = false
  }
}

function restoreProject(path: string) {
  projects.restoreProject(path)
  toast(t('omp.recycleRestored'), { type: 'success' })
}

function restoreSession(id: string) {
  projects.restoreSession(id)
  toast(t('omp.recycleRestored'), { type: 'success' })
}

async function deleteProjectForever(path: string, name: string) {
  const confirmed = await confirmDialog({
    title: t('omp.recycleDeleteForever'),
    message: t('omp.recycleDeleteProjectConfirm', { name }),
    type: 'warning',
  })
  if (!confirmed) return
  try {
    await projects.deleteProjectForever(path)
    toast(t('omp.recycleDeletedForever'), { type: 'info' })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.recycleDeleteForever'), { type: 'warning' })
  }
}

async function deleteSessionForever(id: string, name: string) {
  const confirmed = await confirmDialog({
    title: t('omp.recycleDeleteForever'),
    message: t('omp.recycleDeleteSessionConfirm', { name }),
    type: 'warning',
  })
  if (!confirmed) return
  try {
    await projects.deleteSessionForever(id)
    toast(t('omp.recycleDeletedForever'), { type: 'info' })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.recycleDeleteForever'), { type: 'warning' })
  }
}

/**
 * 批量删除折叠副本：一次确认删「当前可见」的那批（逐个确认对动辄几十条的副本是纯噪音）。
 *
 * 复用 Rust 的 delete_sessions：它做目录边界校验，只删 agent sessions 内的 .jsonl。
 * 删除数与请求数一致时本地收敛这几条；不一致说明有文件没删掉，重扫一次以真实磁盘为准
 * （直接清空列表会让用户在下次打开前以为已经删干净）。
 */
async function deleteDuplicatesForever() {
  const files = filteredDuplicates.value.map((row) => row.file).filter(Boolean)
  if (!files.length) return
  const confirmed = await confirmDialog({
    title: t('omp.recycleDeleteForever'),
    message: t('omp.recycleDeleteDuplicatesConfirm', { n: files.length }),
    type: 'warning',
  })
  if (!confirmed) return
  try {
    const deleted = await deleteSessions(files)
    if (deleted === files.length) {
      const gone = new Set(files)
      duplicates.value = duplicates.value.filter((entry) => !gone.has(entry.session.file))
    } else {
      await loadDuplicates()
    }
    toast(t('omp.recycleDeletedDuplicates', { n: deleted }), { type: 'info' })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.recycleDeleteForever'), { type: 'warning' })
  }
}
</script>

<template>
  <MyDialog v-model="visible" :title="t('omp.recycleBin')" size="lg" body-scroll dismissable hide-footer>
    <div class="recycle">
      <p class="recycle-hint">
        {{ t('omp.recycleHint', { n: projects.recycleRetentionDays }) }}
      </p>

      <div class="recycle-tools">
        <MyInput
          ref="searchRef"
          v-model="keyword"
          size="small"
          clearable
          class="recycle-search"
          :placeholder="t('omp.recycleSearchPlaceholder')"
          :aria-label="t('omp.recycleSearchPlaceholder')"
        />
        <MySelect
          v-model="kind"
          :options="kindOptions"
          size="small"
          class="recycle-kind"
          :clearable="false"
          :aria-label="t('omp.recycleTypeLabel')"
        />
      </div>

      <template v-if="kind === KIND_PROJECT">
        <h4 class="recycle-section">
          {{ t('omp.recycleProjects') }}（{{ countLabel(filteredProjects.length, projectRows.length) }}）
        </h4>
        <div v-if="projectRows.length" class="recycle-list">
          <div v-for="row in filteredProjects" :key="row.key" class="recycle-item">
            <div class="recycle-main">
              <div class="recycle-name-line">
                <span class="recycle-name" :title="row.path">{{ row.name }}</span>
                <ProjectTypeBadge :type="row.type" />
              </div>
              <div class="recycle-meta">
                <span :title="row.path">{{ row.path }}</span>
                <span>· {{ t('omp.recycleArchivedOn', { date: formatDateTime(row.archivedAt) }) }}</span>
                <span>· {{ t('omp.recycleDaysLeft', { n: row.daysLeft }) }}</span>
              </div>
            </div>
            <div class="recycle-actions">
              <MyButton size="small" variant="ghost-primary" @click="restoreProject(row.key)">
                {{ t('omp.recycleRestore') }}
              </MyButton>
              <MyButton size="small" variant="ghost-danger" @click="deleteProjectForever(row.key, row.name)">
                {{ t('omp.recycleDeleteForever') }}
              </MyButton>
            </div>
          </div>
        </div>
        <p v-if="!projectRows.length" class="recycle-empty">{{ t('omp.recycleEmpty') }}</p>
        <p v-else-if="!filteredProjects.length" class="recycle-empty">{{ t('omp.recycleNoMatch') }}</p>
      </template>

      <template v-else>
        <h4 class="recycle-section">
          {{ t('omp.recycleSessions') }}（{{ countLabel(filteredSessions.length, sessionRows.length) }}）
        </h4>
        <div v-if="sessionRows.length" class="recycle-list">
          <div v-for="row in filteredSessions" :key="row.id" class="recycle-item">
            <div class="recycle-main">
              <div class="recycle-name-line">
                <MyIcon name="ChatDotRound" class="recycle-icon" />
                <span class="recycle-name" :title="row.cwd">{{ row.name }}</span>
              </div>
              <div class="recycle-meta">
                <span :title="row.cwd">{{ row.cwd }}</span>
                <span>· {{ t('omp.recycleArchivedOn', { date: formatDateTime(row.archivedAt) }) }}</span>
                <span>· {{ t('omp.recycleDaysLeft', { n: row.daysLeft }) }}</span>
              </div>
            </div>
            <div class="recycle-actions">
              <MyButton size="small" variant="ghost-primary" @click="restoreSession(row.id)">
                {{ t('omp.recycleRestore') }}
              </MyButton>
              <MyButton size="small" variant="ghost-danger" @click="deleteSessionForever(row.id, row.name)">
                {{ t('omp.recycleDeleteForever') }}
              </MyButton>
            </div>
          </div>
        </div>
        <p v-if="!sessionRows.length" class="recycle-empty">{{ t('omp.recycleEmpty') }}</p>
        <p v-else-if="!filteredSessions.length" class="recycle-empty">{{ t('omp.recycleNoMatch') }}</p>

        <!-- 折叠副本：侧栏按家族去重后不展示的文件。单独分区 + 批量删除，
             逐个列「与哪条重复」让用户确认删的是哪个会话的副本 -->
        <template v-if="showDuplicates">
          <h4 class="recycle-section">
            {{ t('omp.recycleDuplicates') }}（{{ countLabel(filteredDuplicates.length, duplicateRows.length) }}）
            <MyButton
              v-if="filteredDuplicates.length"
              size="small"
              variant="ghost-danger"
              :disabled="duplicatesLoading"
              @click="deleteDuplicatesForever"
            >
              {{ t('omp.recycleDeleteForever') }}
            </MyButton>
          </h4>
          <p class="recycle-hint">{{ t('omp.recycleDuplicatesHint') }}</p>
          <div v-if="filteredDuplicates.length" class="recycle-list">
            <div v-for="row in filteredDuplicates" :key="row.key" class="recycle-item">
              <div class="recycle-main">
                <div class="recycle-name-line">
                  <MyIcon name="CopyDocument" class="recycle-icon" />
                  <span class="recycle-name" :title="row.cwd">{{ row.name }}</span>
                </div>
                <div class="recycle-meta">
                  <span :title="row.cwd">{{ row.cwd }}</span>
                  <span>· {{ t('omp.recycleDuplicateOf', { name: row.keptName }) }}</span>
                  <span>· {{ t('omp.recycleArchivedOn', { date: formatDateTime(row.modified * 1000) }) }}</span>
                </div>
              </div>
            </div>
          </div>
          <p v-else-if="!duplicatesLoading" class="recycle-empty">{{ t('omp.recycleDuplicatesEmpty') }}</p>
        </template>
      </template>
    </div>
  </MyDialog>
</template>

<style scoped lang="scss">
.recycle {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.recycle-hint {
  margin: 0 0 $space-2;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.recycle-tools {
  display: flex;
  gap: $space-2;
  margin-bottom: $space-1;
}

.recycle-search {
  flex: 1;
  min-width: 0;
}

.recycle-kind {
  width: 132px;
  flex-shrink: 0;
}

.recycle-section {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-2;
  margin: $space-2 0 $space-1;
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.recycle-list {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.recycle-item {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.recycle-main {
  flex: 1;
  min-width: 0;
}

.recycle-name-line {
  display: flex;
  align-items: center;
  gap: $space-1;
}

.recycle-icon {
  color: var(--text-disabled);
}

.recycle-name {
  font-size: $fs-sm;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.recycle-meta {
  display: flex;
  gap: $space-1;
  flex-wrap: wrap;
  margin-top: 2px;
  font-size: $fs-xs;
  color: var(--text-tertiary);

  > span {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.recycle-actions {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  flex-shrink: 0;
}

.recycle-empty {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-disabled);
}
</style>
