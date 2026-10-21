<script setup lang="ts">
/**
 * Provider 订阅登录（omp RPC get_login_providers / login）：
 * 浏览器 OAuth 授权订阅型 Provider（Claude Pro、ChatGPT Codex、Copilot、kimi-code 等），
 * 登录后其模型直接进入可选清单。登录全程由承载会话驱动（有活跃会话直接复用，
 * 没有则自动起一个临时会话，见 services/omp/login-carrier）：
 * omp 经 extension_ui_request 发 open_url（自动开浏览器）与 input（粘贴回调地址），
 * 对话框驱动在主工作台的 UiRequestDialog，凭据落 omp 自己的 agent.db。
 */
import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon, MyResultState, MyTag, toast } from '@/components/MyUI'
import { setUiCarrierPreferred, uiCarrierSession } from '@/services/omp/session-registry'
import {
  ensureLoginCarrier,
  releaseLoginCarrier,
  setLoginCarrierBusy,
  teardownLoginCarrier,
} from '@/services/omp/login-carrier'
import type { OmpLoginProvider } from '@/api/omp/types'
import ProviderLogoutDialog from './ProviderLogoutDialog.vue'

defineOptions({ name: 'ProviderLoginPanel' })

const emit = defineEmits<{
  authenticated: [provider: OmpLoginProvider]
}>()

const { t } = useLocale()

/**
 * 登录承载会话：注册表单源（uiCarrierSession）——与 App 级 UiRequestDialog 应答的
 * 是同一个会话。各入口各选会话会导致「帧发给 A、对话框在答 B」，登录静默挂死。
 */
const session = computed(() => uiCarrierSession.value)
const providers = ref<OmpLoginProvider[]>([])
const loading = ref(false)
const errorText = ref('')
/** 正在登录的 provider id */
const loggingInId = ref('')
/** 凭据管理（登出）对话框：目标 provider + 开关 */
const logoutOpen = ref(false)
const logoutTarget = ref<OmpLoginProvider | null>(null)
/** 临时承载会话启动中 / 启动失败原因 */
const starting = ref(false)
const startError = ref('')
/** 面板不可见（keep-alive 失活或已卸载）：登录收尾后要回收临时会话 */
let away = false
let loadGeneration = 0
let bootstrapGeneration = 0

async function load(): Promise<void> {
  const active = session.value
  const generation = ++loadGeneration
  errorText.value = ''
  providers.value = []
  if (!active) {
    loading.value = false
    return
  }
  loading.value = true
  try {
    const next = await active.loginProviders()
    if (generation === loadGeneration && session.value === active) providers.value = next
  } catch (error) {
    if (generation === loadGeneration && session.value === active) {
      errorText.value = error instanceof Error ? error.message : String(error)
    }
  } finally {
    if (generation === loadGeneration) loading.value = false
  }
}

/** 没有承载会话时自动起一个临时 omp 会话（用户不必先去工作台开会话） */
async function bootstrap(): Promise<void> {
  if (session.value) return
  const generation = ++bootstrapGeneration
  starting.value = true
  startError.value = ''
  try {
    await ensureLoginCarrier()
    // uiCarrierSession 已指向临时会话：下面的 watch 会自动拉通道清单
  } catch (error) {
    if (generation === bootstrapGeneration && !away) {
      startError.value = error instanceof Error ? error.message : String(error)
    }
  } finally {
    if (generation === bootstrapGeneration) starting.value = false
  }
}

onMounted(() => {
  away = false
  void bootstrap()
})

onActivated(() => {
  away = false
  // 回到面板时临时会话可能已被回收/退出：无承载则重新拉起
  void bootstrap()
})

function markAway(): void {
  away = true
  bootstrapGeneration += 1
  starting.value = false
}

function leavePanel(): void {
  markAway()
  teardownLoginCarrier()
}

/** 真正卸载表示对话框已关闭：即便登录仍在等待，也立即结束临时承载。 */
function unmountPanel(): void {
  markAway()
  teardownLoginCarrier(true)
}

// KeepAlive 失活先温和回收；真正卸载（关闭弹窗/离开设置）则强制中止在途登录。
onDeactivated(leavePanel)
onUnmounted(unmountPanel)

// 承载会话到位后自动重拉：immediate 覆盖「挂载时已有会话」的首拉（bootstrap 只管
// 无会话时起临时会话）；设置页被 keep-alive 缓存，先无会话后开会话的序列下，
// 残留的空清单会被误显示成「版本未提供登录通道」
watch(
  session,
  (value) => {
    // 即使变成 null 也要调用 load：它会推进 generation，令旧会话的迟到响应失效。
    void load()
    if (!value) return
    // 真实会话接管承载后回收临时会话（临时会话仍是当前承载时是 no-op）
    releaseLoginCarrier()
  },
  { immediate: true },
)

/** 已登录的排前面，其余按名称 */
const sortedProviders = computed(() =>
  [...providers.value].sort((a, b) => Number(b.authenticated) - Number(a.authenticated) || a.name.localeCompare(b.name)),
)

/** 打开凭据管理（登出）：先钉住承载会话，与登录同理——帧发给 A、对话框在 B 会挂死 */
function openLogout(provider: OmpLoginProvider): void {
  const active = session.value
  if (!active) return
  setUiCarrierPreferred(active)
  logoutTarget.value = provider
  logoutOpen.value = true
}

/** 凭据删除后重拉清单：已登出的 provider 会让「已登录」标签消失 */
function onLogoutChanged(): void {
  void load()
}

