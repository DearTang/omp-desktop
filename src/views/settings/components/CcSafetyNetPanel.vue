<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, toast } from '@/components/MyUI'
import {
  ccSafetyNetCreateProposal,
  ccSafetyNetOpenGui,
  ccSafetyNetState,
} from '@/api/omp/commands'
import type { CcSafetyNetProposal, CcSafetyNetState } from '@/api/omp/types'
import { canInvokeCommands, isTauriRuntime } from '@/api/omp/bridge'

const { t } = useLocale()
const localDesktop = computed(() => canInvokeCommands() && isTauriRuntime())

const state = ref<CcSafetyNetState | null>(null)
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const proposal = ref<CcSafetyNetProposal | null>(null)

const statusText = computed(() => {
  if (!localDesktop.value) return t('omp.ccSafetyNetDesktopOnly')
  if (!state.value) return t('omp.ccSafetyNetLoading')
  if (!state.value.installed) return t('omp.ccSafetyNetNotInstalled')
  if (!state.value.keyConfigured) return t('omp.ccSafetyNetKeyMissing')
  if (state.value.probeAllowed) return t('omp.ccSafetyNetAllowed')
  return t('omp.ccSafetyNetBlocked')
})

const statusClass = computed(() => {
  if (!state.value?.installed || !state.value.keyConfigured) return 'ghost'
  return state.value.probeAllowed ? 'ok' : 'warn'
})

async function load(): Promise<void> {
  if (!localDesktop.value) return
  loading.value = true
  error.value = ''
  try {
    state.value = await ccSafetyNetState()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    loading.value = false
  }
}

async function openGui(): Promise<void> {
  busy.value = true
  try {
    await ccSafetyNetOpenGui()
  } catch (cause) {
    toast(cause instanceof Error ? cause.message : String(cause), { type: 'error' })
  } finally {
    busy.value = false
  }
}

async function createProposal(): Promise<void> {
  busy.value = true
  error.value = ''
  try {
    proposal.value = await ccSafetyNetCreateProposal()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    busy.value = false
  }
}

async function copyApplyCommand(): Promise<void> {
  if (!proposal.value) return
  try {
    await navigator.clipboard.writeText(proposal.value.applyCommand)
    toast(t('omp.ccSafetyNetCopied'), { type: 'success' })
  } catch {
    toast(t('omp.ccSafetyNetCopyFailed'), { type: 'error' })
  }
}

onMounted(load)
</script>

<template>
  <section class="cc-safety-net" aria-labelledby="cc-safety-net-title">
    <div class="cc-safety-net-head">
      <div>
        <h3 id="cc-safety-net-title" class="cc-safety-net-title">{{ t('omp.ccSafetyNetTitle') }}</h3>
        <p class="cc-safety-net-hint">{{ t('omp.ccSafetyNetHint') }}</p>
      </div>
      <span class="cc-safety-net-status" :class="statusClass" role="status" aria-live="polite">{{ statusText }}</span>
    </div>

    <p v-if="!localDesktop" class="cc-safety-net-detail">{{ t('omp.ccSafetyNetRemoteOnly') }}</p>
    <template v-else>
      <dl v-if="state" class="cc-safety-net-facts">
        <div v-if="state.version">
          <dt>{{ t('omp.ccSafetyNetVersion') }}</dt>
          <dd>{{ state.version }}</dd>
        </div>
        <div v-if="state.level">
          <dt>{{ t('omp.ccSafetyNetLevel') }}</dt>
          <dd>{{ state.level }}</dd>
        </div>
        <div v-if="state.signingKeyPath">
          <dt>{{ t('omp.ccSafetyNetKeyPath') }}</dt>
          <dd class="mono">{{ state.signingKeyPath }}</dd>
        </div>
        <div v-if="state.ruleId">
          <dt>{{ t('omp.ccSafetyNetRule') }}</dt>
          <dd class="mono">{{ state.ruleId }}</dd>
        </div>
      </dl>

      <p v-if="state?.detail" class="cc-safety-net-detail">{{ state.detail }}</p>
      <p v-if="error" class="cc-safety-net-error" role="alert">{{ error }}</p>

      <div class="cc-safety-net-actions">
        <MyButton size="small" variant="secondary" :disabled="loading || busy || !state?.installed" @click="openGui">
          {{ t('omp.ccSafetyNetOpenGui') }}
        </MyButton>
        <MyButton size="small" variant="secondary" :disabled="loading || busy" @click="load">
          {{ t('omp.ccSafetyNetRefresh') }}
        </MyButton>
        <MyButton size="small" :disabled="loading || busy || !state?.installed" @click="createProposal">
          {{ t('omp.ccSafetyNetCreateProposal') }}
        </MyButton>
      </div>

      <div v-if="proposal" class="cc-safety-net-proposal">
        <p>{{ t('omp.ccSafetyNetProposalHint') }}</p>
        <code class="cc-safety-net-command">{{ proposal.applyCommand }}</code>
        <p v-if="proposal.checkOutput" class="cc-safety-net-check">{{ proposal.checkOutput }}</p>
        <MyButton size="small" variant="secondary" @click="copyApplyCommand">
          {{ t('omp.ccSafetyNetCopyCommand') }}
        </MyButton>
      </div>
    </template>
  </section>
</template>

<style scoped lang="scss">
.cc-safety-net {
  margin: 0 0 $space-4;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.cc-safety-net-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: $space-3;
}

.cc-safety-net-title {
  margin: 0;
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.cc-safety-net-hint,
.cc-safety-net-detail,
.cc-safety-net-error,
.cc-safety-net-proposal p {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

.cc-safety-net-status {
  flex-shrink: 0;
  padding: 1px $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  font-size: $fs-xs;
  color: var(--text-secondary);

  &.ok {
    color: var(--success);
    border-color: var(--success);
  }

  &.warn {
    color: var(--warning);
    border-color: var(--warning);
  }
}

.cc-safety-net-facts {
  display: flex;
  flex-wrap: wrap;
  gap: $space-1 $space-4;
  margin: $space-2 0 0;
  font-size: $fs-xs;

  div {
    display: flex;
    gap: $space-1;
  }

  dt {
    color: var(--text-tertiary);
  }

  dd {
    margin: 0;
    color: var(--text-primary);
    overflow-wrap: anywhere;
  }
}

.cc-safety-net-error {
  color: var(--danger);
}

.cc-safety-net-actions {
  display: flex;
  flex-wrap: wrap;
  gap: $space-2;
  margin-top: $space-3;
}

.cc-safety-net-proposal {
  margin-top: $space-3;
  padding-top: $space-2;
  border-top: 1px solid var(--border-subtle);
}

.cc-safety-net-command {
  display: block;
  margin-top: $space-2;
  padding: $space-2;
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  color: var(--text-primary);
  font-size: $fs-xs;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.cc-safety-net-check {
  white-space: pre-wrap;
}

.cc-safety-net-proposal .my-button {
  margin-top: $space-2;
}
</style>
