<script setup lang="ts">
/**
 * 宠物管理（重建版）：petdex 4868+ 只全网格浏览不现实（每页几十张整图缩略图
 * = 一次几十 MB 流量），改为四段式——
 *
 * - 当前宠物：本地缓存精灵图直接放 idle 动画预览（帧质检跳坏帧），一键本地库随机；
 * - 链接导入：petdex.dev 逛画廊 → 复制宠物页链接粘贴导入 → 桌宠窗口实时变身
 *   （pet://reload），精灵图由 Rust 下载并落盘缓存，导入后轮询本地库直至出现；
 * - 本地导入：选择宠物文件夹（pet.json + 精灵图，如 petdex 官方端安装目录）
 *   直接拷入缓存，不依赖网络与清单；
 * - 本地宠物库：列出已缓存宠物（离线可用，可搜索），点击换用、可删缓存；
 * - 清单本身走 Rust 磁盘缓存（24h TTL + ETag 304 刷新），打开管理页不再全量拉网。
 */
import { computed, ref, watch } from 'vue'
import { MyButton, MyDialog, MyInput, confirmDialog, toast } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { extractPetSlug, fetchPetdexPets, type PetdexPet } from '@/services/omp/petdex'
import {
  importPetFromFolder,
  listCachedPets,
  loadCachedPetSheet,
  removeCachedPet,
  type CachedPetInfo,
} from '@/services/omp/pet-cache'
import { analyzeSheetRows, buildKeyframesCSS } from '@/services/omp/pet-frames'
import { notifyPetReload } from '@/services/omp/pet-bridge'
import { isTauriRuntime } from '@/api/omp/bridge'
import { openExternalUrl, pickFolder } from '@/api/omp/commands'
import { formatFileSize, formatRelativeTime } from '@/utils/format'

const modelValue = defineModel<boolean>({ default: false })

const { t } = useLocale()
const settings = useOmpSettingsStore()

/* ---------- 清单（名字映射 + 导入校验；Rust 盘缓存，打开时静默加载） ---------- */

const pets = ref<PetdexPet[]>([])
const listLoading = ref(false)

/** 返回是否可用（true = 已加载或本就加载过；false = 拉取失败） */
async function ensurePetList(): Promise<boolean> {
  if (pets.value.length > 0) return true
  if (listLoading.value) return pets.value.length > 0
  listLoading.value = true
  try {
    pets.value = await fetchPetdexPets()
    return true
  } catch {
    return false
  } finally {
    listLoading.value = false
  }
}

function nameOf(slug: string): string {
  return pets.value.find((item) => item.slug === slug)?.displayName ?? slug
}

/** 本地库条目显示名：缓存 meta（在线下载 / 本地导入时写入）优先，清单名兜底 */
function entryName(entry: CachedPetInfo): string {
  return entry.displayName || nameOf(entry.slug)
}

/* ---------- 当前宠物：本地缓存 idle 动画预览 ---------- */

const previewSheet = ref<string | null>(null)
/** idle 行（row 0）的保留帧；质检前为 null（暂不放动画） */
const previewFrames = ref<number[] | null>(null)

const previewStyle = computed(() => {
  if (!previewSheet.value || !previewFrames.value) return null
  const n = previewFrames.value.length
  return {
    backgroundImage: `url("${previewSheet.value}")`,
    animation: `pet-kf-idle ${((n / 8) * 1.1).toFixed(3)}s linear infinite`,
  }
})

/** keyframes 全局注入（预览与设置页同文档；名字固定 pet-kf-idle，切宠物时替换内容） */
function injectPreviewKeyframes(frames: number[]): void {
  const id = 'pet-preview-kf'
  let el = document.getElementById(id) as HTMLStyleElement | null
  if (!el) {
    el = document.createElement('style')
    el.id = id
    document.head.appendChild(el)
  }
  el.textContent = buildKeyframesCSS({ idle: { row: 0 } }, { 0: frames }, 96)
}

watch(
  () => [modelValue.value, settings.desktopPetSlug] as const,
  async ([open, slug]) => {
    if (!open) return
    void ensurePetList()
    void refreshLibrary()
    previewSheet.value = null
    previewFrames.value = null
    if (!slug) return
    const sheet = await loadCachedPetSheet(slug)
    if (!sheet || settings.desktopPetSlug !== slug) return
    const plan = await analyzeSheetRows(sheet, [0])
    if (settings.desktopPetSlug !== slug) return // 预览期间又切了宠物
    previewSheet.value = sheet
    previewFrames.value = plan?.[0] ?? [0, 1, 2, 3, 4, 5, 6, 7]
    injectPreviewKeyframes(previewFrames.value)
  },
  { immediate: true },
)

