<script setup lang="ts">
/**
 * 流程编辑器：新建 / 编辑技能类流程。
 *
 * 技能是流程的默认载体（模型能自动发现）；命令类流程只读展示、去设置页编辑。
 * 附件与历史版本只在编辑已有技能时出现——新建时必须先落盘才有技能目录。
 * 保存走 save_skill：Rust 侧会保留未知 frontmatter 字段并在覆盖前备份。
 */
import { computed, ref, watch } from 'vue'
import { MyButton, MyDialog, confirmDialog, toast } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import {
  pickFiles,
  readCapabilityFile,
  saveSkill,
  skillListFiles,
  skillRestoreBackup,
  skillWriteFile,
} from '@/api/omp/commands'
import type { SkillBackupEntry, SkillFileEntry } from '@/api/omp/types'
import type { FlowEntry } from '@/stores/modules/omp-flow-library'
import { splitFrontmatter } from '@/services/omp/frontmatter'
import { formatDateTime, formatFileSize } from '@/utils/format'

const visible = defineModel<boolean>({ default: false })

const props = defineProps<{
  /** 编辑已有条目（仅技能类） */
  entry?: FlowEntry | null
  /** 新建预填（沉淀候选生成的草稿） */
  draft?: { name: string; title: string; description: string; content: string } | null
  workspace: string
}>()

const emit = defineEmits<{
  saved: [{ name: string; title: string; tags: string; scope: 'user' | 'project' }]
  /** 把条目移出流程库（不删原生文件） */
  dismiss: []
}>()

const { t } = useLocale()

const form = ref({
  name: '',
  title: '',
  description: '',
  content: '',
  scope: 'user' as 'user' | 'project',
  tags: '',
  hidden: false,
})
const loading = ref(false)
const saving = ref(false)
const files = ref<SkillFileEntry[]>([])
const backups = ref<SkillBackupEntry[]>([])
const busyFile = ref('')

const editingExisting = computed(() => !!props.entry)
/** 技能目录路径（entry.path 在 Windows 上可能是反斜杠，拼接前统一） */
const skillDir = computed(() =>
  props.entry ? props.entry.path.replace(/[\\/]+$/, '') : '',
)
/**
 * 文件操作的目标工作区：用户级技能必须传空，否则 find_skill_dir 会先命中
 * 当前项目里的同名技能，读到/写错目录。新建时用当前工作区（项目作用域落盘用）。
 */
const cwd = computed(() => {
  if (!props.entry) return props.workspace
  return props.entry.scope === 'project' ? props.entry.cwd : ''
})

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '')
}

async function loadFiles(): Promise<void> {
  if (!props.entry) return
  const snapshot = await skillListFiles(props.entry.name, cwd.value || undefined)
  files.value = snapshot.files.filter((file) => file.path !== 'SKILL.md')
  backups.value = snapshot.backups
}

async function initialize(): Promise<void> {
  const target = props.entry
  if (target) {
    form.value = {
      name: target.name,
      title: target.title,
      description: target.description,
      content: '',
      scope: target.scope,
      tags: target.tags.join(', '),
      hidden: target.hidden,
    }
  } else {
    form.value = {
      name: props.draft?.name || '',
      title: props.draft?.title || '',
      description: props.draft?.description || '',
      content: props.draft?.content || '',
      scope: 'user',
      tags: '',
      hidden: false,
    }
    files.value = []
    backups.value = []
    return
  }

  loading.value = true
  try {
    const raw = await readCapabilityFile(`${skillDir.value}/SKILL.md`, cwd.value || undefined)
    form.value.content = splitFrontmatter(raw).body
    await loadFiles()
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    loading.value = false
  }
}

watch(visible, (open) => {
  if (open) void initialize()
})

watch(
  () => props.entry?.id,
  () => {
    if (visible.value) void initialize()
  },
)

async function save(): Promise<void> {
  const name = form.value.name.trim()
  const description = form.value.description.trim()
  const content = form.value.content.trim()
  if (!name || !description || !content) {
    toast(t('omp.flowRequired'), { type: 'error' })
    return
  }
  saving.value = true
  try {
    await saveSkill(
      name,
      description,
      content,
      form.value.hidden,
      form.value.scope,
      // 编辑已有 project 技能时要写回它自己的项目：props.workspace 是「当前打开的工作区」，
      // 用户可能在别的项目里打开流程库，用它会写到错的 .omp/skills
      form.value.scope === 'project' ? cwd.value || props.workspace : undefined,
    )
    toast(t('omp.flowSaved'), { type: 'success' })
    emit('saved', { name, title: form.value.title.trim() || name, tags: form.value.tags.trim(), scope: form.value.scope })
    visible.value = false
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    saving.value = false
  }
}

async function addAttachments(): Promise<void> {
  if (!props.entry || busyFile.value) return
  let paths: string[] = []
  try {
    paths = await pickFiles(t('omp.flowAddAttachment'))
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
    return
  }
  if (!paths.length) return
  busyFile.value = 'attach'
  try {
    for (const path of paths) {
      const fileName = path.split(/[\\/]/).pop() || `file-${Date.now()}`
      await skillWriteFile(props.entry.name, `scripts/${fileName}`, path, cwd.value || undefined)
    }
    await loadFiles()
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    busyFile.value = ''
  }
}

