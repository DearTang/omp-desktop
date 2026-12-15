<script setup lang="ts">
/**
 * 反馈与建议（侧栏页脚信封入口）。
 *
 * 不做 myshell 那套「打包日志上传」：本项目没有反馈后端，与其自建上传通道，
 * 不如把**原始日志目录**直接交给用户 —— 弹窗给出一段可复制的诊断信息，
 * 用户粘到 Gitee Issue 里即可（透明、可核对，也不涉及隐私数据外传）。
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyCheckbox, MyDialog, toast } from '@/components/MyUI'
import { useOmpHealth } from '@/composables/useOmpHealth'
import { appLogDir, appLogTail, diagnosticsPreview, exportDiagnostics, openExternalUrl, openInApp } from '@/api/omp/commands'
import type { DiagnosticsPreview } from '@/api/omp/types'
import { APP_ISSUES_URL } from '@/config/appLinks'
import { isTauriRuntime } from '@/api/omp/bridge'
import { logError } from '@/services/logger'

defineOptions({ name: 'AppFeedbackDialog' })

const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{ (event: 'update:modelValue', value: boolean): void }>()

const { t } = useLocale()
const health = useOmpHealth()

const appVersion = __APP_VERSION__
const buildId = __APP_BUILD_ID__
const buildTime = __APP_BUILD_TIME__

const logDir = ref('')
const copied = ref(false)

/** 日志尾部：默认取 64KB，够覆盖最近一次故障的上下文，又不至于撑爆剪贴板 */
const LOG_TAIL_BYTES = 64 * 1024
const logTail = ref('')
const logTailTruncated = ref(false)
const logTailLoading = ref(false)
const logsCopied = ref(false)

const diagnosticsBundle = ref<DiagnosticsPreview | null>(null)
const diagnosticsLoading = ref(false)
const diagnosticsExporting = ref(false)
const cancelledLogIds = ref<Set<number>>(new Set())
const bundlePath = ref('')
const bundleFiles = ref(0)

/** 诊断信息：提 Issue 时贴上去，省去来回问版本/环境 */
const diagnostics = computed(() =>
  [
    `OMP Desktop ${appVersion}`,
    `buildId: ${buildId}`,
    `build: ${buildTime}`,
    `platform: ${typeof navigator === 'undefined' ? '' : navigator.userAgent}`,
    `omp CLI: ${health.current.value || 'unknown'}`,
    `logs: ${logDir.value || 'unknown'}`,
  ].join('\n'),
)

/** 诊断信息 + 日志尾部：一次复制即可提 Issue，不用再去目录里手抄 app.log */
const diagnosticsWithLog = computed(() =>
  logTail.value ? `${diagnostics.value}\n\n${logTail.value}` : diagnostics.value,
)

const includedLogCount = computed(() =>
  (diagnosticsBundle.value?.logs.length ?? 0) - cancelledLogIds.value.size,
)

const diagnosticsSummary = computed(() => {
  const bundle = diagnosticsBundle.value
  if (!bundle) return ''
  return JSON.stringify({
    version: bundle.version,
    buildId: bundle.buildId,
    platform: bundle.platform,
    events: bundle.eventsSummary,
    health: bundle.health,
  }, null, 2)
})

function toggleLog(id: number, included: boolean): void {
  const next = new Set(cancelledLogIds.value)
  if (included) next.delete(id)
  else next.add(id)
  cancelledLogIds.value = next
}

async function loadDiagnosticsPreview(): Promise<void> {
  if (!isTauriRuntime() || diagnosticsLoading.value) return
  diagnosticsLoading.value = true
  try {
    const preview = await diagnosticsPreview()
    if (!props.modelValue) return
    diagnosticsBundle.value = preview
    cancelledLogIds.value = new Set()
    bundlePath.value = ''
    bundleFiles.value = 0
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.feedbackDiagnosticsLoadFailed'), { type: 'warning' })
  } finally {
    diagnosticsLoading.value = false
  }
}

async function exportBundle(): Promise<void> {
  if (!diagnosticsBundle.value || diagnosticsExporting.value) return
  diagnosticsExporting.value = true
  try {
    const result = await exportDiagnostics(diagnosticsBundle.value, [...cancelledLogIds.value])
    if (!result.ok) throw new Error(result.error)
    bundlePath.value = result.path
    bundleFiles.value = result.files
    toast(t('omp.feedbackDiagnosticsExported', { path: result.path }), { type: 'success' })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.feedbackDiagnosticsExportFailed'), { type: 'warning' })
  } finally {
    diagnosticsExporting.value = false
  }
}