/* ---------- 随机 / 导入 ---------- */

/** 只切换设置并通知桌宠重载（toast 由调用方按语义组织） */
async function applyPet(pet: PetdexPet | null): Promise<void> {
  if (pet) {
    settings.desktopPetSlug = pet.slug
    settings.desktopPetName = pet.displayName
  } else {
    settings.desktopPetSlug = ''
    settings.desktopPetName = ''
  }
  await notifyPetReload(settings.desktopPetSlug)
}

async function pick(pet: PetdexPet | null): Promise<void> {
  await applyPet(pet)
  toast(pet ? t('omp.desktopPetSwitched', { name: pet.displayName }) : t('omp.desktopPetRandomSet'), {
    type: 'success',
  })
}

/** 切换随机 = 从本地宠物库随机换一只（避开当前；库空回退全量清单随机） */
async function pickRandom(): Promise<void> {
  const entries = isTauriRuntime() ? await listCachedPets() : []
  const pool = entries.filter((entry) => entry.slug !== settings.desktopPetSlug)
  const candidates = pool.length > 0 ? pool : entries
  if (candidates.length === 0) {
    await pick(null)
    return
  }
  const chosen = candidates[Math.floor(Math.random() * candidates.length)]
  const name = entryName(chosen)
  await applyPet({ slug: chosen.slug, displayName: name, spritesheetUrl: '', petJsonUrl: '' })
  toast(t('omp.petBrowserRandomPicked', { name }), { type: 'success' })
}

/* ---------- 链接导入 ---------- */

const importSlug = ref('')
const importing = ref(false)

/** 从 petdex 链接导入：https://petdex.dev/pet/<slug> → <slug> */
async function importPet(): Promise<void> {
  const candidate = extractPetSlug(importSlug.value)
  if (!candidate || importing.value) return
  importing.value = true
  try {
    if (!(await ensurePetList())) {
      toast(t('omp.desktopPetPickFailed'), { type: 'warning' })
      return
    }
    const found = pets.value.find((item) => item.slug === candidate)
    if (!found) {
      toast(t('omp.petBrowserImportFail'), { type: 'warning' })
      return
    }
    importSlug.value = ''
    await pick(found)
    // 精灵图由桌宠窗口后台下载落盘（秒级到几十秒）：轮询本地库直到新条目出现，
    // 一次定时的 4 秒刷新在网络慢时会错过，表现为「导入成功但列表没加」
    void pollLibraryFor(found.slug)
  } finally {
    importing.value = false
  }
}

function openSite(): void {
  if (!isTauriRuntime()) return
  void openExternalUrl('https://petdex.dev').catch(() => undefined)
}

/* ---------- 本地导入（宠物文件夹 → 缓存） ---------- */

const importingLocal = ref(false)

async function importLocal(): Promise<void> {
  if (importingLocal.value || !isTauriRuntime()) return
  const picked = await pickFolder(t('omp.petBrowserLocalBtn'))
  if (!picked) return
  importingLocal.value = true
  try {
    const info = await importPetFromFolder(picked)
    await refreshLibrary()
    toast(t('omp.petBrowserImported', { name: info.displayName || info.slug }), { type: 'success' })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.petBrowserLocalInvalid'), { type: 'warning' })
  } finally {
    importingLocal.value = false
  }
}

/* ---------- 本地宠物库 ---------- */

const library = ref<CachedPetInfo[]>([])
const libraryLoading = ref(false)
const libraryKeyword = ref('')
/** 轮询令牌：见 pollLibraryFor */
let pollToken = 0

const filteredLibrary = computed(() => {
  const keyword = libraryKeyword.value.trim().toLowerCase()
  if (!keyword) return library.value
  return library.value.filter(
    (entry) =>
      entry.slug.toLowerCase().includes(keyword) ||
      (entry.displayName || '').toLowerCase().includes(keyword) ||
      nameOf(entry.slug).toLowerCase().includes(keyword),
  )
})

async function refreshLibrary(): Promise<void> {
  if (!isTauriRuntime()) return
  libraryLoading.value = true
  try {
    library.value = await listCachedPets()
  } catch (error) {
    // 之前只有 try/finally，失败会以未捕获拒绝冒出去（watch 里是 void 调用），
    // 用户看不到任何提示，只会看到列表空着
    toast(error instanceof Error ? error.message : t('omp.petLibraryLoadFailed'), { type: 'warning' })
  } finally {
    libraryLoading.value = false
  }
}

