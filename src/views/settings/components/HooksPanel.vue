<script setup lang="ts">
/**
 * 钩子管理：`<cfg>/hooks/pre/<tool>.<ext>` 与 `<cfg>/hooks/post/<tool>.<ext>`。
 *
 * 文件名去掉扩展名即目标工具名（`*` 表示所有工具），脚本在工具执行前后被调用；
 * 禁用写 config.yml `disabledExtensions` 的 `hook:<type>:<tool>:<文件名>`。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MySelect, confirmDialog, toast } from '@/components/MyUI'
import type { ResourceEntry } from '@/api/omp/types'
import { deleteResource, listCapabilities, saveHook, setResourceEnabled } from '@/api/omp/commands'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import ResourceListPanel from './ResourceListPanel.vue'
import { useWorkspaceScopedRefresh } from '@/composables/useWorkspaceScopedRefresh'

defineOptions({ name: 'HooksPanel' })

const { t } = useLocale()
const settings = useOmpSettingsStore()

const entries = ref<ResourceEntry[]>([])
const loading = ref(false)
const loadError = ref('')
const busy = ref('')

const dialogVisible = ref(false)
const draft = ref({ hookType: 'pre', tool: '', content: '' })

const countText = computed(() => t('omp.hookInstalled', { n: entries.value.length }))

const hookTypeOptions = computed(() => [
  { label: t('omp.hookTypePre'), value: 'pre' },
  { label: t('omp.hookTypePost'), value: 'post' },
])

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
    entries.value = snapshot.hooks
  } catch (error) {
    if (current !== generation()) return
    loadError.value = messageOf(error)
  } finally {
    if (current !== generation()) return
    loading.value = false
  }
}

function openCreate(): void {
  draft.value = { hookType: 'pre', tool: '', content: '#!/bin/sh\n# 环境变量由 omp 注入；退出码非 0 可阻止（pre）或标记失败（post）\n' }
  dialogVisible.value = true
}

async function confirmSave(): Promise<void> {
  const tool = draft.value.tool.trim()
  if (!tool) {
    toast(t('omp.hookRequired'), { type: 'warning' })
    return
  }
  try {
    await saveHook({
      hookType: draft.value.hookType === 'post' ? 'post' : 'pre',
      tool,
      content: draft.value.content,
      scope: 'user',
      cwd: settings.activeWorkspace || undefined,
    })
    dialogVisible.value = false
    toast(t('omp.hookSaved'), { type: 'success' })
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
    title: t('omp.hookRemoveTitle'),
    message: t('omp.hookRemoveConfirm', { name: entry.name }),
    type: 'warning',
  })
  if (!confirmed) return
  busy.value = t('omp.resDeleting')
  try {
    await deleteResource(entry.path, settings.activeWorkspace || undefined)
    toast(t('omp.hookRemoved'), { type: 'info' })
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
      :title="t('omp.settingsHooks')"
      :entries="entries"
      :loading="loading"
      :error="loadError"
      :busy="busy"
      :empty-text="t('omp.hookEmpty')"
      :create-label="t('omp.hookNew')"
      :count-text="countText"
      variant="hook"
      @create="openCreate"
      @refresh="refresh"
      @toggle="toggle"
      @remove="remove"
    />

    <MyDialog v-model="dialogVisible" :title="t('omp.hookNew')" width="620px" appendToBody dismissable>
      <el-form label-width="104px">
        <el-form-item :label="t('omp.hookType')">
          <MySelect v-model="draft.hookType" :options="hookTypeOptions" class="dialog-select" />
        </el-form-item>
        <el-form-item :label="t('omp.hookTool')" required>
          <el-input v-model="draft.tool" :placeholder="t('omp.hookToolPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('omp.hookContent')">
          <el-input v-model="draft.content" type="textarea" :rows="10" class="hook-editor" />
        </el-form-item>
      </el-form>
      <p class="dialog-hint">{{ t('omp.hookHint') }}</p>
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

.hook-editor :deep(textarea) {
  font-family: $font-mono;
  font-size: $fs-xs;
}
</style>
