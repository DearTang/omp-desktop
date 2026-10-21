<script setup lang="ts">
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '@/stores/modules/auth'
import { MyButton, MyCheckbox, MyForm, MyFormItem, MyInput } from '@/components/MyUI'
import { HOME_URL } from '@/config'
import { useLocale } from '@/composables/useLocale'

defineOptions({ name: 'Login' })

const router = useRouter()
const authStore = useAuthStore()
const { t } = useLocale()

const username = ref('myui')
const password = ref('')
const rememberMe = ref(false)
const loading = ref(false)
const errorText = ref('')

async function handleLogin() {
  loading.value = true
  errorText.value = ''
  try {
    const res = await authStore.login(username.value, password.value, rememberMe.value)
    if (res.ok) {
      const redirect = router.currentRoute.value.query.redirect
      router.push(typeof redirect === 'string' ? redirect : HOME_URL)
    } else {
      errorText.value = res.error || t('login.failed')
    }
  } catch (error) {
    // 原来只有 try/finally：login 一旦 reject 就是 unhandled rejection，
    // loading 停住且页面上没有任何错误文案，看起来就是「点了没反应」
    errorText.value = error instanceof Error && error.message ? error.message : t('login.failed')
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <div class="login-page">
    <div class="login-card glass-panel">
      <div class="login-brand">
        <svg width="44" height="44" viewBox="0 0 28 28" fill="none" aria-hidden="true">
          <rect width="28" height="28" rx="7" fill="var(--accent)" />
          <path d="M8 18 L12 10 L16 14 L20 8" stroke="var(--accent-fg)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none" />
        </svg>
        <h1>OMP Desktop</h1>
        <p>{{ t('app.footerTagline') }} · {{ t('login.subtitle') }}</p>
      </div>

      <MyForm label-position="top" @submit.prevent="handleLogin">
        <MyFormItem :label="t('login.username')">
          <MyInput v-model="username" :placeholder="t('login.anyUsername')" @keyup.enter="handleLogin" />
        </MyFormItem>
        <MyFormItem :label="t('login.password')">
          <MyInput
            v-model="password"
            type="password"
            show-password
            :placeholder="t('login.anyPassword')"
            @keyup.enter="handleLogin"
          />
        </MyFormItem>
        <MyFormItem>
          <MyCheckbox v-model="rememberMe">{{ t('login.remember') }}</MyCheckbox>
        </MyFormItem>
        <p v-if="errorText" class="login-error" role="alert">{{ errorText }}</p>
        <MyButton variant="primary" class="login-btn" :loading="loading" @click="handleLogin">
          {{ t('login.submit') }}
        </MyButton>
      </MyForm>

      <p class="login-hint">{{ t('login.mockHint') }}</p>
    </div>
  </div>
</template>

<style scoped lang="scss">
.login-page {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-base);
  padding: $space-4;
}

.login-card {
  width: 380px;
  padding: $space-8;
}

.login-brand {
  text-align: center;
  margin-bottom: $space-6;

  h1 {
    font-size: $fs-2xl;
    font-weight: 600;
    color: var(--text-primary);
    margin: $space-3 0 $space-1;
    letter-spacing: 0.02em;
  }

  p {
    color: var(--text-tertiary);
    font-size: $fs-sm;
    margin: 0;
  }
}

.login-btn {
  width: 100%;
}

.login-error {
  margin: 0 0 $space-3;
  padding: $space-2 $space-3;
  border: 1px solid color-mix(in srgb, var(--danger) 40%, transparent);
  border-radius: $radius-md;
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  color: var(--danger);
  font-size: $fs-sm;
}

.login-hint {
  margin: $space-4 0 0;
  text-align: center;
  color: var(--text-tertiary);
  font-size: $fs-xs;
}
</style>