/** 导入后台下载期间轮询（2s 一次，上限 30s），新条目落盘即出现在列表里 */
async function pollLibraryFor(slug: string): Promise<void> {
  if (!isTauriRuntime()) return
  // 轮询令牌：关闭弹窗 / 再次导入 / 组件卸载都会让它自增，
  // 旧循环下一次醒来就退出——否则 30 秒内会并行跑着好几个循环
  const token = ++pollToken
  for (let attempt = 0; attempt < 15; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 2000))
    if (token !== pollToken || !modelValue.value) return
    try {
      const entries = await listCachedPets()
      if (token !== pollToken) return
      if (entries.some((entry) => entry.slug === slug)) {
        library.value = entries
        return
      }
    } catch {
      // 扫描偶发失败继续等下一轮
    }
  }
}

async function useCached(entry: CachedPetInfo): Promise<void> {
  await pick({
    slug: entry.slug,
    displayName: entryName(entry),
    spritesheetUrl: '',
    petJsonUrl: '',
  })
}

async function removeEntry(entry: CachedPetInfo): Promise<void> {
  const name = entryName(entry)
  const ok = await confirmDialog({
    title: t('omp.petBrowserRemoveTitle'),
    message: t('omp.petBrowserRemoveConfirm', { name }),
    type: 'warning',
  })
  if (!ok) return
  try {
    await removeCachedPet(entry.slug)
    toast(t('omp.petBrowserRemoved', { name }), { type: 'success' })
    await refreshLibrary()
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.petBrowserRemoveFailed'), { type: 'warning' })
  }
}
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="t('omp.petBrowserTitle')"
    size="lg"
    hide-footer
    dismissable
    @update:model-value="modelValue = $event"
  >
    <!-- 当前宠物 -->
    <div class="pb-section">
      <h4 class="pb-title">{{ t('omp.petBrowserCurrent') }}</h4>
      <div class="pb-current">
        <div class="pb-preview-viewport">
          <div v-if="previewStyle" class="pb-preview-strip" :style="previewStyle" />
        </div>
        <div class="pb-current-meta">
          <span class="pb-current-name">
            {{ settings.desktopPetSlug ? settings.desktopPetName || settings.desktopPetSlug : t('omp.desktopPetRandom') }}
          </span>
          <span v-if="settings.desktopPetSlug" class="pb-current-slug">{{ settings.desktopPetSlug }}</span>
        </div>
        <MyButton variant="secondary" size="small" @click="pickRandom">
          {{ t('omp.petBrowserRandomBtn') }}
        </MyButton>
      </div>
    </div>

    <!-- 链接导入 -->
    <div class="pb-section">
      <h4 class="pb-title">{{ t('omp.petBrowserImportTitle') }}</h4>
      <div class="pb-import">
        <div class="pb-import-grow">
          <MyInput
            v-model="importSlug"
            :placeholder="t('omp.petBrowserImportPlaceholder')"
            size="small"
            clearable
            @keyup.enter="importPet"
          />
        </div>
        <MyButton size="small" :loading="importing || listLoading" :disabled="!importSlug.trim()" @click="importPet">
          {{ t('omp.petBrowserImport') }}
        </MyButton>
        <MyButton variant="secondary" size="small" @click="openSite">
          {{ t('omp.petBrowserSite') }}
        </MyButton>
      </div>
      <p class="pb-hint">{{ t('omp.petBrowserImportHint') }}</p>
    </div>

    <!-- 本地导入 -->
    <div class="pb-section">
      <h4 class="pb-title">{{ t('omp.petBrowserLocalTitle') }}</h4>
      <div class="pb-import">
        <MyButton size="small" :loading="importingLocal" @click="importLocal">
          {{ t('omp.petBrowserLocalBtn') }}
        </MyButton>
      </div>
      <p class="pb-hint">{{ t('omp.petBrowserLocalHint') }}</p>
    </div>

    <!-- 本地宠物库 -->
    <div class="pb-section">
      <div class="pb-lib-head">
        <h4 class="pb-title">
          {{ t('omp.petBrowserLibrary') }}
          <span v-if="library.length > 0" class="pb-lib-count">{{ t('omp.petBrowserCount', { n: library.length }) }}</span>
        </h4>
        <div v-if="library.length > 1" class="pb-lib-search">
          <MyInput
            v-model="libraryKeyword"
            :placeholder="t('omp.petBrowserSearchPlaceholder')"
            size="small"
            clearable
          />
        </div>
      </div>
      <div v-loading="libraryLoading" class="pb-library">
        <div
          v-for="entry in filteredLibrary"
          :key="entry.slug"
          class="pb-lib-row"
          :class="{ active: entry.slug === settings.desktopPetSlug }"
        >
          <span class="pb-lib-name" :title="entry.slug">{{ entryName(entry) }}</span>
          <span class="pb-lib-meta">{{ formatFileSize(entry.bytes) }} · {{ formatRelativeTime(entry.cachedAt) }}</span>
          <span class="pb-flex" />
          <MyButton v-if="entry.slug === settings.desktopPetSlug" size="small" disabled>
            {{ t('omp.petBrowserActive') }}
          </MyButton>
          <MyButton v-else variant="secondary" size="small" @click="useCached(entry)">
            {{ t('omp.petBrowserApply') }}
          </MyButton>
          <MyButton variant="secondary" size="small" class="pb-lib-remove" @click="removeEntry(entry)">
            {{ t('omp.petBrowserRemove') }}
          </MyButton>
        </div>
        <p v-if="!libraryLoading && library.length === 0" class="pb-empty">
          {{ t('omp.petBrowserLibraryEmpty') }}
        </p>
        <p v-else-if="!libraryLoading && filteredLibrary.length === 0" class="pb-empty">
          {{ t('omp.petBrowserSearchEmpty') }}
        </p>
      </div>
      <p class="pb-hint">{{ t('omp.petBrowserLibraryHint') }}</p>
    </div>
  </MyDialog>
