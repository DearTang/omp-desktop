<script setup lang="ts">
/**
 * 自定义工具管理：`<cfg>/tools/*`。
 *
 * 支持三种形态（对齐 omp discovery 的原生 provider）：
 * - `*.json`：`{ name, description }` 声明式定义；
 * - `*.md`：frontmatter `name` / `description` 的声明式定义；
 * - `*.ts|js|sh|bash|py` 或 `<name>/index.ts` 子目录：可执行工具模块。
 *
 * 禁用写 config.yml `disabledExtensions` 的 `tool:<name>`。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MySelect, confirmDialog, toast } from '@/components/MyUI'
import type { ResourceEntry } from '@/api/omp/types'
import { deleteResource, listCapabilities, saveTool, setResourceEnabled } from '@/api/omp/commands'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import ResourceListPanel from './ResourceListPanel.vue'
import { useWorkspaceScopedRefresh } from '@/composables/useWorkspaceScopedRefresh'

defineOptions({ name: 'ToolsPanel' })

type ToolKind = 'json' | 'md' | 'script'

const { t } = useLocale()
const settings = useOmpSettingsStore()

const entries = ref<ResourceEntry[]>([])
const loading = ref(false)
const loadError = ref('')
const busy = ref('')

const dialogVisible = ref(false)
const draft = ref<{ name: string; kind: ToolKind; description: string; content: string }>({
  name: '',
  kind: 'json',
  description: '',
  content: '',
})

const countText = computed(() => t('omp.toolInstalled', { n: entries.value.length }))

const kindOptions = computed(() => [
  { label: t('omp.toolKindJson'), value: 'json' },
  { label: t('omp.toolKindMd'), value: 'md' },
  { label: t('omp.toolKindScript'), value: 'script' },
])

/** JSON 形态由 Rust 侧按 name/description 生成，不需要用户写正文 */
const showContent = computed(() => draft.value.kind !== 'json')

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const generation = useWorkspaceScopedRefresh(refresh)

async function refresh(): Promise<void> {
  const current = generation()
  loading.value = true
  loadError.value = ''
  try {
    const snapshot = await listCapabilities(settings.activeWorkspace || undefined)
    if (current !== generation()) return // 已被工作区切换后的请求取代，丢弃迟到结果
    entries.value = snapshot.tools
  } catch (error) {
    if (current !== generation()) return
    loadError.value = messageOf(error)
  } finally {
    if (current !== generation()) return
    loading.value = false
  }
}

function openCreate(): void {
  draft.value = { name: '', kind: 'json', description: '', content: '' }
  dialogVisible.value = true
}

async function confirmSave(): Promise<void> {
  const name = draft.value.name.trim()
  const description = draft.value.description.trim()
  if (!name || (draft.value.kind !== 'script' && !description)) {
    toast(t('omp.toolRequired'), { type: 'warning' })
    return
  }
  try {
    await saveTool({
      name,
      kind: draft.value.kind,
      description,
      content: draft.value.content,
      scope: 'user',
      cwd: settings.activeWorkspace || undefined,
    })
    dialogVisible.value = false
    toast(t('omp.toolSaved'), { type: 'success' })
    await refresh()
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  }
}

async function toggle(entry: ResourceEntry, enabled: boolean): Promise<void> {
  busy.value = t('omp.resToggling')
  try {
    await setResourceEnabled(entry.extensionId, enabled)
    await refresh()
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    busy.value = ''
  }
}

async function remove(entry: ResourceEntry): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.toolRemoveTitle'),
    message: t('omp.toolRemoveConfirm', { name: entry.name }),
    type: 'warning',
  })
  if (!confirmed) return
  busy.value = t('omp.resDeleting')
  try {
    await deleteResource(entry.path, settings.activeWorkspace || undefined)
    toast(t('omp.toolRemoved'), { type: 'info' })
    await refresh()
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    busy.value = ''
  }
}
</script>

<template>
  <div>
    <ResourceListPanel
      :title="t('omp.settingsTools')"
      :entries="entries"
      :loading="loading"
      :error="loadError"
      :busy="busy"
      :empty-text="t('omp.toolEmpty')"
      :create-label="t('omp.toolNew')"
      :count-text="countText"
      variant="tool"
      @create="openCreate"
      @refresh="refresh"
      @toggle="toggle"
      @remove="remove"
    />

    <MyDialog v-model="dialogVisible" :title="t('omp.toolNew')" width="620px" appendToBody dismissable>
      <el-form label-width="104px">
        <el-form-item :label="t('omp.toolName')" required>
          <el-input v-model="draft.name" :placeholder="t('omp.toolNamePlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('omp.toolKind')">
          <MySelect v-model="draft.kind" :options="kindOptions" class="dialog-select" />
        </el-form-item>
        <el-form-item :label="t('omp.toolDesc')" :required="draft.kind !== 'script'">
          <el-input v-model="draft.description" :placeholder="t('omp.toolDescPlaceholder')" />
        </el-form-item>
        <el-form-item v-if="showContent" :label="t('omp.toolContent')">
          <el-input v-model="draft.content" type="textarea" :rows="10" class="tool-editor" />
        </el-form-item>
      </el-form>
      <p class="dialog-hint">{{ t('omp.toolHint') }}</p>
      <template #footer>
        <MyButton @click="dialogVisible = false">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" @click="confirmSave">{{ t('common.confirm') }}</MyButton>
      </template>
    </MyDialog>
  </div>
</template>

<style scoped lang="scss">
.dialog-select {
  width: 100%;
}

.dialog-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.tool-editor :deep(textarea) {
  font-family: $font-mono;
  font-size: $fs-xs;
}
</style>
