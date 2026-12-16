<script setup lang="ts">
/**
 * 应用控制动作的原生弹窗宿主（仅主窗挂载）：
 * - confirm：敏感写、普通档写、永久删除的桌面确认；
 * - secret：供应商密钥输入，值直接回传 Rust，不进对话/日志/返回值；
 * - activeSessions：静默查询会话是否在运行（不弹窗，立即用会话注册表回答）。
 *
 * 请求来自 Rust `app-control-ui-request` 事件，结果经 `app_control_ui_resolve`
 * 回传；超时由 Rust 侧按拒绝处理。多个请求排队逐个处理。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { invokeCommand, listenChannel } from '@/api/omp/bridge'
import { MyButton, MyDialog, MyInput } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { isSessionFileLive } from '@/services/omp/session-registry'
import { dispatchAppUiAction } from '@/services/omp/app-ui-actions'
import { logWarn } from '@/services/logger'

defineOptions({ name: 'AppControlDialog' })

interface UiRequestPayload {
  action?: string
  title?: string
  description?: string
  risk?: string
  effect?: string
  args?: unknown
  message?: string
  providerId?: string
  ids?: string[]
}

interface AppControlUiRequest {
  requestId: string
  kind: 'confirm' | 'secret' | 'activeSessions' | string
  payload: UiRequestPayload
}

const { t } = useLocale()
const queue = ref<AppControlUiRequest[]>([])
const secret = ref('')
const resolving = ref(false)
let unlisten: (() => void) | null = null
let disposed = false

const current = computed<AppControlUiRequest | null>(() => queue.value[0] ?? null)
const isSecret = computed(() => current.value?.kind === 'secret')
const secretMissing = computed(() => isSecret.value && !secret.value.trim())
const argsText = computed(() => {
  const args = current.value?.payload.args
  if (args === undefined || args === null) return ''
  try {
    return JSON.stringify(args, null, 2)
  } catch {
    return String(args)
  }
})

async function resolveRequest(
  requestId: string,
  approved: boolean,
  value?: Record<string, unknown>,
): Promise<void> {
  try {
    await invokeCommand('app_control_ui_resolve', {
      requestId,
      approved,
      value: value ?? null,
    })
  } catch (error) {
    logWarn('appControl', '确认结果回传失败', {
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

async function respond(approved: boolean): Promise<void> {
  const request = current.value
  if (!request || resolving.value) return
  if (isSecret.value && approved && !secret.value.trim()) return
  resolving.value = true
  try {
    if (isSecret.value) {
      await resolveRequest(request.requestId, approved, approved ? { secret: secret.value } : undefined)
    } else {
      await resolveRequest(request.requestId, approved)
    }
  } finally {
    resolving.value = false
    // 按 requestId 出队而不是 slice(1)：重复 resolve 不能把下一个待确认请求顶掉
    queue.value = queue.value.filter((item) => item.requestId !== request.requestId)
    secret.value = ''
  }
}

async function handleRequest(raw: Record<string, unknown>): Promise<void> {
  const request = raw as unknown as AppControlUiRequest
  if (!request?.requestId) return
  if (request.kind === 'activeSessions') {
    const ids = Array.isArray(request.payload?.ids)
      ? request.payload.ids.filter((id): id is string => typeof id === 'string')
      : []
    const activeIds = ids.filter((id) => isSessionFileLive(id))
    await resolveRequest(request.requestId, true, { activeIds })
    return
  }
  if (request.kind === 'uiAction') {
    const payload = request.payload as unknown as { action?: string; args?: Record<string, unknown> }
    try {
      const data = await dispatchAppUiAction(String(payload?.action || ''), payload?.args ?? {})
      await resolveRequest(request.requestId, true, { data })
    } catch (error) {
      await resolveRequest(request.requestId, false, {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    return
  }
  queue.value = [...queue.value, request]
}

function decline(): void {
  if (resolving.value) return
  void respond(false)
}

function approve(): void {
  if (resolving.value) return
  if (secretMissing.value) return
  void respond(true)
}

onMounted(() => {
  void listenChannel('app-control-ui-request', (payload) => {
    if (!disposed) void handleRequest(payload)
  })
    .then((off) => {
      if (disposed) {
        off()
        return
      }
      unlisten = off
    })
    .catch((error: unknown) => {
      logWarn('appControl', '弹窗宿主事件订阅失败', {
        message: error instanceof Error ? error.message : String(error),
      })
    })
})

onBeforeUnmount(() => {
  disposed = true
  unlisten?.()
  unlisten = null
  const pending = queue.value
  queue.value = []
  secret.value = ''
  for (const request of pending) {
    void invokeCommand('app_control_ui_cancel', { requestId: request.requestId }).catch((error: unknown) => {
      logWarn('appControl', '取消确认请求失败', {
        message: error instanceof Error ? error.message : String(error),
      })
    })
  }
})
</script>

<template>
  <MyDialog
    :model-value="!!current"
    :title="isSecret ? t('omp.appControlSecretTitle') : String(current?.payload.title || t('omp.appControlConfirmTitle'))"
    width="min(640px, calc(100vw - 48px))"
    body-scroll
    hide-footer
    @update:model-value="(open: boolean) => !open && decline()"
  >
    <div v-if="current" class="app-control-confirm">
      <p v-if="current.payload.description" class="app-control-desc">{{ current.payload.description }}</p>
      <p v-if="!isSecret" class="app-control-meta">
        {{ t('omp.appControlMeta', {
          action: current.payload.action || '',
          risk: current.payload.risk || '',
          effect: current.payload.effect || '',
        }) }}
      </p>
      <pre v-if="argsText" class="app-control-args" tabindex="0">{{ argsText }}</pre>
      <template v-if="isSecret">
        <p class="app-control-desc">{{ current.payload.message || t('omp.appControlSecretHint') }}</p>
        <p v-if="secretMissing" class="app-control-meta">{{ t('omp.appControlSecretRequired') }}</p>
        <MyInput
          v-model="secret"
          size="small"
          type="password"
          autocomplete="off"
          :placeholder="t('omp.appControlSecretPlaceholder')"
          :aria-label="t('omp.appControlSecretPlaceholder')"
          @keydown.enter="approve"
        />
      </template>
      <div class="app-control-footer">
        <MyButton variant="secondary" :disabled="resolving" @click="decline">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" :disabled="resolving || secretMissing" @click="approve">
          {{ isSecret ? t('omp.appControlSaveSecret') : t('omp.appControlConfirm') }}
        </MyButton>
      </div>
    </div>
  </MyDialog>
</template>

<style scoped lang="scss">
.app-control-confirm {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.app-control-desc {
  margin: 0;
  color: var(--text-secondary);
  line-height: 1.6;
  word-break: break-word;
}

.app-control-meta {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.app-control-args {
  margin: 0;
  padding: 10px 12px;
  max-height: 220px;
  overflow: auto;
  border-radius: 8px;
  background: var(--bg-secondary);
  font-size: $fs-xs;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

.app-control-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
</style>