async function login(provider: OmpLoginProvider): Promise<void> {
  // 点击时复查承载会话活性：面板停留期间会话可能已退出
  const active = session.value
  if (!active || loggingInId.value) return
  loggingInId.value = provider.id
  // 登录期间钉住承载并禁止回收：UiRequestDialog 必须应答这个会话的帧
  setUiCarrierPreferred(active)
  setLoginCarrierBusy(true)
  // 每个 await 之后都要复查：对话框关闭（onUnmounted 已 teardownLoginCarrier(true)）
  // 后继续 toast 并再发一次 loginProviders 只会刷新一个已经没人看的面板
  try {
    await active.loginProvider(provider.id)
    if (away) return
    toast(t('omp.loginSuccess', { name: provider.name }), { type: 'success' })
    await load()
    if (away) return
    emit('authenticated', provider)
  } catch (error) {
    if (away) return
    toast(`${t('omp.loginFailed')}${error instanceof Error ? error.message : ''}`, { type: 'error' })
  } finally {
    setLoginCarrierBusy(false)
    loggingInId.value = ''
    // 登录期间面板已被切走（keep-alive 存活）：现在回收临时会话
    if (away) teardownLoginCarrier()
  }
}
</script>

<template>
  <div class="login-panel" :aria-busy="loading || starting">
    <section class="login-block">
      <p class="login-hint">{{ t('omp.loginHint') }}</p>

      <!-- 重检按钮常驻：会话可能在面板停留期间退出/新开，通道清单也要能随时重拉 -->
      <div class="login-toolbar">
        <MyButton size="small" variant="secondary" outline :disabled="loading || !!loggingInId" @click="load">
          <MyIcon name="RefreshRight" />
          {{ t('omp.loginRefresh') }}
        </MyButton>
      </div>

      <!-- 没有活跃会话：自动拉起临时承载会话（启动中 / 失败可重试；也可去工作台开会话后回来） -->
      <template v-if="!session">
        <div v-if="starting" class="login-state" role="status">{{ t('omp.loginTempStarting') }}</div>
        <div v-else class="login-retry">
          <div class="login-state login-error" role="alert">
            {{ startError ? `${t('omp.loginTempFailed')}${startError}` : t('omp.loginNeedSession') }}
          </div>
          <MyButton size="small" variant="secondary" outline @click="bootstrap">
            {{ t('omp.loginTempRetry') }}
          </MyButton>
        </div>
      </template>

      <template v-else>
        <div v-if="loading" class="login-state" role="status">{{ t('common.loading') }}</div>
        <div v-else-if="errorText" class="login-state login-error" role="alert">
          {{ t('omp.loginLoadFailed') }}{{ errorText }}
        </div>
        <MyResultState
          v-else-if="sortedProviders.length === 0"
          type="empty"
          :title="t('omp.loginNone')"
          description=""
          compact
        />
        <template v-else>
          <div class="login-list">
            <div v-for="provider in sortedProviders" :key="provider.id" class="login-row">
              <div class="login-info">
                <span class="login-name">{{ provider.name }}</span>
                <span class="login-id">{{ provider.id }}</span>
              </div>
              <div class="login-side">
                <MyTag v-if="provider.authenticated" size="small" type="success">{{ t('omp.loginAuthenticated') }}</MyTag>
                <MyTag v-else-if="!provider.available" size="small" type="info">{{ t('omp.loginUnavailable') }}</MyTag>
                <!-- 已登录：提供凭据管理入口（登出粒度是单份凭据，清单在对话框里） -->
                <MyButton
                  v-if="provider.authenticated"
                  size="small"
                  variant="secondary"
                  outline
                  :disabled="!!loggingInId"
                  @click="openLogout(provider)"
                >
                  {{ t('omp.logoutAction') }}
                </MyButton>
                <MyButton
                  v-else
                  size="small"
                  variant="primary"
                  :disabled="!provider.available || !!loggingInId"
                  :loading="loggingInId === provider.id"
                  :aria-label="`${t('omp.loginAction')}: ${provider.name}`"
                  @click="login(provider)"
                >
                  {{ loggingInId === provider.id ? t('omp.loginInProgress') : t('omp.loginAction') }}
                </MyButton>
              </div>
            </div>
          </div>
          <p class="login-hint">{{ t('omp.loginFlowHint') }}</p>
        </template>
      </template>
    </section>

    <!-- 凭据管理（登出）：与登录共用承载会话，故挂在同一面板内 -->
    <ProviderLogoutDialog v-model="logoutOpen" :session="session" :provider="logoutTarget" @changed="onLogoutChanged" />
  </div>
</template>

<style scoped lang="scss">
.login-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.login-block {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.login-hint {
  margin: 0;
  font-size: $fs-sm;
  line-height: 1.6;
  color: var(--text-tertiary);
}

.login-state {
  padding: $space-4 0;
  text-align: center;
  font-size: $fs-sm;
  color: var(--text-tertiary);
}

.login-error {
  color: var(--danger);
  overflow-wrap: anywhere;
}

.login-retry {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: $space-2;
}

.login-toolbar {
  display: flex;
  justify-content: flex-end;
  margin-bottom: $space-1;
}

.login-list {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.login-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.login-info {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: $space-2;
}

.login-name {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.login-id {
  font-size: $fs-xs;
  color: var(--text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.login-side {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-shrink: 0;
}
</style>
