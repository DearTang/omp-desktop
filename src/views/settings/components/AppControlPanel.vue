<script setup lang="ts">
/**
 * 「应用接口」设置页：应用控制工具的总开关、写操作开关、系统级动作开关、
 * 状态文件真相来源与迁移/只读状态、最近审计日志。
 */
import { computed, onMounted, ref } from 'vue'
import { invokeCommand, isTauriRuntime } from '@/api/omp/bridge'
import { confirmDialog, MyButton, MyToggle, toast } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { appStateRuntime, refreshAppStateStatus } from '@/services/omp/app-state'
import { logWarn } from '@/services/logger'

defineOptions({ name: 'AppControlPanel' })

interface AppControlSettings {
  enabled: boolean
  writeEnabled: boolean
  adminEnabled: boolean
}

interface AppStateStatus {
  dir: string
  readOnly: boolean
  schemaVersion: number
  lockPid: number | null
  lastError: string | null
  files: string[]
}

interface AuditEntry {
  ts: number
  tabId: string
  action: string
  risk: string
  outcome: string
  error?: string | null
  args?: unknown
  durationMs?: number
}

const { t } = useLocale()
const available = computed(() => isTauriRuntime() || import.meta.env.DEV)
const settings = ref<AppControlSettings>({ enabled: true, writeEnabled: true, adminEnabled: false })
const status = ref<AppStateStatus | null>(null)
const audit = ref<AuditEntry[]>([])
const loading = ref(true)
const saving = ref(false)
const loadFailed = ref(false)
const errorText = ref('')

const sourceText = computed(() => {
  if (appStateRuntime.source === 'file') return t('omp.appControlSourceFile')
  if (appStateRuntime.source === 'legacy') return t('omp.appControlSourceLegacy')
  return t('omp.appControlSourceNone')
})

async function loadAll(): Promise<void> {
  if (!isTauriRuntime()) {
    loading.value = false
    return
  }
  loading.value = true
  loadFailed.value = false
  try {
    const [current, stateStatus, entries] = await Promise.all([
      invokeCommand<AppControlSettings>('app_control_settings_get'),
      invokeCommand<AppStateStatus>('app_state_status'),
      invokeCommand<AuditEntry[]>('app_control_audit_tail', { limit: 30 }),
    ])
    settings.value = current
    status.value = stateStatus
    audit.value = Array.isArray(entries) ? entries : []
    await refreshAppStateStatus()
  } catch (error) {
    loadFailed.value = true
    errorText.value = error instanceof Error ? error.message : String(error)
  } finally {
    loading.value = false
  }
}

async function update(patch: Partial<AppControlSettings>): Promise<void> {
  if (saving.value || loadFailed.value) return
  const next = { ...settings.value, ...patch }
  settings.value = next
  saving.value = true
  errorText.value = ''
  try {
    settings.value = await invokeCommand<AppControlSettings>('app_control_settings_set', {
      settings: next,
    })
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error)
    await loadAll()
  } finally {
    saving.value = false
  }
}

async function clearAudit(): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.appControlAuditClearTitle'),
    message: t('omp.appControlAuditClearConfirm'),
    type: 'warning',
  })
  if (!confirmed) return
  try {
    await invokeCommand('app_control_audit_clear')
    audit.value = []
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    logWarn('appControl', '清空审计日志失败', { message: reason })
    toast(t('common.actionFailed', { reason }), { type: 'error' })
  }
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString()
}

onMounted(() => {
  void loadAll()
})
</script>