</template>

<style scoped lang="scss">
.pb-section {
  margin-bottom: $space-4;
}

.pb-title {
  margin: 0 0 $space-2;
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.pb-lib-count {
  margin-left: $space-2;
  font-size: $fs-xs;
  font-weight: 400;
  font-family: $font-mono;
  color: var(--text-disabled);
}

/* 当前宠物：预览动画 + 名称 + 随机 */
.pb-current {
  display: flex;
  align-items: center;
  gap: $space-3;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
}

/* 不能用 flex 居中：768px 的 strip 作为 flex 子项会被 shrink 压成视口宽，
   动画位移时整条移出裁剪区，预览只剩 transform=0 的一瞬有画面（= 闪烁） */
.pb-preview-viewport {
  position: relative;
  flex-shrink: 0;
  width: 96px;
  height: 104px;
  overflow: hidden;
  image-rendering: pixelated;
  background: var(--bg-surface);
  border-radius: $radius-sm;
}

/* 96×104 视口 + 768 宽精灵条（idle 行）；animation 全量走内联（keyframes 动态注入，避开 scoped 改名） */
.pb-preview-strip {
  display: block;
  flex-shrink: 0;
  width: 768px;
  height: 104px;
  background-repeat: no-repeat;
  background-size: 768px auto;
  background-position-y: 0;
  will-change: transform;
}

.pb-current-meta {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.pb-current-name {
  font-size: $fs-md;
  color: var(--text-primary);
}

.pb-current-slug {
  font-size: $fs-xs;
  font-family: $font-mono;
  color: var(--text-disabled);
}

.pb-import {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-bottom: $space-2;
}

/* MyInput 会把 class 透传到内层 el-input（不带本组件 scope id），scoped 选择器
   匹配不到——宽度控制在包裹层做，:deep 穿透给 el-input */
.pb-import-grow {
  flex: 1;
  min-width: 0;

  :deep(.el-input) {
    width: 100%;
  }
}

.pb-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-disabled);
}

/* 本地宠物库 */
.pb-lib-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-bottom: $space-2;

  .pb-title {
    margin: 0;
    white-space: nowrap;
  }
}

.pb-lib-search {
  width: 240px;
  margin-left: auto;

  :deep(.el-input) {
    width: 100%;
  }
}

/* 条目多时列表内滚动（max-height 截断） */
.pb-library {
  min-height: 60px;
  max-height: 264px;
  overflow-y: auto;
  margin-bottom: $space-2;
  padding-right: 2px;
}

.pb-lib-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;

  & + & {
    margin-top: $space-2;
  }

  &.active {
    border-color: var(--accent);
    background: var(--bg-surface);
  }
}

.pb-lib-name {
  max-width: 200px;
  font-size: $fs-sm;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pb-lib-meta {
  font-size: $fs-xs;
  font-family: $font-mono;
  color: var(--text-disabled);
}

.pb-lib-remove {
  margin-left: 0;
}

.pb-flex {
  flex: 1;
}

.pb-empty {
  padding: $space-4 0;
  text-align: center;
  font-size: $fs-sm;
  color: var(--text-disabled);
}
</style>
