<script setup lang="ts">
/**
 * 斜杠命令管理：`<cfg>/commands/*.md`（frontmatter：description / argumentHint）。
 *
 * `<cfg>` = user 层 ~/.omp/agent、project 层 <cwd>/.omp；禁用写 config.yml
 * `disabledExtensions` 的 `slash-command:<name>`（omp capability 通用禁用表）。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import {
  MyDialog,
  MyForm,
  MyFormItem,
  MyInput,
  MyTextArea,
  MyButton,
  confirmDialog,
  toast,
} from '@/components/MyUI'
import type { ResourceEntry } from '@/api/omp/types'
import { deleteResource, listCapabilities, saveCommand, setResourceEnabled } from '@/api/omp/commands'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import ResourceListPanel from './ResourceListPanel.vue'
import { useWorkspaceScopedRefresh } from '@/composables/useWorkspaceScopedRefresh'

defineOptions({ name: 'CommandsPanel' })

const { t } = useLocale()
const settings = useOmpSettingsStore()

const entries = ref<ResourceEntry[]>([])
const loading = ref(false)
const loadError = ref('')
const busy = ref('')

const dialogVisible = ref(false)
const draft = ref({ name: '', description: '', argumentHint: '', content: '' })

const countText = computed(() => t('omp.cmdInstalled', { n: entries.value.length }))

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
    entries.value = snapshot.commands
  } catch (error) {
    if (current !== generation()) return
    loadError.value = messageOf(error)
  } finally {
    if (current !== generation()) return
    loading.value = false
  }
}

function openCreate(): void {
  draft.value = { name: '', description: '', argumentHint: '', content: '' }
  dialogVisible.value = true
}

async function confirmSave(): Promise<void> {
  const name = draft.value.name.trim()
  const description = draft.value.description.trim()
  if (!name || !description) {
    toast(t('omp.cmdRequired'), { type: 'warning' })
    return
  }
  try {
    await saveCommand({
      name,
      description,
      argumentHint: draft.value.argumentHint,
      content: draft.value.content,
      scope: 'user',
      cwd: settings.activeWorkspace || undefined,
    })
    dialogVisible.value = false
    toast(t('omp.cmdSaved'), { type: 'success' })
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
    title: t('omp.cmdRemoveTitle'),
    message: t('omp.cmdRemoveConfirm', { name: entry.name }),
    type: 'warning',
  })
  if (!confirmed) return
  busy.value = t('omp.resDeleting')
  try {
    await deleteResource(entry.path, settings.activeWorkspace || undefined)
    toast(t('omp.cmdRemoved'), { type: 'info' })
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
      :title="t('omp.settingsCommands')"
      :entries="entries"
      :loading="loading"
      :error="loadError"
      :busy="busy"
      :empty-text="t('omp.cmdEmpty')"
      :create-label="t('omp.cmdNew')"
      :count-text="countText"
      variant="command"
      @create="openCreate"
      @refresh="refresh"
      @toggle="toggle"
      @remove="remove"
    />

    <MyDialog v-model="dialogVisible" :title="t('omp.cmdNew')" size="sm" body-scroll>
      <MyForm label-position="top">
        <MyFormItem :label="t('omp.cmdName')" required>
          <MyInput v-model="draft.name" :placeholder="t('omp.cmdNamePlaceholder')" />
        </MyFormItem>
        <MyFormItem :label="t('omp.cmdDesc')" required>
          <MyInput v-model="draft.description" :placeholder="t('omp.cmdDescPlaceholder')" />
        </MyFormItem>
        <MyFormItem :label="t('omp.cmdArgHint')">
          <MyInput v-model="draft.argumentHint" :placeholder="t('omp.cmdArgHintPlaceholder')" />
        </MyFormItem>
        <MyFormItem :label="t('omp.cmdContent')">
          <MyTextArea v-model="draft.content" :rows="7" :placeholder="t('omp.cmdContentPlaceholder')" />
        </MyFormItem>
      </MyForm>
      <template #footer>
        <MyButton variant="secondary" @click="dialogVisible = false">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" @click="confirmSave">{{ t('common.confirm') }}</MyButton>
      </template>
    </MyDialog>
  </div>
</template>
