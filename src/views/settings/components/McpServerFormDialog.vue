<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, toast } from '@/components/MyUI'
import type { McpServerEntry } from '@/api/omp/types'
import type { McpServerDraft } from '@/api/omp/commands'
import { formatMcpArgs, parseMcpArgs } from './mcp-args'

const props = defineProps<{
  modelValue: boolean
  entry: McpServerEntry | null
  canUseProjectScope: boolean
  workspaceLabel: string
}>()
const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  submit: [draft: McpServerDraft]
}>()

const { t } = useLocale()
const isEditing = computed(() => Boolean(props.entry))
const title = computed(() => (isEditing.value ? t('omp.mcpEditTitle') : t('omp.mcpNew')))
const draft = ref({
  name: '',
  transport: 'stdio' as McpServerDraft['transport'],
  command: '',
  args: '',
  url: '',
  env: '',
  scope: 'user' as 'user' | 'project',
})

function transportOf(entry: McpServerEntry): McpServerDraft['transport'] {
  if (entry.transport === 'stdio') return 'stdio'
  if (entry.transport === 'sse') return 'sse'
  return 'http'
}

watch(
  () => [props.modelValue, props.entry] as const,
  ([visible, entry]) => {
    if (!visible) return
    draft.value = entry
      ? {
          name: entry.name,
          transport: transportOf(entry),
          command: entry.command ?? '',
          args: formatMcpArgs(entry.args),
          url: entry.url ?? '',
          env: '',
          scope: entry.source === 'project' ? 'project' : 'user',
        }
      : {
          name: '',
          transport: 'stdio',
          command: '',
          args: '',
          url: '',
          env: '',
          scope: props.canUseProjectScope ? 'project' : 'user',
        }
  },
  { immediate: true },
)

function close() {
  emit('update:modelValue', false)
}

function submit() {
  const name = draft.value.name.trim()
  if (!name || (draft.value.transport === 'stdio' && !draft.value.command.trim()) || (draft.value.transport !== 'stdio' && !draft.value.url.trim())) {
    toast(t('omp.mcpRequired'), { type: 'warning' })
    return
  }
  if (draft.value.scope === 'project' && !props.canUseProjectScope) {
    toast(t('omp.mcpScopeNeedsWorkspace'), { type: 'warning' })
    return
  }
  const env: Record<string, string> = {}
  const dropped: string[] = []
  for (const line of draft.value.env.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) {
      dropped.push(trimmed)
      continue
    }
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim()
  }
  if (dropped.length) {
    toast(t('omp.mcpEnvInvalid', { lines: dropped.join('、') }), { type: 'warning' })
    return
  }
  emit('submit', {
    name,
    transport: draft.value.transport,
    command: draft.value.command.trim() || undefined,
    args: parseMcpArgs(draft.value.args),
    url: draft.value.url.trim() || undefined,
    env: Object.keys(env).length ? env : undefined,
    scope: draft.value.scope,
  })
}
</script>

<template>
  <MyDialog :model-value="modelValue" :title="title" width="560px" append-to-body dismissable @update:model-value="emit('update:modelValue', $event)">
    <el-form label-width="92px">
      <el-form-item :label="t('omp.mcpName')" required>
        <el-input v-model="draft.name" :disabled="isEditing" :placeholder="t('omp.mcpNamePlaceholder')" />
        <p v-if="isEditing" class="form-hint">{{ t('omp.mcpNameReadonlyHint') }}</p>
      </el-form-item>
      <el-form-item :label="t('omp.mcpTransport')">
        <el-radio-group v-model="draft.transport">
          <el-radio value="stdio">stdio</el-radio>
          <el-radio value="http">http</el-radio>
          <el-radio v-if="entry?.transport === 'sse'" value="sse">sse</el-radio>
        </el-radio-group>
      </el-form-item>
      <el-form-item :label="t('omp.mcpScope')">
        <el-radio-group v-model="draft.scope" :disabled="isEditing">
          <el-radio value="user">{{ t('omp.capSourceUser') }}</el-radio>
          <el-radio value="project" :disabled="!canUseProjectScope">{{ t('omp.capSourceProject') }}</el-radio>
        </el-radio-group>
        <p v-if="isEditing" class="form-hint">{{ t('omp.mcpScopeReadonlyHint') }}</p>
        <p v-else class="block-hint">
          {{ draft.scope === 'project' ? t('omp.mcpScopeProjectHint', { workspace: workspaceLabel }) : t('omp.mcpScopeUserHint') }}
        </p>
      </el-form-item>
      <template v-if="draft.transport === 'stdio'">
        <el-form-item :label="t('omp.mcpCommand')" required>
          <el-input v-model="draft.command" :placeholder="t('omp.mcpCommandPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('omp.mcpArgs')">
          <el-input v-model="draft.args" :placeholder="t('omp.mcpArgsPlaceholder')" />
        </el-form-item>
      </template>
      <el-form-item v-else :label="t('omp.mcpUrl')" required>
        <el-input v-model="draft.url" :placeholder="t('omp.mcpUrlPlaceholder')" />
      </el-form-item>
      <el-form-item :label="t('omp.mcpEnv')">
        <el-input v-model="draft.env" type="textarea" :rows="3" :placeholder="t('omp.mcpEnvPlaceholder')" />
        <p v-if="isEditing" class="form-hint">{{ t('omp.mcpEnvPreserveHint') }}</p>
      </el-form-item>
      <p v-if="isEditing" class="preserve-hint">{{ t('omp.mcpPreserveHiddenConfig') }}</p>
    </el-form>
    <template #footer>
      <MyButton @click="close">{{ t('common.cancel') }}</MyButton>
      <MyButton variant="primary" @click="submit">{{ t('common.confirm') }}</MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.form-hint,
.block-hint,
.preserve-hint {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-tertiary);
}

.preserve-hint {
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-elevated);
}
</style>