async function loadLogDir(): Promise<void> {
  if (!isTauriRuntime() || logDir.value) return
  try {
    logDir.value = await appLogDir()
  } catch {
    // 日志目录拿不到不影响反馈：诊断信息里留 unknown
  }
}

async function loadLogTail(): Promise<void> {
  if (!isTauriRuntime() || logTailLoading.value) return
  logTailLoading.value = true
  try {
    const tail = await appLogTail(LOG_TAIL_BYTES)
    logTail.value = tail.text
    logTailTruncated.value = tail.truncated
  } catch (error) {
    // 读不到日志不是致命问题：用户仍可复制诊断信息 + 手动开目录取
    logError('feedback', '读取日志尾部失败', { operation: 'log_tail_read', message: error instanceof Error ? error.message : String(error) })
    logTail.value = ''
  } finally {
    logTailLoading.value = false
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (!open) {
      copied.value = false
      logsCopied.value = false
      diagnosticsBundle.value = null
      cancelledLogIds.value = new Set()
      bundlePath.value = ''
      bundleFiles.value = 0
      return
    }
    void loadLogDir()
    // 每次打开都重取：弹窗关着的那段时间可能正好出了新故障
    void loadLogTail()
    void loadDiagnosticsPreview()
  },
  { immediate: true },
)

async function copyDiagnostics(): Promise<void> {
  try {
    await navigator.clipboard.writeText(diagnostics.value)
    copied.value = true
    toast(t('omp.feedbackCopied'), { type: 'success' })
  } catch {
    // 剪贴板不可用（权限/非安全上下文）：提示手动选中复制，不做静默失败
    toast(t('omp.feedbackCopyFailed'), { type: 'warning' })
  }
}

/** 复制「诊断信息 + 日志尾部」：把「把日志交给用户」真正做成一步可完成 */
async function copyLogs(): Promise<void> {
  if (!logTail.value) await loadLogTail()
  try {
    await navigator.clipboard.writeText(diagnosticsWithLog.value)
    logsCopied.value = true
    toast(t('omp.feedbackLogsCopied'), { type: 'success' })
  } catch {
    toast(t('omp.feedbackCopyFailed'), { type: 'warning' })
  }
}

async function openLogs(): Promise<void> {
  if (!logDir.value) await loadLogDir()
  if (!logDir.value) {
    toast(t('omp.feedbackLogUnavailable'), { type: 'warning' })
    return
  }
  try {
    await openInApp('explorer', logDir.value)
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.appOpenFailed'), { type: 'warning' })
  }
}

async function openIssue(): Promise<void> {
  try {
    await openExternalUrl(APP_ISSUES_URL)
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.appOpenFailed'), { type: 'warning' })
  }
}

