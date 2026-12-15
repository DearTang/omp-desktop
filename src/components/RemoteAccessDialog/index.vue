<script setup lang="ts">
/**
 * 远程访问（移动端远程控制）的入口弹窗。
 *
 * 页脚的手机图标是状态指示器也是入口：未启用灰、启用绿（连上后蓝绿呼吸由面板自己讲）。
 * 点开是配置 + 启用的组合弹窗——
 *
 * ## 为什么另起一个弹窗，而不是把设置页的 RemoteControlPanel 直接搬过来
 *
 * 那个面板是**分区**形态（`settings-block` 网格、字段行右对齐固定宽度），
 * 在 md 对话框里会散成一条条细线；这里改成单列堆叠，字段标签在上、控件在下。
 * 数据源与命令完全复用（同一个 `remoteSnapshot` / 同一批 remote_* 命令），
 * 两处改配置立即互相看得见，不存在第二份真值。
 *
 * ## 启用前置
 *
 * 「启用远程控制」开关在地址或注册码没填齐时置灰，并在下方给出缺哪一项——按项目提示
 * 规范，属于**当场可修的校验反馈**，走行内文案而不是 toast（toast 会消失）。
 */
import { computed, onUnmounted, ref, watch } from 'vue'
import QRCode from 'qrcode'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyIcon, MyIconButton, MyToggle, confirmDialog, notify, toast } from '@/components/MyUI'
import { listenChannel } from '@/api/omp/bridge'
import {
  appLogTail,
  remoteRefresh,
  remoteResetEnrollment,
  remoteSetCode,
  remoteSetEnabled,
  remoteSnapshot,
  remoteUpdateConfig,
} from '@/api/omp/commands'
import type { RemoteCodeMode, RemotePhase, RemoteSnapshot } from '@/api/omp/types'
import { logError } from '@/services/logger'

defineOptions({ name: 'RemoteAccessDialog' })

const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{ (event: 'update:modelValue', value: boolean): void }>()

const { t } = useLocale()

const snapshot = ref<RemoteSnapshot | null>(null)
const relayUrl = ref('')
/**
 * 注册码。Rust 侧原样回显用户填的值，所以这里**就是真身镜像**——
 * 直接编辑即可，不再有「留空保持不变」那套草稿语义。
 */
const secretDraft = ref('')
/** 注册码编号。明文回显，用户一眼能看出自己填的是哪一把码。 */
const enrollIdDraft = ref('')
/** 自定义验证码明文。同样直接编辑，回显即可核对。 */
const customCode = ref('')
/** 注册码是否以明文展示。默认隐藏，点眼睛图标才展开。 */
const secretVisible = ref(false)
const qrDataUrl = ref('')
const busy = ref(false)
const relayUrlDirty = ref(false)
let unlisten: (() => void) | null = null
let unlistenLockout: (() => void) | null = null
let expiryTimer: number | null = null

const enabled = computed(() => snapshot.value?.config.enabled ?? false)
const phase = computed<RemotePhase>(() => snapshot.value?.phase ?? 'idle')
const link = computed(() => snapshot.value?.link ?? null)
/** 注册码已填（非空即视为已配，与后端 `missing_prerequisite` 同口径）。 */
const hasSecret = computed(() => (snapshot.value?.config.deviceSecret ?? '').trim().length > 0)
const enrolled = computed(() => snapshot.value?.config.enrolled ?? false)
const code = computed(() => snapshot.value?.code ?? '')
const codeMode = computed<RemoteCodeMode>(() => snapshot.value?.config.codeMode ?? 'auto')
/**
 * 验证码模式的本地草稿。切「自定义」但码还没填时先只展示输入框，
 * 不向后端提交——立即提交会被「请先填写 6 位数字验证码」打回，
 * 而输入框恰恰要 codeMode 变成 custom 才渲染，形成死锁。
 * 草稿只在提交成功后清掉；弹窗关闭时也清。
 */
const codeModeDraft = ref<RemoteCodeMode | null>(null)
const codeModeView = computed<RemoteCodeMode>(() => codeModeDraft.value ?? codeMode.value)

/** 缺哪一项要具体到字段，别只说「配置不完整」 */
const prerequisite = computed(() => {
  if (!relayUrl.value.trim()) return t('omp.remoteMissingUrl')
  if (!hasSecret.value && !secretDraft.value.trim()) return t('omp.remoteMissingSecret')
  return ''
})