<template>
  <section v-if="available" class="settings-block app-control-panel">
    <h2 class="block-title">{{ t('omp.settingsAppControl') }}</h2>
    <p class="block-hint">{{ t('omp.appControlEnabledHint') }}</p>

    <div class="field-row">
      <span class="field-label">{{ t('omp.appControlEnabled') }}</span>
      <div class="field-control">
        <MyToggle
          :model-value="settings.enabled"
          size="small"
          :disabled="loading || saving || loadFailed || !isTauriRuntime()"
          :aria-label="t('omp.appControlEnabled')"
          @update:model-value="(value) => update({ enabled: Boolean(value) })"
        />
      </div>
    </div>

    <div class="field-row">
      <span class="field-label">{{ t('omp.appControlWrite') }}</span>
      <div class="field-control">
        <MyToggle
          :model-value="settings.writeEnabled"
          size="small"
          :disabled="loading || saving || loadFailed || !settings.enabled || !isTauriRuntime()"
          :aria-label="t('omp.appControlWrite')"
          @update:model-value="(value) => update({ writeEnabled: Boolean(value) })"
        />
      </div>
    </div>
    <p class="block-hint">{{ t('omp.appControlWriteHint') }}</p>

    <div class="field-row">
      <span class="field-label">{{ t('omp.appControlAdmin') }}</span>
      <div class="field-control">
        <MyToggle
          :model-value="settings.adminEnabled"
          size="small"
          :disabled="loading || saving || loadFailed || !settings.enabled || !isTauriRuntime()"
          :aria-label="t('omp.appControlAdmin')"
          @update:model-value="(value) => update({ adminEnabled: Boolean(value) })"
        />
      </div>
    </div>
    <p class="block-hint">{{ t('omp.appControlAdminHint') }}</p>

    <p v-if="errorText" class="block-hint app-control-error" role="alert">
      {{ t(loadFailed ? 'omp.appControlLoadFailed' : 'omp.appControlSaveFailed', { error: errorText }) }}
    </p>

    <h2 class="block-title">{{ t('omp.appControlStateTitle') }}</h2>
    <div class="field-row">
      <span class="field-label">{{ t('omp.appControlSource') }}</span>
      <span class="field-control">{{ sourceText }}</span>
    </div>
    <div v-if="status" class="field-row">
      <span class="field-label">{{ t('omp.appControlDir') }}</span>
      <span class="field-control">{{ status.dir || '—' }}</span>
    </div>
    <p v-if="appStateRuntime.readOnly || status?.readOnly" class="block-hint app-control-error">
      {{ t('omp.appControlReadOnly') }}
    </p>
    <p v-if="appStateRuntime.lastError || status?.lastError" class="block-hint app-control-error">
      {{ appStateRuntime.lastError || status?.lastError }}
    </p>

    <h2 class="block-title">{{ t('omp.appControlAuditTitle') }}</h2>
    <p v-if="!audit.length" class="block-hint">{{ t('omp.appControlAuditEmpty') }}</p>
    <ul v-else class="app-control-audit">
      <li v-for="(entry, index) in audit" :key="`${entry.ts}-${index}`" class="app-control-audit-row">
        <span class="app-control-audit-time">{{ formatTime(entry.ts) }}</span>
        <span class="app-control-audit-action">{{ entry.action }}</span>
        <span class="app-control-audit-risk">{{ entry.risk }}</span>
        <span :class="['app-control-audit-outcome', { 'is-error': entry.outcome !== 'ok' }]">
          {{ entry.outcome }}{{ entry.error ? `：${entry.error}` : '' }}
        </span>
      </li>
    </ul>
    <div v-if="audit.length" class="app-control-audit-actions">
      <MyButton variant="ghost-danger" size="small" @click="clearAudit">
        {{ t('omp.appControlAuditClear') }}
      </MyButton>
    </div>
  </section>
</template>

<style scoped lang="scss">
.app-control-panel {
  .block-title {
    margin-top: 16px;
  }
}

.app-control-error {
  color: var(--danger);
}

.app-control-audit {
  list-style: none;
  margin: 8px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 280px;
  overflow: auto;
}

.app-control-audit-row {
  display: grid;
  grid-template-columns: auto minmax(160px, auto) 70px 1fr;
  gap: 10px;
  align-items: baseline;
  font-size: $fs-xs;
  color: var(--text-secondary);
  word-break: break-word;
}

.app-control-audit-action {
  font-family: var(--font-mono, monospace);
  color: var(--text-primary);
}

.app-control-audit-outcome.is-error {
  color: var(--danger);
}

.app-control-audit-actions {
  margin-top: 8px;
}
</style>
