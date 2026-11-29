<script setup lang="ts">
/**
 * 配额「变量」弹窗：这条源所有可用占位符的实际取值 + 渲染后的请求。
 *
 * 为什么要有这一屏：`{{apiKey}}` / `{{token}}` / `{{baseUrl}}` 的真实值散落在
 * models.yml、应用私有配置与登录抓取目录里，用户在编辑器里看不见任何一个字面值
 * ——脚本查不通时只能靠猜。这里把「现在到底会渲染成什么」摆出来。
 *
 * 同时给出请求预览（渲染后的 URL / 请求头 / 请求体），可以整段复制成 curl
 * 拿出去在终端里重放：脚本之外的故障（地址拼错、鉴权头没带）在应用外也一样能复现。
 *
 * 数据全部来自 Rust 命令 `quota_script_vars`：前端不自己拼占位符，也不读配置文件。
 * 该命令在远程端分级里是 deny（返回值含明文凭据）。
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyIcon, toast } from '@/components/MyUI'
import type { QuotaRequestPreview, QuotaScriptVar, QuotaScriptVars } from '@/api/omp/types'

defineOptions({ name: 'QuotaVarsDialog' })

const props = defineProps<{
  modelValue: boolean
  /** Rust 侧算好的变量与请求预览；null = 还没取到（或取了失败） */
  data: QuotaScriptVars | null
  /** 取数失败原因 */
  error?: string
  loading?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [boolean]
  /** 点「重新读取」：父组件重新问一次 Rust（改了 Base URL / 凭据后要刷新） */
  refresh: []
}>()

const { t } = useLocale()

/** 已点开明文的凭据名：默认打码，逐行切换（不是全局开关——一次全露的风险更大） */
const revealed = ref<Set<string>>(new Set())

watch(
  () => props.modelValue,
  (open) => {
    // 关闭即复位：下次打开默认仍是打码状态
    if (!open) revealed.value = new Set()
  },
)

function toggleReveal(name: string): void {
  const next = new Set(revealed.value)
  if (next.has(name)) next.delete(name)
  else next.add(name)
  revealed.value = next
}

/** 展示用文本：凭据未展开时只留头尾几位，够核对、不够泄漏 */
function displayValue(item: QuotaScriptVar): string {
  if (!item.value) return ''
  if (!item.secret || revealed.value.has(item.name)) return item.value
  return maskSecret(item.value)
}

function maskSecret(value: string): string {
  if (value.length <= 8) return '•'.repeat(value.length)
  return `${value.slice(0, 4)}${'•'.repeat(Math.min(16, value.length - 8))}${value.slice(-4)}`
}

/** 请求头里的凭据同样默认打码 */
const revealedHeaders = ref<Set<string>>(new Set())

/**
 * 这个请求头是不是凭据（决定要不要打码与给切换按钮）。
 *
 * 按**值**判而不是枚举头名：头名写法太多（api-key / apikey /
 * x-goog-api-key / proxy-authorization / x-auth-token…），漏一个就让明文
 * 裸奔；而值一定来自 `{{apiKey}}` 这类 secret 变量，前缀可判。
 */
function isSecretHeaderValue(value: string): boolean {
  return /^(bearer\s|sk-|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox[baprs]-|glpat-|AIza|eyJ)/i.test(value.trim())
}

function isSecretHeader(name: string, value: string): boolean {
  // 名字先过一遍常见的（即使值还没渲染出可判前缀，也按凭据对待）
  if (/^(authorization|proxy-authorization|cookie|.*-api-key|x-api-key|api-?key|.*-auth-?token|x-auth-token|.*token)$/i.test(name)) {
    return true
  }
  return isSecretHeaderValue(value)
}

function headerDisplay(request: QuotaRequestPreview, name: string): string {
  const value = request.headers[name]
  if (!isSecretHeader(name, value)) return value
  const key = `${request.name}:${name}`
  if (revealedHeaders.value.has(key)) return value
  return maskSecret(value)
}

/**
 * 请求体打码：`{{apiKey}}` 会被 Rust 渲染成明文，与请求头同一套处理。
 *
 * 只做「secret 变量值 → 掩码」的字符串替换：请求体多半是 JSON，整体当
 * 纯文本替换比解析后重建更安全（不会改变用户声明的格式）。
 */
function bodyDisplay(request: QuotaRequestPreview): string {
  let text = request.body
  for (const item of props.data?.vars ?? []) {
    if (!item.secret || !item.value) continue
    if (!text.includes(item.value)) continue
    text = text.split(item.value).join(maskSecret(item.value))
  }
  return text
}