const PHASE_KEY: Record<RemotePhase, string> = {
  idle: 'omp.remotePhaseIdle',
  starting: 'omp.remotePhaseStarting',
  running: 'omp.remotePhaseWaiting',
  connecting: 'omp.remotePhaseConnecting',
  active: 'omp.remotePhaseActive',
  error: 'omp.remotePhaseError',
}

const phaseText = computed(() => (snapshot.value?.message ? '' : t(PHASE_KEY[phase.value])))

/**
 * 链接剩余有效时间。
 *
 * 必须挂在响应式的 `now` 上：status 事件只在状态真变了才发，
 * computed 里直接 `Date.now()` 会把倒计时永远冻在打开那一刻。
 */
const now = ref(Date.now())
const linkExpiryText = computed(() => {
  const at = snapshot.value?.linkExpiresAt ?? 0
  if (!link.value || at <= 0) return ''
  const left = at - now.value
  if (left <= 0) return t('omp.remoteLinkExpired')
  const minutes = Math.ceil(left / 60_000)
  if (minutes < 60) return t('omp.remoteLinkExpiresIn', { minutes })
  const hours = Math.floor(minutes / 60)
  return t('omp.remoteLinkExpiresInHours', { hours, minutes: minutes % 60 })
})

async function renderQr(url: string): Promise<void> {
  if (!url) {
    qrDataUrl.value = ''
    return
  }
  try {
    qrDataUrl.value = await QRCode.toDataURL(url, {
      width: 220,
      margin: 1,
      color: { dark: '#111114', light: '#ffffff' },
    })
  } catch (error) {
    logError('remote', '生成二维码失败', { operation: 'qr_render', message: String(error) })
    qrDataUrl.value = ''
  }
}

function apply(next: RemoteSnapshot): void {
  snapshot.value = next
  // 地址以 Rust 为真值回填，但不能盖掉用户正在敲的内容：
  // remote://status 在活跃使用中很频繁，无条件回填会「边打边自己变回去」。
  if (!relayUrlDirty.value) relayUrl.value = next.config.relayUrl
  secretDraft.value = next.config.deviceSecret
  enrollIdDraft.value = next.config.enrollId
  customCode.value = next.config.customCode
  void renderQr(next.link?.url ?? '')
}

async function load(): Promise<void> {
  try {
    apply(await remoteSnapshot())
  } catch (error) {
    logError('remote', '读取远程控制状态失败', { operation: 'status_read', message: String(error) })
  }
}

async function run(action: () => Promise<RemoteSnapshot>): Promise<void> {
  if (busy.value) return
  busy.value = true
  try {
    apply(await action())
  } catch (error) {
    toast(t('omp.remoteActionFailed', { error: error instanceof Error ? error.message : String(error) }), {
      type: 'warning',
    })
  } finally {
    busy.value = false
  }
}

function saveConfig(): Promise<RemoteSnapshot> {
  return remoteUpdateConfig({
    relayUrl: relayUrl.value.trim(),
    deviceSecret: secretDraft.value.trim(),
    // 编号空串就是「不指定」，与 Rust 的 None 语义一致（走兼容路径）
    enrollId: enrollIdDraft.value.trim(),
  })
}

/** 失焦即存。 */
async function saveAndReset(): Promise<void> {
  await run(async () => {
    const next = await saveConfig()
    relayUrlDirty.value = false
    return next
  })
}

/**
 * 启停。这个开关是远程控制的**唯一**入口——不再另有「开启远程控制」按钮：
 *
 * - 开：配置先落盘再开房。地址/注册码是开房的前置，反过来会先失败一次再补。
 * - 关：必须走 setEnabled(false)。后端在这一步同时断连、销毁房间并落盘
 *   `enabled=false`，下次启动才不会又自动连上；只停房间而不落盘，
 *   开关会弹回原位，表现为「按了没反应」。
 */
async function toggle(enabledNext: boolean): Promise<void> {
  await run(async () => {
    // 关：先落盘总开关再存地址。顺序反了的话，「凭据变了要重连」那条路径
    // 会先用旧的 enabled=true 重连一次，再被立刻关掉，白白握手两回。
    if (!enabledNext) await remoteSetEnabled(false)
    const saved = await saveConfig()
    relayUrlDirty.value = false
    // 开启放最后：此刻地址与注册码都已落盘，start 才不会撞上前置缺失
    return enabledNext ? remoteSetEnabled(true) : saved
  })
}

