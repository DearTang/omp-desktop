<script setup lang="ts">
/**
 * 登录捕获管理对话框：按供应商配置「登录页地址 + 取回字段」，并从对应官网登录窗口
 * 抓取账号 token。抓到的 token 落应用私有配置目录（不进 webview），
 * 供各供应商的登录态接口使用。
 */
import { computed, onBeforeUnmount, ref } from 'vue'
import { MyButton, MyDialog, MyIcon } from '@/components/MyUI'
import { toast } from '@/components/MyUI'
import { accountTokenStatus, loginCaptureProfilesGet, loginCaptureProfilesSet, openLoginCapture } from '@/api/omp/commands'
import { isTauriRuntime, listenChannel } from '@/api/omp/bridge'
import type { LoginCaptureProfile } from '@/api/omp/types'
import { useLocale } from '@/composables/useLocale'

defineOptions({ name: 'LoginCaptureDialog' })

const emit = defineEmits<{ 'update:modelValue': [boolean] }>()

const { t } = useLocale()

const loading = ref(false)
const saving = ref(false)
/** providerId → 已捕获凭据元信息（token 值不在前端） */
const captured = ref<Record<string, { source?: string; capturedAt?: string }>>({})
const draft = ref<LoginCaptureProfile[]>([])
/** 正在打开登录窗口的供应商 */
const opening = ref('')

const rows = computed(() => draft.value)

const EMUPTY_PROFILE = (): LoginCaptureProfile => ({
  providerId: '',
  label: '',
  loginUrl: '',
  tokenKeys: [],
  detectJwt: true,
  minLength: 80,
  windowTitle: '登录账号',
})

/** 草稿与后端对象解耦：直接改行内字段前先深拷贝一份 */
function cloneSource(source: LoginCaptureProfile): LoginCaptureProfile {
  return JSON.parse(JSON.stringify(source))
}

/** tokenKeys 在 UI 上是逗号分隔文本 */
function keysText(profile: LoginCaptureProfile): string {
  return profile.tokenKeys.join(', ')
}

