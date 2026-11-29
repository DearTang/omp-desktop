<script setup lang="ts">
/**
 * 项目管理：集中列出全部已登记项目（含归档），支持新增 / 编辑 / 归档 / 恢复 / 彻底删除。
 *
 * 与侧栏项目右键的「修改项目」分工：
 * - 这里是管理视图（无会话的项目也列出来，新增后立刻可见）；
 * - 主目录「修改地址」与附加目录仍在侧栏弹窗里（搬家要迁移会话别名，流程重）。
 * 删除只对已归档项目开放：未归档项目先归档再删，与回收站语义一致，
 * 避免在管理面板里一步抹掉正在用的项目。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { useBusinessTypeLabel } from '@/composables/useBusinessTypeLabel'
import {
  MyButton,
  MyDialog,
  MyIcon,
  MyInput,
  MySelect,
  MyTag,
  confirmDialog,
  toast,
} from '@/components/MyUI'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { useOmpPromptsStore } from '@/stores/modules/omp-prompts'
import { isTaskBusy } from '@/services/omp/session-registry'
import { openInApp, pickFolder } from '@/api/omp/commands'
import ProjectTypeBadge from '@/views/workbench/components/ProjectTypeBadge.vue'

defineOptions({ name: 'ProjectsPanel' })

const { t } = useLocale()
const projects = useOmpProjectsStore()
const tasks = useOmpTasksStore()
const prompts = useOmpPromptsStore()
const { typeLabel } = useBusinessTypeLabel()

/** 每路径的会话数（侧栏同一个扫盘结果，不另开扫描） */
const sessionCount = computed(() => {
  const counts = new Map<string, number>()
  for (const task of tasks.tasks) {
    if (!task.cwd) continue
    counts.set(task.cwd, (counts.get(task.cwd) ?? 0) + 1)
  }
  return counts
})

interface ProjectRow {
  path: string
  name: string
  type: string
  tags: string[]
  sessions: number
  archivedAt?: number
}

/** 全部项目：未归档在前，各自按名称排；归档项目沉底 */
const rows = computed<ProjectRow[]>(() => {
  const list = Object.values(projects.projects).map((meta) => ({
    path: meta.path,
    name: projects.projectNameOf(meta.path),
    type: projects.projectTypeOf(meta.path),
    tags: projects.projectTagsOf(meta.path),
    sessions: sessionCount.value.get(meta.path) ?? 0,
    archivedAt: meta.archivedAt,
  }))
  return list.sort(
    (a, b) => Number(Boolean(a.archivedAt)) - Number(Boolean(b.archivedAt)) || a.name.localeCompare(b.name),
  )
})

const typeOptions = computed(() => prompts.businessTypes.map((type) => ({ value: type, label: typeLabel(type) })))

/* ---------- 新增 ---------- */

const creating = ref(false)

async function createProject(): Promise<void> {
  if (creating.value) return
  creating.value = true
  try {
    const picked = await pickFolder(t('omp.pickProjectFolder'))
    if (!picked) return
    const existed = Boolean(projects.projects[picked])
    projects.ensureMeta(picked)
    // 选到已归档目录（含它自己归档过的）：新建即视为重新启用
    if (projects.restoreProjectIfArchived(picked)) {
      toast(t('omp.projectReactivated', { project: projects.projectNameOf(picked) }), { type: 'info' })
    }
    if (existed) {
      toast(t('omp.projectsAddDuplicate'), { type: 'info' })
    }
    openEditor(picked)
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.openFailed'), { type: 'error' })
  } finally {
    creating.value = false
  }
}

/* ---------- 编辑（名称 / 业务类型 / 标签） ---------- */

const editor = ref({ open: false, path: '', name: '', type: 'dev', tags: [] as string[], tagDraft: '' })

function openEditor(path: string): void {
  editor.value = {
    open: true,
    path,
    name: projects.projects[path]?.name ?? '',
    type: projects.projectTypeOf(path),
    tags: [...projects.projectTagsOf(path)],
    tagDraft: '',
  }
}

/** 同名项目警告：与侧栏修改项目弹窗同一判据（展示名冲突会让人分不清是哪个目录） */
const nameConflict = computed(() => {
  const name = editor.value.name.trim()
  if (!name) return ''
  const clash = Object.values(projects.projects).some(
    (meta) => meta.path !== editor.value.path && projects.projectNameOf(meta.path) === name,
  )
  return clash ? t('omp.projectNameConflict', { name }) : ''
})

