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
import { MyButton, MyDialog, toast } from '@/components/MyUI'
import { useOmpHealth } from '@/composables/useOmpHealth'
import { appLogDir, appLogTail, openExternalUrl, openInApp } from '@/api/omp/commands'
import { APP_ISSUES_URL } from '@/config/appLinks'
import { isTauriRuntime } from '@/api/omp/bridge'
import { logError } from '@/services/logger'

defineOptions({ name: 'AppFeedbackDialog' })

const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{ (event: 'update:modelValue', value: boolean): void }>()

const { t } = useLocale()
const health = useOmpHealth()

const appVersion = __APP_VERSION__
const buildTime = __APP_BUILD_TIME__

const logDir = ref('')
const copied = ref(false)

/** 日志尾部：默认取 64KB，够覆盖最近一次故障的上下文，又不至于撑爆剪贴板 */
const LOG_TAIL_BYTES = 64 * 1024
const logTail = ref('')
const logTailTruncated = ref(false)
const logTailLoading = ref(false)
const logsCopied = ref(false)

/** 诊断信息：提 Issue 时贴上去，省去来回问版本/环境 */
const diagnostics = computed(() =>
  [
    `OMP Desktop ${appVersion}`,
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
    logError('feedback', '读取日志尾部失败', { message: error instanceof Error ? error.message : String(error) })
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
      return
    }
    void loadLogDir()
    // 每次打开都重取：弹窗关着的那段时间可能正好出了新故障
    void loadLogTail()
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
      <MyButton variant="secondary" outline size="small" @click="copyDiagnostics">
        {{ copied ? t('omp.feedbackCopiedShort') : t('omp.feedbackCopy') }}
      </MyButton>
      <MyButton variant="secondary" outline size="small" :loading="logTailLoading" @click="copyLogs">
        {{ logsCopied ? t('omp.feedbackLogsCopiedShort') : t('omp.feedbackCopyLogs') }}
      </MyButton>
      <MyButton variant="secondary" outline size="small" @click="openLogs">
        {{ t('omp.feedbackOpenLogs') }}
      </MyButton>
      <MyButton variant="primary" size="small" @click="openIssue">
        {{ t('omp.feedbackOpenIssue') }}
      </MyButton>
      <MyButton variant="secondary" size="small" @click="close">
        {{ t('omp.aboutClose') }}
      </MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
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