function setKeys(profile: LoginCaptureProfile, text: string): void {
  profile.tokenKeys = text
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function addRow(): void {
  draft.value.push(EMUPTY_PROFILE())
}

function removeRow(profile: LoginCaptureProfile): void {
  draft.value = draft.value.filter((item) => item.providerId !== profile.providerId)
}

async function reload(): Promise<void> {
  if (!isTauriRuntime()) return
  loading.value = true
  try {
    const [profiles, status] = await Promise.all([loginCaptureProfilesGet(), accountTokenStatus()])
    draft.value = profiles.map(cloneSource)
    captured.value = status ?? {}
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.authCaptureLoadFailed'), { type: 'warning' })
  } finally {
    loading.value = false
  }
}

/** 校验后落盘；返回是否成功 */
async function persist(): Promise<boolean> {
  const seen = new Set<string>()
  for (const profile of draft.value) {
    const id = profile.providerId.trim()
    if (!id) {
      toast(t('omp.authCaptureProviderRequired'), { type: 'warning' })
      return false
    }
    if (seen.has(id)) {
      toast(t('omp.authCaptureProviderDuplicate', { id }), { type: 'warning' })
      return false
    }
    seen.add(id)
    if (!profile.loginUrl.trim()) {
      toast(t('omp.authCaptureUrlRequired', { label: profile.label || id }), { type: 'warning' })
      return false
    }
  }
  saving.value = true
  try {
    await loginCaptureProfilesSet(draft.value)
    toast(t('omp.authCaptureProfilesSaved'), { type: 'success' })
    return true
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.authCaptureSaveFailed'), { type: 'warning' })
    return false
  } finally {
    saving.value = false
  }
}

/** 先保存当前配置再打开登录窗口（保证这次抓取用的是刚改的字段） */
async function startCapture(profile: LoginCaptureProfile): Promise<void> {
  if (!profile.providerId.trim() || opening.value) return
  if (!(await persist())) return
  opening.value = profile.providerId
  try {
    await openLoginCapture(profile.providerId.trim())
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.authCaptureOpenFailed'), { type: 'warning' })
    opening.value = ''
  }
}

let unlisten: (() => void) | null = null

function onModelValueChange(value: boolean): void {
  emit('update:modelValue', value)
}

void (async () => {
  await reload()
  if (!isTauriRuntime()) return
  // 捕获成功事件：更新状态徽标（窗口可能由任意入口打开）
  void listenChannel('auth://token-captured', (payload) => {
    const info = payload as { providerId?: string; source?: string } | null
    if (!info?.providerId) return
    captured.value = {
      ...captured.value,
      [info.providerId]: { source: info.source, capturedAt: new Date().toISOString() },
    }
    opening.value = ''
    toast(t('omp.authCaptureSuccess', { source: info.source ?? info.providerId }), { type: 'success' })
  })
    .then((off) => {
      unlisten = off
    })
    .catch(() => undefined)
})()

onBeforeUnmount(() => {
  unlisten?.()
  unlisten = null
})
</script>

<template>
  <MyDialog
    :model-value="true"
    :title="t('omp.authCaptureManageTitle')"
    size="lg"
    body-scroll
    dismissable
    @update:model-value="onModelValueChange"
  >
    <div class="lc-list">
      <p class="lc-hint">{{ t('omp.authCaptureManageHint') }}</p>

      <div v-for="profile in rows" :key="profile.providerId || Math.random()" class="lc-row">
        <div class="lc-row-head">
          <MyIcon name="Unlock" class="lc-icon" />
          <el-input
            v-model="profile.label"
            size="small"
            class="lc-label"
            :placeholder="t('omp.authCaptureProviderLabel')"
          />
          <el-input
            v-model="profile.providerId"
            size="small"
            class="lc-id"
            :placeholder="t('omp.authCaptureProviderId')"
          />
          <span v-if="captured[profile.providerId]" class="lc-badge" :title="captured[profile.providerId]?.capturedAt">
            ✓ {{ captured[profile.providerId]?.source }}
          </span>
          <MyButton variant="secondary" size="small" :loading="opening === profile.providerId" @click="startCapture(profile)">
            {{ t('omp.authCaptureStart') }}
          </MyButton>
          <MyButton variant="ghost-danger" size="small" :aria-label="t('omp.authCaptureRemove')" @click="removeRow(profile)">
            <template #prefix><MyIcon name="Trash" /></template>
          </MyButton>
        </div>

        <label class="lc-field">
          <span class="lc-field-label">{{ t('omp.authCaptureUrl') }}</span>
          <el-input v-model="profile.loginUrl" size="small" placeholder="https://example.com/login" />
        </label>

        <label class="lc-field">
          <span class="lc-field-label">{{ t('omp.authCaptureKeys') }}</span>
          <el-input
            :model-value="keysText(profile)"
            size="small"
            :placeholder="t('omp.authCaptureKeysPlaceholder')"
            @update:model-value="setKeys(profile, String($event))"
          />
        </label>

        <div class="lc-options">
          <el-checkbox v-model="profile.detectJwt" size="small">{{ t('omp.authCaptureDetect') }}</el-checkbox>
          <el-input-number
            v-model="profile.minLength"
            size="small"
            :min="8"
            :max="4096"
            :step="8"
            controls-position="right"
            class="lc-minlen"
          />
          <el-input v-model="profile.windowTitle" size="small" class="lc-title" :placeholder="t('omp.authCaptureWindowTitle')" />
        </div>
      </div>

      <p v-if="rows.length === 0 && !loading" class="lc-empty">{{ t('omp.authCaptureEmpty') }}</p>

      <MyButton variant="secondary" size="small" @click="addRow">
        <template #prefix><MyIcon name="Plus" /></template>
        {{ t('omp.authCaptureAdd') }}
      </MyButton>
    </div>

    <template #footer>
      <MyButton :loading="saving" variant="primary" size="small" @click="persist">
        {{ t('common.save') }}
      </MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.lc-list {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.lc-hint {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-tertiary);
}

.lc-row {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.lc-row-head {
  display: grid;
  grid-template-columns: auto 1fr 1fr auto auto auto;
  gap: $space-1;
  align-items: center;
}

.lc-icon {
  color: var(--text-tertiary);
}

.lc-badge {
  padding: 0 6px;
  border-radius: 999px;
  font-size: $fs-xs;
  color: var(--success);
  background: var(--surface-translucent-hover, var(--bg-surface));
  white-space: nowrap;
}

.lc-field {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.lc-field-label {
  font-size: $fs-sm;
  color: var(--text-secondary);
}

.lc-options {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.lc-minlen {
  width: 110px;
}

.lc-title {
  flex: 1 1 auto;
  min-width: 0;
}

.lc-empty {
  margin: 0;
  font-size: $fs-sm;
  color: var(--text-tertiary);
}
</style>