/**
 * 切换验证码方式。自定义码现在明文回显，所以没有「填了没填」的中间态：
 * 输入框有值就直接连同模式一起提交；被后端拒绝（弱口令）时保留输入让人改。
 */
async function applyCodeMode(mode: RemoteCodeMode): Promise<void> {
  const custom = mode === 'custom' ? customCode.value.trim() : ''
  if (mode === 'custom' && !custom) {
    // 没填码就切自定义，后端会拒「请先填写 6 位数字验证码」。
    // 这时只切界面，输入框立刻可用，用户填完失焦再真提交。
    codeModeDraft.value = 'custom'
    return
  }
  await run(() => remoteSetCode(mode, custom || undefined))
  if (snapshot.value?.config.codeMode === mode) codeModeDraft.value = null
}

/** 自定义码失焦即存（已在自定义模式下时不必再切一次模式）。 */
function saveCustomCode(): Promise<void> {
  const code = customCode.value.trim()
  if (!code || code === snapshot.value?.config.customCode) return Promise.resolve()
  return run(() => remoteSetCode('custom', code)).then(() => {
    if (snapshot.value?.config.codeMode === 'custom') codeModeDraft.value = null
  })
}

/** 链接有效期档位（天）。与 Rust 端 ROOM_TTL_DAY_OPTIONS 一致。 */
const TTL_OPTIONS = [1, 7, 15, 30]

function saveTtl(days: number): Promise<void> {
  return run(() => remoteUpdateConfig({ roomTtlDays: days }))
}

function saveViewOnly(readOnly: boolean): Promise<void> {
  return run(() => remoteUpdateConfig({ viewOnly: readOnly }))
}


/** 连接日志：按需取日志尾部并只留远程相关行（Rust 模块名或文案含「远程」）。 */
const logVisible = ref(false)
const logText = ref('')

async function toggleLogs(): Promise<void> {
  logVisible.value = !logVisible.value
  if (!logVisible.value) return
  try {
    const tail = await appLogTail(128 * 1024)
    const lines = tail.text
      .split('\n')
      .filter((line) => line.includes('remote') || line.includes('远程'))
    logText.value = lines.slice(-100).join('\n')
  } catch (error) {
    logText.value = String(error instanceof Error ? error.message : error)
  }
}

/** 重新登记会掐断正在用的房间 —— 阻断性操作，走居中确认框 */
async function confirmReenroll(): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.remoteReenrollTitle'),
    message: t('omp.remoteReenrollConfirm'),
    type: 'warning',
  })
  if (!confirmed) return
  await run(remoteResetEnrollment)
}

function copyLink(): void {
  const url = link.value?.url
  if (!url) return
  navigator.clipboard
    .writeText(url)
    .then(() => toast(t('omp.remoteLinkCopied')))
    .catch(() => toast(t('omp.remoteLinkCopyFailed'), { type: 'warning' }))
}

function close(): void {
  emit('update:modelValue', false)
}

/** 打开时才订阅与起钟：弹窗是 v-if 挂载，但反复开关不该反复起定时器 */
watch(
  () => props.modelValue,
  (open) => {
    if (!open) {
      unlisten?.()
      unlistenLockout?.()
      unlisten = null
      unlistenLockout = null
      if (expiryTimer !== null) {
        clearInterval(expiryTimer)
        expiryTimer = null
      }
      return
    }
    // 半途而废的草稿与开着的日志面板不该带到下一次打开
    codeModeDraft.value = null
    logVisible.value = false
    relayUrlDirty.value = false
    void load()
    void listenChannel('remote://status', (payload) => {
      apply(payload as unknown as RemoteSnapshot)
    }).then((off) => {
      unlisten?.()
      unlisten = off
    })
    // 锁定是安全事件，必须让人知道「有人在试我的链接」
    void listenChannel('remote://lockout', (payload) => {
      const reason = String((payload as { reason?: unknown }).reason ?? '')
      notify({
        title: t('omp.remoteLockoutTitle'),
        message: reason || t('omp.remoteLockoutDefault'),
        type: 'warning',
      })
    }).then((off) => {
      unlistenLockout?.()
      unlistenLockout = off
    })
    if (expiryTimer !== null) clearInterval(expiryTimer)
    expiryTimer = window.setInterval(() => {
      now.value = Date.now()
    }, 30_000)
  },
  { immediate: true },
)