function toggleHeader(request: QuotaRequestPreview, name: string): void {
  const key = `${request.name}:${name}`
  const next = new Set(revealedHeaders.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  revealedHeaders.value = next
}

const hasVars = computed(() => (props.data?.vars.length ?? 0) > 0)
const hasRequests = computed(() => (props.data?.requests.length ?? 0) > 0)

async function copy(text: string, doneKey: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    toast(t(doneKey), { type: 'success' })
  } catch {
    toast(t('omp.quotaCopyFailed'), { type: 'error' })
  }
}

/** 复制成 curl：脚本之外的故障也能在应用外重放 */
function toCurl(request: QuotaRequestPreview): string {
  const parts = [`curl -X ${request.method || 'GET'} '${request.url}'`]
  for (const [name, value] of Object.entries(request.headers)) {
    parts.push(`  -H '${name}: ${value}'`)
  }
  if (request.body) parts.push(`  --data-raw '${request.body.replace(/'/g, `'\\''`)}'`)
  return parts.join(' \\\n')
}

/** 占位符的写法。不在模板里直接拼 `{{`：Vue 会把它当插值起始符 */
function placeholderOf(name: string): string {
  return `{{${name}}}`
}

/** 变量来源的中文标签（Rust 给的是稳定英文枚举，翻译放前端） */
function originLabel(origin: string): string {
  if (origin === 'credential') return t('omp.quotaVarsOriginCredential')
  if (origin === 'extra') return t('omp.quotaVarsOriginExtra')
  return t('omp.quotaVarsOriginBuiltin')
}
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="t('omp.quotaVarsTitle')"
    size="lg"
    body-scroll
    dismissable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="qv-body">
      <p class="qv-hint">{{ t('omp.quotaVarsHint') }}</p>

      <p v-if="error" class="qv-error">{{ error }}</p>
      <p v-else-if="loading" class="qv-hint">{{ t('omp.quotaVarsLoading') }}</p>

      <!-- 占位符表：模板里写 {{name}}，这里给出渲染后的真实值 -->
      <section v-if="hasVars" class="qv-section">
        <header class="qv-section-head">
          <span class="qv-section-title">{{ t('omp.quotaVarsSectionPlaceholders') }}</span>
          <code class="qv-syntax">{{ t('omp.quotaVarsSyntax') }}</code>
        </header>
        <div class="qv-table">
          <div class="qv-row qv-row-head">
            <span>{{ t('omp.quotaVarsName') }}</span>
            <span>{{ t('omp.quotaVarsValue') }}</span>
            <span>{{ t('omp.quotaVarsOrigin') }}</span>
          </div>
          <!-- key 带 origin：extraVars 允许用户建与内建同名的变量（Rust 不做去重），
               只按 name 做 key 会撞行，且 revealed Set 会同时展开两行 -->
          <div v-for="item in data?.vars ?? []" :key="`${item.origin}:${item.name}`" class="qv-row">
            <code class="qv-name">{{ placeholderOf(item.name) }}</code>
            <div class="qv-value-cell">
              <code class="qv-value" :class="{ 'qv-value-empty': !item.value }">
                {{ item.value ? displayValue(item) : t('omp.quotaVarsEmpty') }}
              </code>
              <button
                v-if="item.secret && item.value"
                type="button"
                class="qv-mini"
                :aria-label="revealed.has(item.name) ? t('omp.quotaVarsHide') : t('omp.quotaVarsShow')"
                @click="toggleReveal(item.name)"
              >
                {{ revealed.has(item.name) ? t('omp.quotaVarsHide') : t('omp.quotaVarsShow') }}
              </button>
              <button
                v-if="item.value"
                type="button"
                class="qv-mini"
                :aria-label="t('omp.quotaVarsCopy')"
                @click="copy(item.value, 'omp.quotaVarsCopied')"
              >
                {{ t('omp.quotaVarsCopy') }}
              </button>
              <span v-if="item.note" class="qv-note">{{ item.note }}</span>
            </div>
            <span class="qv-origin">{{ originLabel(item.origin) }}</span>
          </div>
        </div>
      </section>

      <!-- 脚本内可直接用的东西：与占位符不是一回事（它们在 JS 里，不进请求） -->
      <section class="qv-section">
        <header class="qv-section-head">
          <span class="qv-section-title">{{ t('omp.quotaVarsSectionScript') }}</span>
        </header>
        <ul class="qv-list">
          <li><code>response</code> — {{ t('omp.quotaVarsScriptResponse') }}</li>
          <li><code>console.log(...)</code> / <code>consoleLog(...)</code> — {{ t('omp.quotaVarsScriptConsole') }}</li>
          <li>{{ t('omp.quotaVarsScriptBuiltins') }}</li>
        </ul>
      </section>

      <!-- 渲染后的请求：脚本之外的故障（地址 / 鉴权头）也能在这里看出来 -->
      <section v-if="hasRequests" class="qv-section">
        <header class="qv-section-head">
          <span class="qv-section-title">{{ t('omp.quotaVarsSectionRequests') }}</span>
        </header>
        <div v-for="(request, index) in data?.requests ?? []" :key="index" class="qv-request">
          <div class="qv-request-head">
            <code class="qv-request-name">{{ request.name || t('omp.quotaVarsSingleRequest') }}</code>
            <code class="qv-request-line">{{ request.method }} {{ request.url }}</code>
            <MyButton variant="secondary" size="small" @click="copy(toCurl(request), 'omp.quotaVarsCurlCopied')">
              {{ t('omp.quotaVarsCopyCurl') }}
            </MyButton>
          </div>
          <p v-if="request.error" class="qv-error">{{ request.error }}</p>
          <div v-else class="qv-headers">
            <div v-for="(_, name) in request.headers" :key="name" class="qv-header-row">
              <code class="qv-header-name">{{ name }}</code>
              <code class="qv-header-value">{{ headerDisplay(request, name) }}</code>
              <button
                v-if="isSecretHeader(name, request.headers[name] ?? '')"
                type="button"
                class="qv-mini"
                :aria-label="revealedHeaders.has(`${request.name}:${name}`) ? t('omp.quotaVarsHide') : t('omp.quotaVarsShow')"
                @click="toggleHeader(request, name)"
              >
                {{ revealedHeaders.has(`${request.name}:${name}`) ? t('omp.quotaVarsHide') : t('omp.quotaVarsShow') }}
              </button>
            </div>
            <pre v-if="request.body" class="qv-body-preview">{{ bodyDisplay(request) }}</pre>
          </div>
        </div>
      </section>

      <p v-if="data" class="qv-footnote">
        {{ data.customScript ? t('omp.quotaVarsScriptCustom') : t('omp.quotaVarsScriptDefault') }}
      </p>
    </div>

    <template #footer>
      <MyButton variant="secondary" :loading="loading" @click="emit('refresh')">
        <template #prefix><MyIcon name="Refresh" /></template>
        {{ t('omp.quotaVarsRefresh') }}
      </MyButton>
      <MyButton variant="secondary" @click="emit('update:modelValue', false)">{{ t('omp.quotaVarsClose') }}</MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.qv-body {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.qv-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.qv-error {
  margin: 0;
  font-size: $fs-xs;
  color: var(--danger);
  white-space: pre-wrap;
}

.qv-section {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.qv-section-head {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.qv-section-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.qv-syntax {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.qv-table {
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  overflow: hidden;
}

.qv-row {
  display: grid;
  grid-template-columns: minmax(120px, max-content) 1fr minmax(80px, max-content);
  gap: $space-2;
  align-items: start;
  padding: $space-2 $space-3;
  font-size: $fs-xs;

  & + & {
    border-top: 1px solid var(--border-subtle);
  }
}

.qv-row-head {
  background: var(--bg-elevated);
  font-weight: 600;
  color: var(--text-secondary);
}

.qv-name {
  font-family: var(--font-mono, monospace);
  color: var(--accent);
}

.qv-value-cell {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: $space-1;
  min-width: 0;
}

/* 长凭据要能换行显示而不是撑破表格 */
.qv-value {
  font-family: var(--font-mono, monospace);
  color: var(--text-primary);
  word-break: break-all;
}

.qv-value-empty {
  color: var(--text-tertiary);
  font-style: italic;
}

.qv-origin {
  color: var(--text-tertiary);
}

.qv-note {
  color: var(--warning, var(--text-tertiary));
}

.qv-mini {
  padding: 0 $space-1;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    color: var(--text-primary);
    border-color: var(--accent);
  }
}

.qv-list {
  margin: 0;
  padding-left: $space-4;
  font-size: $fs-xs;
  color: var(--text-secondary);
  line-height: 1.7;

  code {
    font-family: var(--font-mono, monospace);
    color: var(--accent);
  }
}

.qv-request {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
}

.qv-request-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.qv-request-name {
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--text-primary);
}

.qv-request-line {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono, monospace);
  font-size: $fs-xs;
  color: var(--text-secondary);
  word-break: break-all;
}

.qv-headers {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.qv-header-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  font-size: $fs-xs;
}

.qv-header-name {
  font-family: var(--font-mono, monospace);
  color: var(--text-tertiary);
  min-width: 140px;
}

.qv-header-value {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono, monospace);
  color: var(--text-secondary);
  word-break: break-all;
}

.qv-body-preview {
  margin: 0;
  padding: $space-1 $space-2;
  border-radius: $radius-sm;
  background: var(--bg-base);
  font-family: var(--font-mono, monospace);
  font-size: $fs-xs;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-all;
}

.qv-footnote {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}
</style>