function addTag(): void {
  const tag = editor.value.tagDraft.trim()
  if (!tag || editor.value.tags.includes(tag)) {
    editor.value.tagDraft = ''
    return
  }
  editor.value.tags = [...editor.value.tags, tag]
  editor.value.tagDraft = ''
}

function removeTag(tag: string): void {
  editor.value.tags = editor.value.tags.filter((item) => item !== tag)
}

function saveEditor(): void {
  const path = editor.value.path
  projects.renameProject(path, editor.value.name)
  projects.setProjectType(path, editor.value.type)
  projects.setProjectTags(path, editor.value.tags)
  editor.value.open = false
  toast(t('omp.projectSaved'), { type: 'success' })
}

/* ---------- 打开目录 ---------- */

async function openDir(path: string): Promise<void> {
  try {
    await openInApp('explorer', path)
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.openFailed'), { type: 'error' })
  }
}

/* ---------- 归档 / 恢复 / 彻底删除 ---------- */

/** 归档确认文案：回收站开着说明「可找回」，关着必须明说「彻底删除」 */
function archiveConfirmMessage(name: string): string {
  return projects.recycleBinEnabled
    ? t('omp.archiveProjectBinConfirm', {
        name,
        n: projects.recycleRetentionDays,
        entry: t('omp.recycleBinEntry'),
      })
    : t('omp.archiveProjectNoBinConfirm', { name })
}

async function archiveProject(row: ProjectRow): Promise<void> {
  const running = tasks.tasks.filter((task) => task.cwd === row.path && isTaskBusy(task.id)).length
  if (running > 0) {
    // 管理面板不打断执行：运行中的会话归档后仍在后台跑，用户却在侧栏看不见
    toast(t('omp.projectsArchiveRunning', { n: running }), { type: 'warning' })
    return
  }
  const confirmed = await confirmDialog({
    title: t('omp.menuArchiveProject'),
    message: archiveConfirmMessage(row.name),
    type: projects.recycleBinEnabled ? 'warning' : 'error',
  })
  if (!confirmed) return
  try {
    await projects.archiveProject(row.path)
    if (projects.recycleBinEnabled) {
      toast(t('omp.projectsArchivedDone', { name: row.name }), { type: 'success' })
      return
    }
    // 回收站关闭：归档 = 立即彻底删除（与侧栏同语义，强提示已在确认框里）
    await projects.deleteProjectForever(row.path)
    toast(t('omp.recycleDeletedForever'), { type: 'info' })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.recycleDeleteForever'), { type: 'warning' })
  }
}

function restoreProject(path: string): void {
  projects.restoreProject(path)
  toast(t('omp.recycleRestored'), { type: 'success' })
}

async function deleteForever(row: ProjectRow): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.recycleDeleteForever'),
    message: t('omp.recycleDeleteProjectConfirm', { name: row.name }),
    type: 'warning',
  })
  if (!confirmed) return
  try {
    await projects.deleteProjectForever(row.path)
    toast(t('omp.recycleDeletedForever'), { type: 'info' })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.recycleDeleteForever'), { type: 'warning' })
  }
}
</script>