function close(): void {
  emit('update:modelValue', false)
}
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="t('omp.feedbackTitle')"
    size="md"
    dismissable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p class="fb-hint">{{ t('omp.feedbackHint') }}</p>

    <textarea class="fb-diag" readonly :value="diagnostics" rows="5" @focus="($event.target as HTMLTextAreaElement).select()" />

    <p class="fb-note">{{ t('omp.feedbackNote') }}</p>

    <details class="fb-log" open>
      <summary>{{ t('omp.feedbackDiagnosticsPreview') }}</summary>
      <p v-if="diagnosticsLoading" class="fb-log-hint">{{ t('omp.feedbackDiagnosticsLoading') }}</p>
      <template v-else-if="diagnosticsBundle">
        <textarea class="fb-diag fb-log-body" readonly :value="diagnosticsSummary" rows="8" />
        <p class="fb-log-hint">
          {{ t('omp.feedbackDiagnosticsWindow', { since: diagnosticsBundle.since }) }}
          {{ t('omp.feedbackDiagnosticsSelect', { included: includedLogCount, total: diagnosticsBundle.logs.length }) }}
        </p>
        <p v-if="diagnosticsBundle.truncated" class="fb-log-hint">{{ t('omp.feedbackDiagnosticsTruncated') }}</p>
        <p v-if="bundlePath" class="fb-log-hint">{{ t('omp.feedbackDiagnosticsSaved', { path: bundlePath, files: bundleFiles }) }}</p>
        <div class="fb-diagnostic-logs">
          <!-- MyCheckbox 自身渲染 label：外层再用 label 会嵌套 label，读屏名称与点击区域都会错乱 -->
          <div v-for="entry in diagnosticsBundle.logs" :key="entry.id" class="fb-diagnostic-log">
            <MyCheckbox
              :model-value="!cancelledLogIds.has(entry.id)"
              :aria-label="t('omp.feedbackDiagnosticsIncludeLog')"
              @update:model-value="toggleLog(entry.id, $event === true)"
            />
            <span class="fb-log-meta">[{{ entry.timestamp }}] [{{ entry.level }}] {{ entry.source }}</span>
            <span class="fb-log-text">{{ entry.text }}</span>
          </div>
        </div>
      </template>
      <p v-else class="fb-log-hint">{{ t('omp.feedbackDiagnosticsLoadFailed') }}</p>
    </details>

    <details class="fb-log">
      <summary>{{ t('omp.feedbackLogPreview') }}</summary>
      <p v-if="logTailLoading" class="fb-log-hint">{{ t('omp.feedbackLogLoading') }}</p>
      <p v-else-if="!logTail" class="fb-log-hint">{{ t('omp.feedbackLogEmpty') }}</p>
      <template v-else>
        <textarea
          class="fb-diag fb-log-body"
          readonly
          :value="logTail"
          rows="8"
          @focus="($event.target as HTMLTextAreaElement).select()"
        />
        <p v-if="logTailTruncated" class="fb-log-hint">{{ t('omp.feedbackLogTruncated') }}</p>
      </template>
    </details>

    <template #footer>
      <MyButton variant="secondary" outline @click="copyDiagnostics">
        {{ copied ? t('omp.feedbackCopiedShort') : t('omp.feedbackCopy') }}
      </MyButton>
      <MyButton variant="secondary" outline :loading="logTailLoading" @click="copyLogs">
        {{ logsCopied ? t('omp.feedbackLogsCopiedShort') : t('omp.feedbackCopyLogs') }}
      </MyButton>
      <MyButton variant="secondary" outline @click="openLogs">
        {{ t('omp.feedbackOpenLogs') }}
      </MyButton>
      <MyButton
        variant="secondary"
        outline
        :loading="diagnosticsExporting"
        :disabled="!diagnosticsBundle"
        @click="exportBundle"
      >
        {{ t('omp.feedbackExportDiagnostics') }}
      </MyButton>
      <MyButton variant="primary" @click="openIssue">
        {{ t('omp.feedbackOpenIssue') }}
      </MyButton>
      <MyButton variant="secondary" @click="close">
        {{ t('omp.aboutClose') }}
      </MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
/* 用户逐条审核诊断日志：时间/级别与正文分开，正文允许换行。 */
.fb-diagnostic-logs {
  margin-top: $space-2;
  max-height: 280px;
  overflow: auto;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
}

.fb-diagnostic-log {
  display: flex;
  gap: $space-2;
  padding: $space-2;
  border-bottom: 1px solid var(--border-subtle);
  font-size: $fs-xs;
  align-items: flex-start;

  &:last-child {
    border-bottom: 0;
  }
}

.fb-log-meta {
  flex: 0 0 auto;
  color: var(--text-tertiary);
  font-family: $font-mono;
}

.fb-log-text {
  color: var(--text-secondary);
  font-family: $font-mono;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.fb-hint {
  margin: 0 0 $space-2;
  font-size: $fs-sm;
  color: var(--text-secondary);
}

/* 只读诊断块：点一下全选，方便手动复制（剪贴板不可用时的退路） */
.fb-diag {
  width: 100%;
  box-sizing: border-box;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-family: $font-mono;
  font-size: $fs-xs;
  line-height: 1.6;
  resize: vertical;
}

.fb-note {
  margin: $space-2 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 日志预览：默认收起（内容有 64KB），需要时展开看或手动选中复制 */
.fb-log {
  margin: $space-2 0 0;

  & > summary {
    cursor: pointer;
    font-size: $fs-sm;
    color: var(--text-secondary);
    user-select: none;
  }
}

.fb-log-body {
  margin-top: $space-2;
  max-height: 240px;
  overflow: auto;
}

.fb-log-hint {
  margin: $space-2 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}
</style>
