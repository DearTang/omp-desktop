<script setup lang="ts">
/**
 * 技能市场：ModelScope 技能广场 + SkillHub 两个来源。
 *
 * 安装分三步（与 Rust 侧一致）：检索 → 预览（下载到暂存区并审计）→ 安装。
 * 预览不落技能目录；risky / 同名覆盖都要在弹窗里显式确认。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { MyButton, MyCheckbox, MyDialog, MyEmpty, MyInput, MySegmented, toast } from '@/components/MyUI'
import {
  deepScanSkillMarketEntry,
  getMarketSources,
  installSkillMarketEntry,
  openExternalUrl,
  previewSkillMarketEntry,
  searchSkillMarket,
} from '@/api/omp/commands'
import type { PluginScope } from '@/api/omp/commands'
import type { MarketSources, SkillMarketEntry, SkillMarketPreview, SkillMarketSource } from '@/api/omp/types'
import { useLocale } from '@/composables/useLocale'
import {
  marketDescription,
  reportTone,
  SKILL_MARKET_SOURCES,
  activeMarketSources,
  verdictTone,
} from '@/services/market/market-view'
import { formatFileSize } from '@/utils/format'
import MarketAuditList from './MarketAuditList.vue'
import MarketSourcesDialog from './MarketSourcesDialog.vue'

const props = defineProps<{
  cwd?: string
}>()
const emit = defineEmits<{ installed: [] }>()

const { t, locale } = useLocale()

const source = ref<SkillMarketSource>('modelscope')
const keyword = ref('')
const entries = ref<SkillMarketEntry[]>([])
const total = ref(0)
const page = ref(1)
const loading = ref(false)
const loadingMore = ref(false)
const error = ref('')
const sources = ref<MarketSources>({ disabled: [], skillhubKeySet: false, skillhubKeyMasked: '' })
const sourcesVisible = ref(false)

const preview = ref<SkillMarketPreview | null>(null)
const previewVisible = ref(false)
const previewLoading = ref(false)
const previewError = ref('')
const installing = ref(false)
const deepScanning = ref(false)
const acceptRisky = ref(false)
const forceOverwrite = ref(false)
const dialogScope = ref<PluginScope>('user')

let debounceTimer: ReturnType<typeof setTimeout> | null = null
let searchSeq = 0

const sourceOptions = computed(() =>
  activeMarketSources(SKILL_MARKET_SOURCES, sources.value.disabled).map((id) => ({
    label: t(id === 'modelscope' ? 'omp.marketSourceModelscope' : 'omp.marketSourceSkillhub'),
    value: id,
  })),
)

const scopeOptions = computed(() => [
  { label: t('omp.marketScopeUser'), value: 'user' as PluginScope },
  ...(props.cwd ? [{ label: t('omp.marketScopeProject'), value: 'project' as PluginScope }] : []),
])

const canInstall = computed(() => {
  const value = preview.value
  if (!value || value.verdict === 'blocked') return false
  if (value.verdict === 'risky' && !acceptRisky.value) return false
  return true
})

onMounted(async () => {
  await loadSources()
  await runSearch(1)
})

async function loadSources() {
  try {
    sources.value = await getMarketSources()
    const active = activeMarketSources(SKILL_MARKET_SOURCES, sources.value.disabled)
    if (!active.includes(source.value)) source.value = active[0]
  } catch {
    // 来源设置读不到时按默认全启用处理，市场仍可用
  }
}

async function runSearch(target: number) {
  const seq = ++searchSeq
  if (target === 1) {
    loading.value = true
    error.value = ''
  } else {
    loadingMore.value = true
  }
  try {
    const result = await searchSkillMarket(source.value, keyword.value.trim(), target)
    if (seq !== searchSeq) return
    entries.value = target === 1 ? result.entries : [...entries.value, ...result.entries]
    total.value = result.total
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

watch(source, () => void runSearch(1))
watch(keyword, scheduleSearch)

async function openPreview(entry: SkillMarketEntry) {
  previewLoading.value = true
  previewError.value = ''
  preview.value = null
  acceptRisky.value = false
  forceOverwrite.value = false
  dialogScope.value = props.cwd ? 'project' : 'user'
  previewVisible.value = true
  try {
    preview.value = await previewSkillMarketEntry(entry.source as SkillMarketSource, entry.id, dialogScope.value, props.cwd)
  } catch (err) {
    previewError.value = err instanceof Error ? err.message : t('omp.marketPreviewFailed')
  } finally {
    previewLoading.value = false
  }
}

async function runDeepScan() {
  const value = preview.value
  if (!value || deepScanning.value) return
  deepScanning.value = true
  try {
    preview.value = await deepScanSkillMarketEntry(value.stagingId, dialogScope.value, props.cwd)
    toast(t('omp.marketDeepScanDone'), { type: 'success' })
  } catch (err) {
    toast(err instanceof Error ? err.message : t('omp.marketDeepScanFailed'), { type: 'error' })
  } finally {
    deepScanning.value = false
  }
}

async function install() {
  const value = preview.value
  if (!value || !canInstall.value || installing.value) return
  installing.value = true
  try {
    const outcome = await installSkillMarketEntry(
      value.stagingId,
      dialogScope.value,
      props.cwd,
      acceptRisky.value,
      forceOverwrite.value,
    )
    previewVisible.value = false
    toast(
      outcome.quarantined
        ? t('omp.marketInstallQuarantined', { name: outcome.name })
        : t('omp.marketInstallDone', { name: outcome.name }),
      { type: outcome.quarantined ? 'error' : 'success' },
    )
    await runSearch(1)
    emit('installed')
  } catch (err) {
    toast(err instanceof Error ? err.message : t('omp.marketInstallFailed'), { type: 'error' })
  } finally {
    installing.value = false
  }
}

function openHomepage(url: string) {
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
        :placeholder="t('omp.marketSearchPlaceholder')"
        clearable
      />
      <MyButton variant="secondary" size="small" :loading="loading" @click="runSearch(1)">
        {{ t('omp.capRefresh') }}
      </MyButton>
      <MyButton variant="secondary" size="small" @click="sourcesVisible = true">
        {{ t('omp.marketSourcesButton') }}
      </MyButton>
    </div>

    <p v-if="error" class="cap-error">{{ error }}</p>
    <MyEmpty v-else-if="!loading && entries.length === 0" :description="t('omp.marketEmpty')" :image-size="48" />

    <div v-else class="market-list" v-loading="loading">
      <div v-for="entry in entries" :key="`${entry.source}:${entry.id}`" class="market-row">
        <div class="market-row-main">
          <div class="market-row-title">
            <span class="market-name">{{ entry.name }}</span>
            <MyTag v-if="entry.installed" size="small" type="success">{{ t('omp.marketInstalledTag') }}</MyTag>
            <MyTag v-if="entry.requiresApiKey" size="small" type="info">{{ t('omp.marketApiKeyTag') }}</MyTag>
            <span v-if="entry.version" class="market-version">{{ entry.version }}</span>
          </div>
          <p class="market-desc">{{ marketDescription(entry.description, entry.descriptionEn, locale) }}</p>
          <p class="market-meta-line">
            <span v-if="entry.publisher">{{ entry.publisher }}</span>
            <span v-if="entry.license">{{ entry.license }}</span>
            <span v-else class="market-license-none">{{ t('omp.marketLicenseNone') }}</span>
            <span>{{ t('omp.marketDownloads', { n: entry.downloads }) }}</span>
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
            <h4 class="market-section-title">{{ t('omp.marketAuditOverview') }}</h4>
            <div class="market-kv">
              <span class="market-kv-label">{{ t('omp.marketPublisher') }}</span>
              <span>{{ preview.publisher || '—' }}</span>
              <MyTag v-if="preview.publisherVerified" size="small" type="success">
                {{ t('omp.marketPublisherVerified') }}
              </MyTag>
            </div>
            <div class="market-kv">
              <span class="market-kv-label">{{ t('omp.marketVersionLabel') }}</span>
              <span>{{ preview.version || '—' }}</span>
            </div>
            <div class="market-kv">
              <span class="market-kv-label">{{ t('omp.marketLicenseLabel') }}</span>
              <span>{{ preview.license || t('omp.marketLicenseNone') }}</span>
            </div>
            <div class="market-kv">
              <span class="market-kv-label">{{ t('omp.marketSkillNameLabel') }}</span>
              <span class="market-mono">{{ preview.skillName }}</span>
            </div>
            <MyButton v-if="preview.homepage" variant="secondary" size="small" @click="openHomepage(preview.homepage)">
              {{ t('omp.marketOpenHomepage') }}
            </MyButton>
          </section>

          <section class="market-section">
            <h4 class="market-section-title">{{ t('omp.marketAuditIntegrity') }}</h4>
            <ul class="market-check-list">
              <li v-for="check in preview.integrity" :key="check.name" class="market-check-row">
                <MyTag size="small" :type="check.ok ? 'success' : 'danger'">
                  {{ check.ok ? t('omp.marketVerifyOk') : t('omp.marketVerifyFail') }}
                </MyTag>
                <span class="market-check-name">{{ check.name }}</span>
                <span class="market-check-detail">{{ check.detail }}</span>
              </li>
            </ul>
            <p v-if="preview.rejected.length" class="market-rejected">
              {{ t('omp.marketAuditRejected', { n: preview.rejected.length }) }}：{{ preview.rejected.join('、') }}
            </p>
          </section>

          <section v-if="preview.platformReports.length" class="market-section">
            <h4 class="market-section-title">{{ t('omp.marketAuditPlatform') }}</h4>
            <ul class="market-check-list">
              <li v-for="report in preview.platformReports" :key="report.lab" class="market-check-row">
                <MyTag size="small" :type="reportTone(report.status)">{{ report.statusText || report.status }}</MyTag>
                <span class="market-check-name">{{ report.lab }}</span>
                <MyButton
                  v-if="report.url"
                  variant="secondary"
                  size="small"
                  @click="openHomepage(report.url)"
                >
                  {{ t('omp.marketReportOpen') }}
                </MyButton>
              </li>
            </ul>
          </section>

          <section class="market-section">
            <h4 class="market-section-title">
              {{ t('omp.marketAuditFindings') }}
              <MyTag size="small" :type="verdictTone(preview.verdict)">{{ t(`omp.marketVerdict_${preview.verdict}`) }}</MyTag>
            </h4>
            <p v-if="preview.verdict === 'blocked'" class="market-blocked">{{ preview.blockedReason }}</p>
            <MarketAuditList :findings="preview.findings" :probe-hits="preview.probeHits" />
          </section>

          <section class="market-section">
            <h4 class="market-section-title">
              {{ t('omp.marketAuditFiles', { n: preview.fileCount, size: formatFileSize(preview.byteCount) }) }}
            </h4>
            <ul class="market-file-list">
              <li v-for="file in preview.files.slice(0, 40)" :key="file.path">
                <span class="market-mono">{{ file.path }}</span>
                <span class="market-file-size">{{ formatFileSize(file.bytes) }}</span>
              </li>
            </ul>
            <p v-if="preview.files.length > 40" class="market-hint">
              {{ t('omp.marketFilesTruncated', { n: preview.files.length - 40 }) }}
            </p>
          </section>

          <div class="market-section">
            <p class="market-kv-label">{{ t('omp.marketScopeLabel') }}</p>
            <MySegmented v-model="dialogScope" :options="scopeOptions" size="small" />
            <div v-if="preview.existingDir" class="market-option">
              <MyCheckbox v-model="forceOverwrite">{{ t('omp.marketForceOverwrite') }}</MyCheckbox>
              <span class="market-hint market-mono">{{ preview.existingDir }}</span>
            </div>
            <div v-if="preview.verdict === 'risky'" class="market-option market-risky">
              <MyCheckbox v-model="acceptRisky">{{ t('omp.marketAcceptRisky') }}</MyCheckbox>
            </div>
          </div>
        </template>
      </div>
      <template #footer>
        <MyButton @click="previewVisible = false">{{ t('common.cancel') }}</MyButton>
        <MyButton
          v-if="preview && preview.verdict !== 'blocked'"
          variant="secondary"
          :loading="deepScanning"
          @click="runDeepScan"
        >
          {{ preview.deepScanned ? t('omp.marketDeepScanAgain') : t('omp.marketDeepScan') }}
        </MyButton>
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

.market-version,
.market-file-size {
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

.market-license-none {
  font-style: italic;
}

.market-row-actions {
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

.market-section-title {
  margin: 0;
  display: flex;
  align-items: center;
  gap: $space-2;
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.market-kv {
  display: flex;
  align-items: center;
  gap: $space-2;
  font-size: $fs-sm;
  color: var(--text-primary);
}

.market-kv-label {
  min-width: 72px;
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.market-mono {
  font-family: $font-mono;
  font-size: $fs-xs;
  word-break: break-all;
}

.market-check-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.market-check-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  font-size: $fs-sm;
}

.market-check-name {
  color: var(--text-primary);
}

.market-check-detail {
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.market-file-list {
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 160px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.market-file-list li {
  display: flex;
  justify-content: space-between;
  gap: $space-2;
}

.market-rejected,
.market-blocked {
  margin: 0;
  font-size: $fs-xs;
  color: var(--danger);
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
