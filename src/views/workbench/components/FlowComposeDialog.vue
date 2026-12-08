<script setup lang="ts">
/**
 * 存为流程：填写用途说明 → 读取当前会话处理摘要 → 交由会话模型整理成
 * 技能或动态工作流 → 存入流程库「待审核」，确认后才落盘。
 *
 * 生成走侧问（btw）：回答不进主转录；会话进程退出或远程会话时没有可用的
 * 侧问通道，这里直接说明原因，不静默退化成模板填空。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { MyButton, MyDialog, toast } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { useOmpFlowLibraryStore } from '@/stores/modules/omp-flow-library'
import {
  buildSessionDigest,
  flowComposeBlockReason,
  FlowComposeError,
  startFlowCompose,
  type FlowComposeJob,
} from '@/services/omp/flow-compose'
import type { OmpSession } from '@/services/omp/rpc-client'

const visible = defineModel<boolean>({ default: false })
const props = defineProps<{ session: OmpSession | null }>()

const { t } = useLocale()
const store = useOmpFlowLibraryStore()

const instruction = ref('')
const running = ref(false)
const errorText = ref('')
let job: FlowComposeJob | null = null
/** 用户主动取消：job.promise 会以「已取消」reject，不能当成生成失败展示 */
let cancelledByUser = false

const blocked = computed(() => flowComposeBlockReason(props.session))
const blockedText = computed(() => {
  switch (blocked.value) {
    case 'no-session':
      return t('omp.flowComposeNoSession')
    case 'remote':
      return t('omp.flowComposeRemote')
    case 'exited':
      return t('omp.flowComposeExited')
    default:
      return ''
  }
})

const digest = computed(() => buildSessionDigest(props.session?.state.messages ?? []))
const totalMessages = computed(() => props.session?.state.messages.length ?? 0)

watch(visible, (open) => {
  if (open) {
    errorText.value = ''
    cancelledByUser = false
  } else {
    job?.cancel()
    job = null
    running.value = false
  }
})

function cancel(): void {
  if (!running.value) {
    visible.value = false
    return
  }
  cancelledByUser = true
  job?.cancel()
  job = null
  running.value = false
  errorText.value = ''
}

// 路由离开工作台时组件会卸载：停掉轮询，避免已卸载的弹窗继续等回答
onBeforeUnmount(() => {
  job?.cancel()
  job = null
})

async function generate(): Promise<void> {
  const session = props.session
  const text = instruction.value.trim()
  if (!session || blocked.value || running.value) return
  if (!text) {
    errorText.value = t('omp.flowComposeRequired')
    return
  }
  const summary = buildSessionDigest(session.state.messages)
  if (!summary.text) {
    errorText.value = t('omp.flowComposeEmptyContext')
    return
  }
  running.value = true
  errorText.value = ''
  cancelledByUser = false
  try {
    job = startFlowCompose(session, text, summary)
    const draft = await job.promise
    job = null
    store.addDraft({
      kind: draft.kind,
      name: draft.name,
      title: draft.title,
      description: draft.description,
      content: draft.content,
      definition: draft.definition,
      sessionId: session.tabId,
      instruction: text,
    })
    visible.value = false
    toast(t('omp.flowComposeSaved'), { type: 'success' })
  } catch (error) {
    if (cancelledByUser) return
    errorText.value = error instanceof FlowComposeError ? t('omp.flowComposeInvalid') : error instanceof Error ? error.message : String(error)
  } finally {
    job = null
    running.value = false
  }
}

defineOptions({ name: 'FlowComposeDialog' })
</script>

<template>
  <MyDialog
    v-model="visible"
    :title="t('omp.flowSaveCurrent')"
    width="min(560px, calc(100vw - 48px))"
    body-max-height="calc(100vh - 240px)"
    body-scroll
  >
    <div class="flow-compose">
      <p class="compose-hint">{{ t('omp.flowComposeHint') }}</p>

      <p v-if="blockedText" class="compose-blocked" role="alert">{{ blockedText }}</p>
      <p v-else class="compose-context">
        {{
          digest.truncated
            ? t('omp.flowComposeContextTruncated', { n: digest.messages, total: totalMessages })
            : t('omp.flowComposeContext', { n: digest.messages })
        }}
      </p>

      <label class="field">
        <span class="field-label">{{ t('omp.flowComposeInstruction') }}</span>
        <el-input
          v-model="instruction"
          type="textarea"
          :rows="4"
          size="small"
          :disabled="running"
          :placeholder="t('omp.flowComposePlaceholder')"
        />
      </label>

      <p v-if="running" class="compose-progress" role="status">
        {{ t('omp.flowComposeGenerating') }}
      </p>
      <p v-if="errorText" class="compose-error" role="alert">{{ errorText }}</p>
    </div>

    <template #footer>
      <MyButton variant="secondary" @click="cancel">{{ t('common.cancel') }}</MyButton>
      <MyButton variant="primary" :loading="running" :disabled="!!blocked" @click="generate">
        {{ t('omp.flowComposeGenerate') }}
      </MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.flow-compose {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.compose-hint {
  margin: 0;
  font-size: $fs-sm;
  line-height: 1.6;
  color: var(--text-secondary);
}

.compose-context,
.compose-progress {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.compose-blocked,
.compose-error {
  margin: 0;
  font-size: $fs-xs;
  color: var(--danger);
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.field-label {
  font-size: $fs-xs;
  color: var(--text-secondary);
}
</style>