onUnmounted(() => {
  unlisten?.()
  unlistenLockout?.()
  if (expiryTimer !== null) {
    clearInterval(expiryTimer)
    expiryTimer = null
  }
})
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="t('omp.remoteTitle')"
    size="md"
    body-scroll
    dismissable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="ra-body">
      <!-- 字段说明一律收进标签右侧的 ? 图标：md 对话框高度有限，
           平铺的 .ra-hint 段落会逼出滚动条，收进悬浮层后一屏装得下。 -->
      <div class="ra-field">
        <span class="ra-label">
          {{ t('omp.remoteRelayUrl') }}
          <el-tooltip :content="t('omp.remoteRelayUrlHint')" placement="right">
            <MyIconButton name="Guide" :label="t('omp.remoteHintLabel')" :box-size="20" :size="13" />
          </el-tooltip>
        </span>
        <el-input
          v-model="relayUrl"
          size="small"
          placeholder="wss://remote.example.com/ws"
          @input="relayUrlDirty = true"
          @blur="saveAndReset"
          @keyup.enter="saveAndReset"
        />
      </div>

      <!-- 注册码与编号同一行：两者都是「这把码是谁」的一部分 -->
      <div class="ra-field">
        <span class="ra-label">
          {{ t('omp.remoteDeviceSecret') }}
          <el-tooltip :content="`${t('omp.remoteSecretHint')} ${t('omp.remoteEnrollIdHint')}`" placement="right">
            <MyIconButton name="Guide" :label="t('omp.remoteHintLabel')" :box-size="20" :size="13" />
          </el-tooltip>
        </span>
        <div class="ra-row">
          <el-input
            v-model="secretDraft"
            class="ra-secret"
            size="small"
            :type="secretVisible ? 'text' : 'password'"
            :placeholder="t('omp.remoteSecretPlaceholder')"
            @blur="saveAndReset"
            @keyup.enter="saveAndReset"
          >
            <template #suffix>
              <MyIconButton
                :name="secretVisible ? 'Hide' : 'View'"
                :label="secretVisible ? t('omp.remoteSecretHide') : t('omp.remoteSecretShow')"
                :active="secretVisible"
                :box-size="20"
                :size="13"
                @click="secretVisible = !secretVisible"
              />
            </template>
          </el-input>
          <el-input
            v-model="enrollIdDraft"
            class="ra-id"
            size="small"
            placeholder="omp-1a2b3c4d"
            @blur="saveAndReset"
            @keyup.enter="saveAndReset"
          >
            <template #prepend>{{ t('omp.remoteEnrollIdShort') }}</template>
          </el-input>
        </div>
      </div>

      <div class="ra-field">
        <span class="ra-label">
          {{ t('omp.remoteEnrollment') }}
          <el-tooltip :content="t('omp.remoteEnrollmentHint')" placement="right">
            <MyIconButton name="Guide" :label="t('omp.remoteHintLabel')" :box-size="20" :size="13" />
          </el-tooltip>
        </span>
        <div class="ra-row">
          <span class="ra-state" :class="{ ok: enrolled }">
            {{ enrolled ? t('omp.remoteEnrolled') : t('omp.remoteNotEnrolled') }}
          </span>
          <MyButton size="small" variant="secondary" outline :disabled="busy" @click="confirmReenroll">
            <MyIcon name="Refresh" />
            <span>{{ t('omp.remoteReenroll') }}</span>
          </MyButton>
        </div>
      </div>

      <!-- 验证码：模式 + 自定义码同一行。自定义码明文回显，不再藏「已设置」。 -->
      <div class="ra-field">
        <span class="ra-label">
          {{ t('omp.remoteCodeMode') }}
          <el-tooltip :content="`${t('omp.remoteCodeHint')} ${t('omp.remoteCustomCodeHint')}`" placement="right">
            <MyIconButton name="Guide" :label="t('omp.remoteHintLabel')" :box-size="20" :size="13" />
          </el-tooltip>
        </span>
        <div class="ra-row">
          <el-radio-group
            :model-value="codeModeView"
            size="small"
            :disabled="busy"
            @update:model-value="(value: unknown) => applyCodeMode(value as RemoteCodeMode)"
          >
            <el-radio value="auto">{{ t('omp.remoteCodeModeAuto') }}</el-radio>
            <el-radio value="custom">{{ t('omp.remoteCodeModeCustom') }}</el-radio>
          </el-radio-group>
          <el-input
            v-if="codeModeView === 'custom'"
            v-model="customCode"
            size="small"
            maxlength="6"
            class="ra-code"
            placeholder="246813"
            @blur="saveCustomCode"
            @keyup.enter="saveCustomCode"
          />
        </div>
      </div>

      <!-- 有效期 / 只读 / 启用挤一行：都是「建房间时按什么算」的小开关 -->
      <div class="ra-field">
        <span class="ra-label">
          {{ t('omp.remoteRoomOptions') }}
          <el-tooltip
            :content="`${t('omp.remoteLinkTtlHint')} ${t('omp.remoteViewOnlyHint')} ${t('omp.remoteSinglePageNote')}`"
            placement="right"
          >
            <MyIconButton name="Guide" :label="t('omp.remoteHintLabel')" :box-size="20" :size="13" />
          </el-tooltip>
        </span>
        <div class="ra-row">
          <el-select
            :model-value="snapshot?.config.roomTtlDays ?? 30"
            size="small"
            class="ra-ttl"
            :disabled="busy"
            @change="(value: unknown) => saveTtl(Number(value))"
          >
            <el-option
              v-for="days in TTL_OPTIONS"
              :key="days"
              :value="days"
              :label="t('omp.remoteLinkTtlOption', { days })"
            />
          </el-select>
          <span class="ra-hint">{{ t('omp.remoteViewOnly') }}</span>
          <MyToggle
            :model-value="snapshot?.config.viewOnly ?? false"
            :disabled="busy"
            @update:model-value="(value) => saveViewOnly(value === true)"
          />
          <span class="ra-hint">{{ t('omp.remoteEnabled') }}</span>
          <MyToggle
            :model-value="enabled"
            :disabled="busy || Boolean(prerequisite)"
            @update:model-value="(value) => toggle(value === true)"
          />
        </div>
      </div>
      <p v-if="prerequisite" class="ra-hint warn">{{ prerequisite }}</p>

      <template v-if="enabled">
        <div class="ra-status-row">
          <span class="ra-dot" :class="phase" />
          <span class="ra-phase">{{ phaseText || t('omp.remotePhaseError') }}</span>
        </div>
        <p v-if="snapshot?.message" class="ra-hint warn">{{ snapshot.message }}</p>

        <div v-if="link" class="ra-link">
          <div class="ra-link-main">
            <img v-if="qrDataUrl" :src="qrDataUrl" class="ra-qr" :alt="t('omp.remoteQrAlt')" />
            <!-- 二维码右侧一栏：验证码、链接、按钮组全塞进来，省三截纵向空间 -->
            <div class="ra-link-side">
              <div v-if="code" class="ra-code-box">
                <span class="ra-code-label">{{ t('omp.remoteCodeLabel') }}</span>
                <span class="ra-code-value">{{ code }}</span>
                <span v-if="linkExpiryText" class="ra-hint">{{ linkExpiryText }}</span>
              </div>
              <p class="ra-link-text">{{ link.url }}</p>
              <p class="ra-hint">{{ t('omp.remoteCodePanelHint') }}</p>
            </div>
          </div>
          <!-- 按钮组放在二维码行下方整宽排：塞进右栏只有 318px，四个按钮放不下。
               启停不在这里——由上面的总开关负责，「停止」是它关闭方向的一部分。 -->
          <div class="ra-actions">
            <MyButton size="small" variant="secondary" outline @click="copyLink">
              <MyIcon name="CopyDocument" />
              <span>{{ t('omp.remoteCopyLink') }}</span>
            </MyButton>
            <MyButton size="small" variant="secondary" outline @click="run(remoteRefresh)">
              <MyIcon name="Refresh" />
              <span>{{ t('omp.remoteRefresh') }}</span>
            </MyButton>
            <MyButton size="small" variant="secondary" outline @click="toggleLogs">
              <MyIcon name="Document" />
              <span>{{ t('omp.remoteLogs') }}</span>
            </MyButton>
          </div>
          <pre v-if="logVisible" class="ra-log">{{ logText || t('omp.remoteLogsEmpty') }}</pre>
        </div>

        <!-- 房间还在建：没有按钮可点。开启/关闭由上面的总开关负责，
             此处只需说明在等什么，否则「开了却没反应」会被当成故障。 -->
        <div v-else class="ra-link">
          <p class="ra-hint">{{ t('omp.remoteLinkPending') }}</p>
        </div>
      </template>
    </div>

    <template #footer>
      <MyButton variant="secondary" @click="close">
        {{ t('omp.aboutClose') }}
      </MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.ra-body {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.ra-field {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.ra-label {
  font-size: $fs-sm;
  color: var(--text-secondary);
}

/* 验证码是照着敲的，等宽 + 宽字距才不会看错位。
   固定宽度而不是让它 flex:1：默认 el-input 是 100% 宽，会把同一行的
   单选组压到 115px 内折成两行（实测），「自定义」输入框就掉到下一行。 */
.ra-code {
  flex: 0 0 auto;
  width: 132px;
  font-family: $font-mono;
  letter-spacing: 4px;
}

.ra-enroll {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.ra-state {
  flex: 1;
  font-size: $fs-sm;
  color: var(--text-tertiary);

  /* 已登记是好事：用成功色区分，让「填了注册码但没注册上」一眼能看出来 */
  &.ok {
    color: var(--success);
  }
}

.ra-enable {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-top: $space-1;
}

.ra-status {
  margin-left: auto;
  font-size: $fs-sm;
  color: var(--text-tertiary);

  &.on {
    color: var(--success);
  }
}

.ra-status-row {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.ra-dot {
  width: 8px;
  height: 8px;
  border-radius: $radius-full;
  background: var(--text-disabled);

  &.running,
  &.active {
    background: var(--success);
  }

  &.connecting,
  &.starting {
    background: var(--accent);
  }

  &.error {
    background: var(--danger);
  }
}

.ra-phase {
  font-size: $fs-sm;
}

.ra-link {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: $space-2;
  padding-top: $space-2;
  border-top: 1px solid var(--border-subtle);
}

.ra-link-main {
  display: flex;
  gap: $space-3;
  align-items: stretch;
  width: 100%;
}

.ra-qr {
  flex-shrink: 0;
  width: 156px;
  height: 156px;
  border-radius: $radius-md;
  background: #fff;
}

/* 二维码右侧一栏：验证码、链接、按钮组全塞进来 */
.ra-link-side {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.ra-code-box {
  display: flex;
  align-items: baseline;
  gap: $space-2;
}

.ra-code-label {
  color: var(--text-secondary);
  font-size: $fs-xs;
}

.ra-code-value {
  color: var(--text-primary);
  font-family: $font-mono;
  font-size: 28px;
  font-weight: 600;
  line-height: 1.1;
  letter-spacing: 8px;
}

.ra-link-text {
  margin: 0;
  max-width: 100%;
  color: var(--text-tertiary);
  font-family: $font-mono;
  font-size: $fs-xs;
  word-break: break-all;
}

/* 四个按钮在 md 对话框的右栏（约 318px）放不下，实测溢出到 1029px 越出弹窗右缘。
   允许换行，窄窗口/长译文时自动折成两行而不是顶穿对话框。 */
.ra-actions {
  display: flex;
  flex-wrap: wrap;
  gap: $space-2;
}

.ra-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);

  &.warn {
    color: var(--warning);
  }
}

/* 连接日志：只看出问题时的远程相关行，限高滚动，不把弹窗顶爆 */
.ra-log {
  max-height: 180px;
  overflow: auto;
  margin: 0;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-family: $font-mono;
  font-size: $fs-xs;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
}

/* 有效期下拉与输入框同宽：字段右缘对齐，四档标签短也不该窄一截 */
.ra-ttl {
  width: 100px;
}

/* 只读开关与说明同行，省纵向空间 */
.ra-row {
  display: flex;
  align-items: center;
  gap: $space-2;
}

/* 注册码与编号并排：字段区从五行压到两行 */
.ra-secret {
  flex: 1;
  min-width: 0;
}

.ra-id {
  width: 176px;
}
</style>
