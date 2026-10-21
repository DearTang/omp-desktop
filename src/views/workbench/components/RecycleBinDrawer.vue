<script setup lang="ts">
/**
 * 回收站抽屉：找回 / 彻底删除 已归档的项目与会话。
 * 剩余天数 = 保留时长 - 已归档天数；到期由 store 的 purgeExpired 真正删除文件。
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { confirmDialog, MyButton, MyDrawer, MyIcon, toast } from '@/components/MyUI'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { projectNameOf as folderNameOf } from '@/stores/modules/omp-tasks'
import ProjectTypeBadge from './ProjectTypeBadge.vue'

const visible = defineModel<boolean>({ default: false })

const { t, d } = useLocale()
const projects = useOmpProjectsStore()
const purging = ref(false)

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

function daysLeftOf(archivedAt: number): number {
  const elapsedDays = (Date.now() - archivedAt) / 86_400_000
  return Math.max(0, projects.recycleRetentionDays - Math.floor(elapsedDays))
}

function dateLabel(ts: number): string {
  return d(new Date(ts), 'short')
}

watch(visible, (open) => {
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
})

function restoreProject(path: string) {
  projects.restoreProject(path)
  toast(t('omp.recycleRestored'), { type: 'success' })
}

async function restoreSession(id: string) {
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
</script>

<template>
  <MyDrawer v-model="visible" :title="t('omp.recycleBin')" size="420px">
    <div class="recycle">
      <p class="recycle-hint">
        {{ t('omp.recycleHint', { n: projects.recycleRetentionDays }) }}
      </p>

      <h4 class="recycle-section">{{ t('omp.recycleProjects') }}（{{ projectRows.length }}）</h4>
      <div v-if="projectRows.length" class="recycle-list">
        <div v-for="row in projectRows" :key="row.key" class="recycle-item">
          <div class="recycle-main">
            <div class="recycle-name-line">
              <span class="recycle-name" :title="row.path">{{ row.name }}</span>
              <ProjectTypeBadge :type="row.type" />
            </div>
            <div class="recycle-meta">
              <span :title="row.path">{{ row.path }}</span>
              <span>· {{ t('omp.recycleArchivedOn', { date: dateLabel(row.archivedAt) }) }}</span>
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
      <p v-else class="recycle-empty">{{ t('omp.recycleEmpty') }}</p>

      <h4 class="recycle-section">{{ t('omp.recycleSessions') }}（{{ sessionRows.length }}）</h4>
      <div v-if="sessionRows.length" class="recycle-list">
        <div v-for="row in sessionRows" :key="row.id" class="recycle-item">
          <div class="recycle-main">
            <div class="recycle-name-line">
              <MyIcon name="ChatDotRound" class="recycle-icon" />
              <span class="recycle-name" :title="row.cwd">{{ row.name }}</span>
            </div>
            <div class="recycle-meta">
              <span :title="row.cwd">{{ row.cwd }}</span>
              <span>· {{ t('omp.recycleArchivedOn', { date: dateLabel(row.archivedAt) }) }}</span>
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
      <p v-else class="recycle-empty">{{ t('omp.recycleEmpty') }}</p>
    </div>
  </MyDrawer>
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

.recycle-section {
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
