<script setup lang="ts">
/**
 * MCP 市场：官方注册表 + ModelScope MCP 广场。
 *
 * 条目配置在 Rust 侧归一化：包管理器分派（npx / uvx / docker）、版本钉住检查、
 * 远程端点与回环地址审计都在那里完成，这里只展示结果并收集必填输入。
 * 安装前把来源原始配置与完整启动命令原样展示——用户要能看到将执行什么。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { MyButton, MyCheckbox, MyDialog, MyEmpty, MyInput, MySegmented, toast } from '@/components/MyUI'
import {
  getMarketSources,
  installMcpMarketEntry,
  openExternalUrl,
  previewMcpMarketEntry,
  searchMcpMarket,
} from '@/api/omp/commands'
import type { McpMarketEntry, McpMarketPreview, McpMarketSource, MarketSources } from '@/api/omp/types'
import { useLocale } from '@/composables/useLocale'
import {
  activeMarketSources,
  canInstallMcp,
  describeMcpDraft,
  marketDescription,
  MCP_MARKET_SOURCES,
  searchReady,
  supportsBrowse,
  verdictTone,
} from '@/services/market/market-view'
import MarketAuditList from './MarketAuditList.vue'
import MarketSourcesDialog from './MarketSourcesDialog.vue'

const props = defineProps<{
  cwd?: string
  canUseProjectScope?: boolean
}>()
const emit = defineEmits<{ installed: [] }>()

const { t, locale } = useLocale()

const source = ref<McpMarketSource>('modelscope')
const keyword = ref('')
const entries = ref<McpMarketEntry[]>([])
const total = ref(0)
const page = ref(1)
const notice = ref('')
const loading = ref(false)
const loadingMore = ref(false)
const error = ref('')
const sources = ref<MarketSources>({ disabled: [], skillhubKeySet: false, skillhubKeyMasked: '' })
const sourcesVisible = ref(false)

const preview = ref<McpMarketPreview | null>(null)
const previewVisible = ref(false)
const previewLoading = ref(false)
const previewError = ref('')
const installing = ref(false)
const acceptRisky = ref(false)
const serverName = ref('')
const dialogScope = ref<'user' | 'project'>('user')
const inputs = ref<Record<string, string>>({})

let debounceTimer: ReturnType<typeof setTimeout> | null = null
let searchSeq = 0

const sourceOptions = computed(() =>
  activeMarketSources(MCP_MARKET_SOURCES, sources.value.disabled).map((id) => ({
    label: t(id === 'official' ? 'omp.marketSourceOfficial' : 'omp.marketSourceModelscope'),
    value: id,
  })),
)

const scopeOptions = computed(() => [
  { label: t('omp.marketScopeUser'), value: 'user' as const },
  ...(props.canUseProjectScope && props.cwd
    ? [{ label: t('omp.marketScopeProject'), value: 'project' as const }]
    : []),
])

const queryHint = computed(() => {
  if (source.value !== 'official') return ''
  if (!searchReady(source.value, keyword.value)) return t('omp.marketOfficialMinChars')
  return ''
})

const canInstall = computed(() => canInstallMcp(preview.value, acceptRisky.value, serverName.value))

const missingRequired = computed(() => {
  const value = preview.value
  if (!value) return []
  return value.inputs
    .filter((item) => item.required && !(inputs.value[item.name] ?? '').trim())
    .map((item) => item.name)
})

onMounted(async () => {
  await loadSources()
  await runSearch(1)
})

async function loadSources() {
  try {
    sources.value = await getMarketSources()
    const active = activeMarketSources(MCP_MARKET_SOURCES, sources.value.disabled)
    if (!active.includes(source.value)) source.value = active[0]
  } catch {
    // 读不到来源设置时按默认全启用处理
  }
}

async function runSearch(target: number) {
  if (!supportsBrowse(source.value) && !keyword.value.trim()) {
    entries.value = []
    total.value = 0
    notice.value = ''
    return
  }
  if (!searchReady(source.value, keyword.value)) {
    entries.value = []
    total.value = 0
    notice.value = 'official-min-chars'
    return
  }
  const seq = ++searchSeq
  if (target === 1) {
    loading.value = true
    error.value = ''
  } else {
    loadingMore.value = true
  }
  try {
    const result = await searchMcpMarket(source.value, keyword.value.trim(), target)
    if (seq !== searchSeq) return
    entries.value = target === 1 ? result.entries : [...entries.value, ...result.entries]
    total.value = result.total
    notice.value = result.notice
    page.value = target
  } catch (err) {
    if (seq !== searchSeq) return
    error.value = err instanceof Error ? err.message : t('omp.capLoadFailed')
  } finally {
    if (seq === searchSeq) {
      loading.value = false
      loadingMore.value = false
    }
  }
}

function scheduleSearch() {
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => void runSearch(1), 350)
}

function loadMore() {
  if (!loadingMore.value && entries.value.length < total.value) void runSearch(page.value + 1)
}

watch(source, () => {
  keyword.value = ''
  void runSearch(1)
})
watch(keyword, scheduleSearch)

async function openPreview(entry: McpMarketEntry) {
  previewLoading.value = true
  previewError.value = ''
  preview.value = null
  acceptRisky.value = false
  inputs.value = {}
  dialogScope.value = props.canUseProjectScope && props.cwd ? 'project' : 'user'
  previewVisible.value = true
  try {
    const result = await previewMcpMarketEntry(entry.source as McpMarketSource, entry.id, props.cwd)
    preview.value = result
    serverName.value = result.name
  } catch (err) {
    previewError.value = err instanceof Error ? err.message : t('omp.marketPreviewFailed')
  } finally {
    previewLoading.value = false
  }
}

async function install() {
  const value = preview.value
  if (!value || !canInstall.value || installing.value) return
  if (missingRequired.value.length > 0) {
    toast(t('omp.marketInputRequiredMissing', { fields: missingRequired.value.join('、') }), { type: 'error' })
    return
  }
  if (value.existingName && !serverName.value.trim()) return
  installing.value = true
  try {
    const outcome = await installMcpMarketEntry(
      value.source as McpMarketSource,
      value.id,
      value.auditHash,
      dialogScope.value,
      props.cwd,
      acceptRisky.value,
      serverName.value.trim(),
      inputs.value,
    )
    previewVisible.value = false
    toast(t('omp.marketInstallDone', { name: outcome.name }), { type: 'success' })
    emit('installed')
    await runSearch(page.value)
  } catch (err) {
    toast(err instanceof Error ? err.message : t('omp.marketInstallFailed'), { type: 'error' })
  } finally {
    installing.value = false
  }
}

function openUrl(url: string) {
  void openExternalUrl(url).catch(() => {})
}
</script>

<template>
  <div class="market-panel">
    <div class="market-toolbar">
      <MySegmented v-model="source" :options="sourceOptions" size="small" />
      <MyInput
        v-model="keyword"
        size="small"
        class="market-search"
        :placeholder="t('omp.marketSearchPlaceholderMcp')"
        clearable
      />
      <MyButton variant="secondary" size="small" :loading="loading" @click="runSearch(1)">
        {{ t('omp.capRefresh') }}
      </MyButton>
      <MyButton variant="secondary" size="small" @click="sourcesVisible = true">
        {{ t('omp.marketSourcesButton') }}
      </MyButton>
    </div>

    <p v-if="queryHint" class="market-hint">{{ queryHint }}</p>
    <p v-if="source === 'official' && !queryHint" class="market-hint">{{ t('omp.marketOfficialHint') }}</p>

    <p v-if="error" class="cap-error">{{ error }}</p>
    <MyEmpty v-else-if="!loading && entries.length === 0" :description="t('omp.marketEmpty')" :image-size="48" />

    <div v-else class="market-list" v-loading="loading">
      <div v-for="entry in entries" :key="`${entry.source}:${entry.id}`" class="market-row">
        <div class="market-row-main">
          <div class="market-row-title">
            <span class="market-name">{{ entry.name }}</span>
            <MyTag v-if="entry.verified" size="small" type="success">{{ t('omp.marketMcpVerified') }}</MyTag>
            <MyTag v-if="entry.transport === 'stdio'" size="small" type="info">{{ t('omp.marketTransportStdio') }}</MyTag>
            <MyTag v-else-if="entry.transport === 'remote'" size="small" type="warning">
              {{ t('omp.marketTransportRemote') }}
            </MyTag>
            <span v-if="entry.version" class="market-version">{{ entry.version }}</span>
          </div>
          <p class="market-desc">{{ marketDescription(entry.description, entry.descriptionEn, locale) }}</p>
          <p class="market-meta-line">
            <span v-if="entry.publisher">{{ entry.publisher }}</span>
            <span v-if="entry.downloads">{{ t('omp.marketDownloads', { n: entry.downloads }) }}</span>
          </p>
        </div>
        <div class="market-row-actions">
          <MyButton variant="secondary" size="small" @click="openPreview(entry)">{{ t('omp.marketInstall') }}</MyButton>
        </div>
      </div>

      <div class="market-footer">
        <span class="market-total">{{ t('omp.marketTotal', { n: total }) }}</span>
        <MyButton
          v-if="entries.length < total"
          variant="secondary"
          size="small"
          :loading="loadingMore"
          @click="loadMore"
        >
          {{ t('omp.marketLoadMore') }}
        </MyButton>
      </div>
    </div>

    <MyDialog
      v-model="previewVisible"
      :title="preview?.name || t('omp.marketAuditTitle')"
      width="720px"
      appendToBody
      dismissable
    >
      <div v-loading="previewLoading" class="market-preview">
        <p v-if="previewError" class="cap-error">{{ previewError }}</p>
        <template v-else-if="preview">
          <section class="market-section">
            <h4 class="market-section-title">{{ t('omp.marketMcpConfig') }}</h4>
            <p class="market-command market-mono">{{ describeMcpDraft(preview.draft) }}</p>
            <div class="market-kv">
              <span class="market-kv-label">{{ t('omp.marketServerName') }}</span>
              <MyInput v-model="serverName" size="small" :placeholder="preview.name" />
            </div>
            <p v-if="preview.existingName" class="market-warn">{{ t('omp.marketExistingServer') }}</p>
            <p class="market-hint">{{ t('omp.marketServerNameHint') }}</p>
            <p class="market-kv-label">{{ t('omp.marketScopeLabel') }}</p>
            <MySegmented v-model="dialogScope" :options="scopeOptions" size="small" />
          </section>

          <section v-if="preview.inputs.length" class="market-section">
            <h4 class="market-section-title">{{ t('omp.marketInputsTitle') }}</h4>
            <div v-for="input in preview.inputs" :key="input.name" class="market-input-row">
              <label class="market-input-label" :for="`market-input-${input.name}`">
                <span class="market-mono">{{ input.name }}</span>
                <MyTag v-if="input.required" size="small" type="warning">{{ t('omp.marketInputRequired') }}</MyTag>
                <MyTag v-if="input.secret" size="small" type="info">{{ t('omp.marketInputSecret') }}</MyTag>
              </label>
              <p v-if="input.description" class="market-hint">{{ input.description }}</p>
              <MyInput
                :id="`market-input-${input.name}`"
                v-model="inputs[input.name]"
                size="small"
                :type="input.secret ? 'password' : 'text'"
                autocomplete="off"
              />
            </div>
            <p class="market-hint">{{ t('omp.marketInputHint') }}</p>
          </section>

          <section class="market-section">
            <h4 class="market-section-title">
              {{ t('omp.marketAuditFindings') }}
              <MyTag size="small" :type="verdictTone(preview.verdict)">{{ t(`omp.marketVerdict_${preview.verdict}`) }}</MyTag>
            </h4>
            <MarketAuditList :findings="preview.findings" />
            <p v-for="note in preview.notes" :key="note" class="market-hint">{{ note }}</p>
          </section>

          <section class="market-section">
            <h4 class="market-section-title">{{ t('omp.marketMetadata') }}</h4>
            <div class="market-kv">
              <span class="market-kv-label">{{ t('omp.marketPublisher') }}</span>
              <span>{{ preview.publisher || '—' }}</span>
              <MyTag v-if="preview.verified" size="small" type="success">{{ t('omp.marketMcpVerified') }}</MyTag>
            </div>
            <div class="market-kv">
              <span class="market-kv-label">{{ t('omp.marketVersionLabel') }}</span>
              <span>{{ preview.version || '—' }}</span>
            </div>
            <div class="market-kv">
              <span class="market-kv-label">{{ t('omp.marketLicenseLabel') }}</span>
              <span>{{ preview.license || t('omp.marketLicenseNone') }}</span>
            </div>
            <div class="market-row-actions">
              <MyButton v-if="preview.website" variant="secondary" size="small" @click="openUrl(preview.website)">
                {{ t('omp.marketOpenWebsite') }}
              </MyButton>
              <MyButton v-if="preview.repository" variant="secondary" size="small" @click="openUrl(preview.repository)">
                {{ t('omp.marketOpenRepository') }}
              </MyButton>
            </div>
          </section>

          <section class="market-section">
            <h4 class="market-section-title">{{ t('omp.marketRawConfig') }}</h4>
            <pre class="market-raw">{{ preview.raw }}</pre>
          </section>

          <div v-if="preview.verdict === 'risky'" class="market-option market-risky">
            <MyCheckbox v-model="acceptRisky">{{ t('omp.marketAcceptRiskyMcp') }}</MyCheckbox>
          </div>
        </template>
      </div>
      <template #footer>
        <MyButton @click="previewVisible = false">{{ t('common.cancel') }}</MyButton>
        <MyButton v-if="preview" variant="primary" :loading="installing" :disabled="!canInstall" @click="install">
          {{ t('omp.marketConfirmInstall') }}
        </MyButton>
      </template>
    </MyDialog>

    <MarketSourcesDialog v-model="sourcesVisible" @changed="loadSources" />
  </div>
</template>

<style scoped lang="scss">
.market-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.market-toolbar {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.market-search {
  flex: 1;
  min-width: 180px;
}

.market-list {
  display: flex;
  flex-direction: column;
}

.market-row {
  display: flex;
  align-items: flex-start;
  gap: $space-3;
  padding: $space-3 0;
  border-bottom: 1px solid var(--border-subtle);
}

.market-row-main {
  flex: 1;
  min-width: 0;
}

.market-row-title {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.market-name {
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
}

.market-version {
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.market-desc {
  margin: $space-1 0 0;
  font-size: $fs-sm;
  color: var(--text-secondary);
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.market-meta-line {
  display: flex;
  gap: $space-3;
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  flex-wrap: wrap;
}

.market-row-actions {
  display: flex;
  gap: $space-2;
  flex: none;
}

.market-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: $space-3;
}

.market-total,
.market-hint {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.market-warn {
  margin: 0;
  font-size: $fs-xs;
  color: var(--warning);
}

.market-preview {
  display: flex;
  flex-direction: column;
  gap: $space-4;
  min-height: 120px;
}

.market-section {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.market-section-title,
.market-kv-label {
  margin: 0;
  display: flex;
  align-items: center;
  gap: $space-2;
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--text-tertiary);
}

.market-command {
  margin: 0;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  white-space: pre-wrap;
  word-break: break-all;
}

.market-kv {
  display: flex;
  align-items: center;
  gap: $space-2;
  font-size: $fs-sm;
  color: var(--text-primary);
}

.market-kv .market-kv-label {
  min-width: 72px;
  font-weight: 400;
}

.market-mono {
  font-family: $font-mono;
  font-size: $fs-xs;
  word-break: break-all;
}

.market-input-row {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.market-input-label {
  display: flex;
  align-items: center;
  gap: $space-2;
  font-size: $fs-sm;
  color: var(--text-primary);
}

.market-raw {
  margin: 0;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-secondary);
  max-height: 180px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
}

.market-option {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.market-risky {
  color: var(--danger);
}
</style>
