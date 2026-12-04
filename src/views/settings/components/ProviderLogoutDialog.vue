<script setup lang="ts">
/**
 * Provider 凭据管理（登出）：omp RPC get_logout_accounts / logout。
 *
 * 登出粒度是**单份凭据**而非整个 Provider —— 同一个 Provider 可能同时存着 API key 与
 * OAuth 两条（例如既配了 key 又做过浏览器授权），`logout` 一次只删一条，所以这里必须
 * 先列清单再逐条删。删完若 omp 回报 remainingSource（环境变量等其它来源仍生效），
 * 要明确告知用户「并未完全登出」，否则会出现「点了登出却还能用」的困惑。
 */
import { ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyIcon, MyResultState, MyTag, confirmDialog, toast } from '@/components/MyUI'
import type { OmpLogoutAccount, OmpLoginProvider } from '@/api/omp/types'
import type { OmpSession } from '@/services/omp/rpc-client'
const props = defineProps<{
  /** 承载会话（与 ProviderLoginPanel 同源，保证凭据操作落在同一个 omp 进程上） */
  session: OmpSession | null
  /** 目标 Provider */
  provider: OmpLoginProvider | null
}>()

/** 对话框开关：关闭时由父级置 false（父级同时清空 provider） */
const open = defineModel<boolean>({ default: false })

const emit = defineEmits<{
  /** 凭据变更（删除成功）：父级据此重拉 Provider 清单 */
  changed: []
}>()

const { t } = useLocale()

const accounts = ref<OmpLogoutAccount[]>([])
const loading = ref(false)
const errorText = ref('')
/** 正在删除的 credentialId；0 表示空闲 */
const removingId = ref(0)
let loadGeneration = 0

async function load(): Promise<void> {
  const active = props.session
  const target = props.provider
  const generation = ++loadGeneration
  errorText.value = ''
  if (!active || !target) {
    accounts.value = []
    loading.value = false
    return
  }
  loading.value = true
  try {
    const next = await active.logoutAccounts(target.id)
    if (generation === loadGeneration) accounts.value = next
  } catch (error) {
    if (generation === loadGeneration) {
      errorText.value = error instanceof Error ? error.message : String(error)
      accounts.value = []
    }
  } finally {
    if (generation === loadGeneration) loading.value = false
  }
}

// 每次打开（或切换 provider）重拉；关闭时推进 generation 让在途响应失效
watch(
  () => [open.value, props.provider?.id ?? '', props.session] as const,
  ([isOpen, providerId]) => {
    if (!isOpen || !providerId) {
      loadGeneration += 1
      accounts.value = []
      errorText.value = ''
      loading.value = false
      return
    }
    void load()
  },
  { immediate: true },
)

function typeLabel(account: OmpLogoutAccount): string {
  return account.type === 'oauth' ? t('omp.logoutCredentialOauth') : t('omp.logoutCredentialApiKey')
}

async function remove(account: OmpLogoutAccount): Promise<void> {
  const active = props.session
  const target = props.provider
  if (!active || !target || removingId.value) return
  const confirmed = await confirmDialog({
    title: t('omp.logoutAction'),
    message: t('omp.logoutConfirm'),
    type: 'warning',
  })
  if (!confirmed) return
  removingId.value = account.credentialId
  try {
    const { remainingSource, signOutError } = await active.logoutProvider(target.id, account.credentialId)
    toast(t('omp.logoutSuccess'), { type: 'success' })
    emit('changed')
    if (signOutError) {
      // 本地凭据已删，但供应商未确认撤销：不能把「已删除」说成「已完全登出」
      toast(`${t('omp.logoutRevokeFailed')}${signOutError}`, { type: 'warning' })
    }
    if (remainingSource) {
      // 仍有其它凭据生效：说清楚来源，避免用户以为没删掉
      toast(t('omp.logoutRemaining', { source: remainingSource }), { type: 'warning' })
    }
    await load()
  } catch (error) {
    toast(`${t('omp.logoutFailed')}${error instanceof Error ? error.message : String(error)}`, { type: 'error' })
  } finally {
    removingId.value = 0
  }
}
</script>

<template>
  <MyDialog
    v-model="open"
    :title="t('omp.logoutTitle', { name: provider?.name ?? '' })"
    size="md"
    hide-footer
    dismissable
  >
    <div class="logout-body" :aria-busy="loading">
      <p class="logout-hint">{{ t('omp.logoutHint') }}</p>

      <div v-if="loading" class="logout-state" role="status">{{ t('common.loading') }}</div>
      <div v-else-if="errorText" class="logout-state logout-error" role="alert">
        {{ t('omp.logoutLoadFailed') }}{{ errorText }}
      </div>
      <MyResultState v-else-if="accounts.length === 0" type="empty" :title="t('omp.logoutEmpty')" description="" compact />
      <div v-else class="credential-list">
        <div v-for="account in accounts" :key="account.credentialId" class="credential-row">
          <div class="credential-info">
            <span class="credential-label">{{ account.label }}</span>
            <span v-if="account.detail" class="credential-detail">{{ account.detail }}</span>
          </div>
          <div class="credential-side">
            <MyTag v-if="account.active" size="small" type="warning">{{ t('omp.logoutCredentialActive') }}</MyTag>
            <MyTag size="small" type="info">{{ typeLabel(account) }}</MyTag>
            <MyButton
              size="small"
              variant="danger"
              outline
              :loading="removingId === account.credentialId"
              :disabled="removingId !== 0 && removingId !== account.credentialId"
              @click="remove(account)"
            >
              <MyIcon name="Delete" />
              {{ t('omp.logoutCredentialRemove') }}
            </MyButton>
          </div>
        </div>
      </div>
    </div>
  </MyDialog>
</template>

<style scoped lang="scss">
.logout-body {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.logout-hint {
  margin: 0;
  font-size: $fs-sm;
  line-height: 1.6;
  color: var(--text-tertiary);
}

.logout-state {
  padding: $space-4 0;
  text-align: center;
  font-size: $fs-sm;
  color: var(--text-tertiary);
}

.logout-error {
  color: var(--danger);
  overflow-wrap: anywhere;
}

.credential-list {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.credential-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.credential-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.credential-label {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.credential-detail {
  font-size: $fs-xs;
  color: var(--text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.credential-side {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-shrink: 0;
}
</style>
