<script setup lang="ts">
/**
 * Coding Plan 通道的登录面板（逻辑都在这里，壳是 `ZaiLoginDialog`）。
 *
 * 为什么切到 Coding Plan 必须登录：该通道的额度在 z.ai/bigmodel 的 billing 平面，
 * 只有该平面下的 `zcode-api-key` 才能参与系数类活动；没有这把 key 时通道等于不可用。
 *
 * 站点选择的必要性：国内版（bigmodel）与国际版（zai）是两套 OAuth provider，
 * `tokenUrl` 都是 `zcode.z.ai`，但 `provider` 参数决定服务端签哪一类 token——
 * 选错会让授权成功后仍拿不到可用凭据（2026-10-12 实测：国内站账号走 zai
 * provider → `/api/auth/z/login` 报「Z.ai user information is invalid」）。
 */
import { computed, ref, watch } from 'vue'
import { MyButton, MyIcon, toast } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { useZaiOauth, type ZaiSite } from '@/composables/useZaiOauth'

defineOptions({ name: 'ZaiLoginPanel' })

const props = defineProps<{
  open: boolean
  /** 当前编辑的供应商 id：登录拿到的会话写进它的账号档案 */
  providerId?: string
}>()
const emit = defineEmits<{
  /** 拿到 key（含站点信息），由调用方写进草稿 */
  granted: [apiKey: string, site: ZaiSite]
}>()

const { t } = useLocale()

const site = ref<ZaiSite>('bigmodel')
const plans = ref<string[]>([])

const oauth = useZaiOauth(
  (outcome) => {
    plans.value = outcome.plans.map((plan) =>
      plan.grants.length > 0
        ? `${plan.name || plan.planId}（${plan.grants.map((grant) => `${grant.name} ${grant.units}`).join('、')}）`
        : plan.name || plan.planId,
    )
    emit('granted', outcome.apiKey, site.value)
  },
  (reason) => {
    // 超时与失败共用一条提示路径：composable 只给原因，文案在这里按原因分流
    const message = reason === 'timeout' ? t('omp.zaiOauthTimeout') : t('omp.zaiOauthFailed', { reason })
    toast(message, { type: 'warning' })
  },
  () => props.providerId ?? '',
)

/** 每次打开都回到初始态：不残留上一次的站点选择与套餐信息 */
watch(
  () => props.open,
  (value) => {
    if (!value) return
    site.value = 'bigmodel'
    plans.value = []
  },
)

const siteOptions = computed(() => [
  { value: 'bigmodel' as ZaiSite, label: t('omp.zaiOauthSiteCn') },
  { value: 'zai' as ZaiSite, label: t('omp.zaiOauthSiteIntl') },
])

async function startLogin(): Promise<void> {
  await oauth.start(site.value)
}
</script>

<template>
  <div class="zai-login">
    <p class="zai-login-lead">{{ t('omp.zaiLoginLead') }}</p>

    <div class="zai-login-field">
      <span class="zai-login-label">{{ t('omp.zaiOauthSiteLabel') }}</span>
      <div class="zai-login-options" role="radiogroup" :aria-label="t('omp.zaiOauthSiteLabel')">
        <button
          v-for="option in siteOptions"
          :key="option.value"
          type="button"
          class="zai-login-option"
          :class="{ 'is-active': site === option.value }"
          role="radio"
          :aria-checked="site === option.value"
          :disabled="oauth.busy.value"
          @click="site = option.value"
        >
          {{ option.label }}
        </button>
      </div>
    </div>

    <div class="zai-login-actions">
      <MyButton
        variant="primary"
        size="small"
        :loading="oauth.busy.value"
        :disabled="oauth.busy.value"
        @click="startLogin"
      >
        <MyIcon name="Key" :size="13" decorative />
        {{ t('omp.zaiLoginButton') }}
      </MyButton>
    </div>

    <p v-if="oauth.busy.value" class="zai-login-waiting">{{ t('omp.zaiOauthOpened') }}</p>

    <div v-if="plans.length > 0" class="zai-login-plans">
      <p class="zai-login-plans-title">{{ t('omp.zaiLoginPlansFound', { n: plans.length }) }}</p>
      <ul>
        <li v-for="line in plans" :key="line">{{ line }}</li>
      </ul>
    </div>
  </div>
</template>

<style scoped lang="scss">
.zai-login {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.zai-login-lead {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.7;
  color: var(--text-secondary);
}

.zai-login-field {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.zai-login-label {
  font-size: $fs-xs;
  font-weight: 500;
  color: var(--text-secondary);
}

.zai-login-options {
  display: flex;
  gap: $space-2;
}

.zai-login-option {
  flex: 1;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover:not(:disabled) {
    color: var(--text-primary);
    border-color: var(--border-strong, var(--border-subtle));
  }

  &.is-active {
    color: var(--accent);
    border-color: var(--accent);
  }

  &:disabled {
    opacity: 0.6;
    cursor: default;
  }
}

.zai-login-actions {
  display: flex;
  justify-content: flex-end;
}

.zai-login-waiting {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.zai-login-plans {
  padding: $space-2;
  border: 1px dashed var(--border-subtle);
  border-radius: $radius-sm;
  font-size: $fs-xs;
  color: var(--text-secondary);

  ul {
    margin: $space-1 0 0;
    padding-left: $space-3;
  }
}

.zai-login-plans-title {
  margin: 0;
  font-weight: 500;
}
</style>