async function restore(backup: SkillBackupEntry): Promise<void> {
  if (!props.entry || busyFile.value) return
  const confirmed = await confirmDialog({
    title: t('omp.flowRestoreTitle'),
    message: t('omp.flowRestoreConfirm'),
    confirmButtonText: t('omp.flowRestore'),
  })
  if (!confirmed) return
  busyFile.value = backup.id
  try {
    await skillRestoreBackup(props.entry.name, backup.id, cwd.value || undefined)
    await initialize()
    toast(t('omp.flowRestored'), { type: 'success' })
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    busyFile.value = ''
  }
}

defineOptions({ name: 'FlowEditorDialog' })
</script>

<template>
  <MyDialog
    v-model="visible"
    :title="editingExisting ? t('omp.flowEdit') : t('omp.flowNew')"
    width="min(680px, calc(100vw - 48px))"
    body-max-height="calc(100vh - 240px)"
    body-scroll
  >
    <div class="flow-editor" v-loading="loading">
      <div class="editor-grid">
        <label class="field">
          <span class="field-label">{{ t('omp.flowName') }}</span>
          <el-input
            v-model="form.name"
            size="small"
            :disabled="editingExisting"
            :placeholder="t('omp.flowNamePlaceholder')"
          />
        </label>
        <label class="field">
          <span class="field-label">{{ t('omp.flowTitle') }}</span>
          <el-input v-model="form.title" size="small" :placeholder="t('omp.flowTitlePlaceholder')" />
        </label>
      </div>

      <label class="field">
        <span class="field-label">{{ t('omp.flowDesc') }}</span>
        <el-input v-model="form.description" size="small" :placeholder="t('omp.flowDescPlaceholder')" />
        <span class="field-tip">{{ t('omp.flowDescTip') }}</span>
      </label>

      <label class="field">
        <span class="field-label">{{ t('omp.flowContent') }}</span>
        <el-input
          v-model="form.content"
          type="textarea"
          :rows="10"
          size="small"
          :placeholder="t('omp.flowContentPlaceholder')"
        />
      </label>

      <div class="editor-grid">
        <label class="field">
          <span class="field-label">{{ t('omp.flowScope') }}</span>
          <el-select v-model="form.scope" size="small" :disabled="editingExisting">
            <el-option :label="t('omp.flowScopeUser')" value="user" />
            <el-option :label="t('omp.flowScopeProject')" value="project" :disabled="!workspace" />
          </el-select>
          <span class="field-tip">{{ t('omp.flowScopeTip') }}</span>
        </label>
        <label class="field">
          <span class="field-label">{{ t('omp.flowTags') }}</span>
          <el-input v-model="form.tags" size="small" :placeholder="t('omp.flowTagsPlaceholder')" />
        </label>
      </div>

      <el-checkbox v-model="form.hidden" size="small">{{ t('omp.flowHidden') }}</el-checkbox>

      <template v-if="editingExisting">
        <div class="section">
          <div class="section-head">
            <span class="field-label">{{ t('omp.flowAttachments') }}</span>
            <MyButton
              variant="secondary"
              size="small"
              :loading="busyFile === 'attach'"
              @click="addAttachments"
            >
              {{ t('omp.flowAddAttachment') }}
            </MyButton>
          </div>
          <p class="field-tip">{{ t('omp.flowAttachmentHint') }}</p>
          <ul v-if="files.length" class="file-list">
            <li v-for="file in files" :key="file.path" class="file-row">
              <span class="file-path">{{ file.path }}</span>
              <span class="file-meta">{{ formatFileSize(file.bytes) }} · {{ formatDateTime(file.mtimeMs) }}</span>
            </li>
          </ul>
          <p v-else class="field-tip">{{ t('omp.flowNoAttachments') }}</p>
        </div>

        <div class="section">
          <span class="field-label">{{ t('omp.flowBackups') }}</span>
          <ul v-if="backups.length" class="file-list">
            <li v-for="backup in backups" :key="backup.id" class="file-row">
              <span class="file-path">{{ backup.id }}</span>
              <span class="file-meta">{{ formatFileSize(backup.bytes) }}</span>
              <MyButton
                variant="ghost-primary"
                size="small"
                :loading="busyFile === backup.id"
                @click="restore(backup)"
              >
                {{ t('omp.flowRestore') }}
              </MyButton>
            </li>
          </ul>
          <p v-else class="field-tip">{{ t('omp.flowBackupEmpty') }}</p>
        </div>
      </template>
    </div>

    <template #footer>
      <MyButton v-if="editingExisting" variant="ghost-danger" @click="emit('dismiss')">
        {{ t('omp.flowRemove') }}
      </MyButton>
      <MyButton variant="secondary" @click="visible = false">{{ t('common.cancel') }}</MyButton>
      <MyButton variant="primary" :loading="saving" @click="save">{{ t('omp.flowSave') }}</MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.flow-editor {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.editor-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.field-label {
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.field-tip {
  margin: 0;
  font-size: $font-size-metadata;
  line-height: 1.5;
  color: var(--text-tertiary);
}

.section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.file-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.file-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: $fs-xs;
  min-height: 24px;
}

.file-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
  font-family: var(--font-mono, monospace);
}

.file-meta {
  color: var(--text-tertiary);
  white-space: nowrap;
}

@media (max-width: 560px) {
  .editor-grid {
    grid-template-columns: 1fr;
  }
}
</style>