<template>
  <div class="projects-panel">
    <section class="settings-block">
      <div class="pp-head">
        <h3 class="block-title">{{ t('omp.projectsTitle') }}</h3>
        <MyButton size="small" :loading="creating" @click="createProject">
          <MyIcon name="Plus" />
          {{ t('omp.projectsAdd') }}
        </MyButton>
      </div>
      <p class="block-hint">{{ t('omp.projectsHint') }}</p>

      <div v-if="rows.length" class="pp-list">
        <div v-for="row in rows" :key="row.path" class="pp-row" :class="{ 'is-archived': row.archivedAt }">
          <div class="pp-main">
            <div class="pp-name-line">
              <ProjectTypeBadge :type="row.type" />
              <span class="pp-name">{{ row.name }}</span>
              <MyTag v-if="row.archivedAt" size="small">{{ t('omp.projectsArchived') }}</MyTag>
            </div>
            <p class="pp-path" :title="row.path">{{ row.path }}</p>
            <div v-if="row.tags.length" class="pp-tags">
              <MyTag v-for="tag in row.tags" :key="tag" size="small">{{ tag }}</MyTag>
            </div>
            <p class="pp-meta">{{ t('omp.projectsSessions', { n: row.sessions }) }}</p>
          </div>
          <div class="pp-actions">
            <MyButton size="small" variant="ghost" @click="openDir(row.path)">
              {{ t('omp.projectDirsOpen') }}
            </MyButton>
            <template v-if="!row.archivedAt">
              <MyButton size="small" variant="ghost" @click="openEditor(row.path)">
                {{ t('omp.projectsEdit') }}
              </MyButton>
              <MyButton size="small" variant="ghost" @click="archiveProject(row)">
                {{ t('omp.menuArchiveProject') }}
              </MyButton>
            </template>
            <template v-else>
              <MyButton size="small" variant="ghost" @click="restoreProject(row.path)">
                {{ t('omp.projectsRestore') }}
              </MyButton>
              <MyButton size="small" variant="ghost-danger" @click="deleteForever(row)">
                {{ t('omp.recycleDeleteForever') }}
              </MyButton>
            </template>
          </div>
        </div>
      </div>
      <p v-else class="pp-empty">{{ t('omp.projectsEmpty') }}</p>
    </section>

    <MyDialog
      v-model="editor.open"
      :title="t('omp.projectsEdit')"
      width="min(560px, calc(100vw - 48px))"
      :confirm-text="t('common.save')"
      :cancel-text="t('common.cancel')"
      @confirm="saveEditor"
    >
      <div class="pp-field">
        <span class="pp-label">{{ t('omp.projectNameLabel') }}</span>
        <div>
          <MyInput v-model="editor.name" :placeholder="t('omp.projectNamePlaceholder')" maxlength="40" />
          <p v-if="nameConflict" class="pp-warn" role="status">{{ nameConflict }}</p>
        </div>
      </div>
      <div class="pp-field">
        <span class="pp-label">{{ t('omp.projectTypeLabel') }}</span>
        <MySelect v-model="editor.type" :options="typeOptions" :aria-label="t('omp.projectTypeLabel')" />
      </div>
      <div class="pp-field">
        <span class="pp-label">{{ t('omp.projectTagsTitle') }}</span>
        <div>
          <div class="pp-tag-add">
            <MyInput
              v-model="editor.tagDraft"
              :placeholder="t('omp.projectsTagPlaceholder')"
              maxlength="20"
              @keyup.enter="addTag"
            />
            <MyButton size="small" variant="secondary" outline @click="addTag">
              {{ t('omp.projectsTagAdd') }}
            </MyButton>
          </div>
          <div v-if="editor.tags.length" class="pp-tags">
            <MyTag v-for="tag in editor.tags" :key="tag" size="small" closable @close="removeTag(tag)">
              {{ tag }}
            </MyTag>
          </div>
          <p v-else class="pp-hint">{{ t('omp.untaggedLabel') }}</p>
        </div>
      </div>
      <div class="pp-field">
        <span class="pp-label">{{ t('omp.projectMainDirLabel') }}</span>
        <p class="pp-path" :title="editor.path">{{ editor.path }}</p>
      </div>
    </MyDialog>
  </div>
</template>

<style scoped lang="scss">
.projects-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.pp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-2;

  .block-title {
    margin: 0;
  }
}

.pp-list {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  margin-top: $space-2;
}

.pp-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: $space-3;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-elevated);

  &.is-archived {
    opacity: 0.72;
  }
}

.pp-main {
  min-width: 0;
  flex: 1;
}

.pp-name-line {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-width: 0;
}

.pp-name {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pp-path {
  margin: 2px 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pp-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 4px;
}

.pp-meta {
  margin: 4px 0 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.pp-actions {
  display: flex;
  flex-wrap: wrap;
  gap: $space-2;
  justify-content: flex-end;
  flex: none;
}

.pp-empty {
  margin: $space-3 0 0;
  font-size: $fs-sm;
  color: var(--text-tertiary);
}

.pp-field {
  display: grid;
  grid-template-columns: 96px 1fr;
  gap: $space-2;
  align-items: start;
  margin-bottom: $space-3;
}

.pp-label {
  padding-top: 6px;
  font-size: $fs-sm;
  color: var(--text-secondary);
}

.pp-warn {
  margin: 4px 0 0;
  font-size: $fs-xs;
  color: var(--warning-text, var(--warning));
}

.pp-tag-add {
  display: flex;
  gap: $space-2;
}

.pp-hint {
  margin: 4px 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}
</style>
