<script setup lang="ts">
/**
 * 技能管理：真实清单（项目 .omp/skills、用户 ~/.omp/agent/skills、
 * 自动习得 managed-skills、.agent[s]/skills、已安装插件的 skills），
 * SKILL.md frontmatter 驱动；禁用写入 omp config.yml 的 skills.ignoredSkills。
 *
 * 插件技能的中文描述取安检扫描生成的 summary（讲安全属性，不是功能说明），
 * tooltip 里标明口径并附英文原文。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MySegmented, MyTag, MyTooltip, confirmDialog, toast } from '@/components/MyUI'
import type { SkillEntry } from '@/api/omp/types'
import { deleteSkill, listCapabilities, saveSkill, setSkillEnabled, skillSecurityState } from '@/api/omp/commands'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useWorkspaceScopedRefresh } from '@/composables/useWorkspaceScopedRefresh'
import SkillMarketPanel from './SkillMarketPanel.vue'

const { t } = useLocale()
const settings = useOmpSettingsStore()

const entries = ref<SkillEntry[]>([])
/** 插件技能的中文摘要（安检扫描生成，键 = 技能名） */
const pluginSummaries = ref<Record<string, string>>({})
const loading = ref(false)
const saving = ref(false)
const loadError = ref('')
const keyword = ref('')

/** 面板视图：已安装清单 / 市场。市场只做检索与安装，安装后回到清单。 */
const view = ref<'installed' | 'market'>('installed')
const viewOptions = computed(() => [
  { label: t('omp.marketTabInstalled'), value: 'installed' },
  { label: t('omp.marketTabBrowse'), value: 'market' },
])
/** 安检记录条数（隔离 / 待审）；只做提示徽标，读不到不影响清单。 */
const securityRecordCount = ref(0)

const dialogVisible = ref(false)
const draft = ref({ name: '', description: '', content: '' })

const filtered = computed(() => {
  const query = keyword.value.trim().toLowerCase()
  if (!query) return entries.value
  return entries.value.filter(
    (entry) => entry.name.toLowerCase().includes(query) || entry.description.toLowerCase().includes(query),
  )
})

function sourceLabel(source: SkillEntry['source']): string {
  if (source === 'project') return t('omp.capSourceProject')
  if (source === 'user') return t('omp.capSourceUser')
  if (source === 'managed') return t('omp.capSourceManaged')
  return t('omp.capSourceAgents')
}

/** 插件来源的标签：插件名 @ 版本。用户认的是插件名，不是内部 id。 */
function pluginLabel(entry: SkillEntry): string {
  const name = entry.pluginName?.trim()
  if (!name) return t('omp.capSourcePlugin')
  const version = entry.pluginVersion?.trim()
  return version ? `${name} @ ${version}` : name
}

/** 用户/自动习得目录下的技能可删除；项目与 .agent 来源只读 */
const removable = (entry: SkillEntry) => entry.source === 'user' || entry.source === 'managed'

/**
 * 桌面端内置技能的统一前缀（与 Rust `builtin_skills::BUILTIN_PREFIX` 约定一致）。
 *
 * 这里按前缀判断而不是让后端下发字段：前缀是桌面端保留的命名空间，
 * 少一次 API/类型改动；用户自建同名前缀也会被标成内置，说明文案里已写明。
 */
const BUILTIN_PREFIX = 'omp_dt_'
const isBuiltin = (entry: SkillEntry) => entry.name.startsWith(BUILTIN_PREFIX)

const generation = useWorkspaceScopedRefresh(refresh)

async function refresh() {
  const current = generation()
  loading.value = true
  loadError.value = ''
  try {
    const snapshot = await listCapabilities(settings.activeWorkspace || undefined)
    if (current !== generation()) return // 已被工作区切换后的请求取代，丢弃迟到结果
    entries.value = snapshot.skills
    pluginSummaries.value = snapshot.pluginSkillSummaries ?? {}
    void skillSecurityState()
      .then((state) => {
        if (current === generation()) securityRecordCount.value = state.blacklist.length
      })
      .catch(() => {})
  } catch (error) {
    if (current !== generation()) return
    loadError.value = error instanceof Error ? error.message : t('omp.capLoadFailed')
  } finally {
    if (current !== generation()) return
    loading.value = false
  }
}

/** 遮蔽来源的展示名：`plugin` / `claude` 是 GUI 内部口径，要翻成人看的词 */
function shadowSourceLabel(source: string): string {
  if (source === 'plugin') return t('omp.capSourcePlugin')
  if (source === 'claude') return t('omp.skillShadowSourceClaude')
  return source
}

/** shadowedBy 原文 → 展示文本（`agents, plugin` → `.agent、插件） */
function shadowSourcesText(shadowedBy: string): string {
  return shadowedBy
    .split(',')
    .map((item) => shadowSourceLabel(item.trim()))
    .filter(Boolean)
    .join('、')
}

/**
 * 插件技能的展示描述：安检中文摘要优先，否则英文原文。
 *
 * 摘要讲的是安全属性（有无外发 / 执行 / 注入），不是功能说明——tooltip 必须说清，
 * 否则用户会把它当成「这个技能能干什么」读。英文原文始终留在 title 里可对照。
 */
function descOf(entry: SkillEntry): { text: string; tip: string } {
  const summary = pluginSummaries.value[entry.name]
  if (entry.source === 'plugin' && summary) {
    return { text: summary, tip: `${t('omp.skillPluginDescTip')}\n\n${entry.description || ''}` }
  }
  return { text: entry.description || '—', tip: '' }
}

/** 描述按技能名预计算一次：模板里 `descOf` 会被调用两次（title + 正文），
 *  每次都走一次 locale 查找。整表几十行 × 两次 = 每帧几十次多余查表。 */
const descMap = computed(() => {
  const map: Record<string, { text: string; tip: string }> = {}
  for (const entry of entries.value) map[entry.name] = descOf(entry)
  return map
})

function openCreate() {
  draft.value = { name: '', description: '', content: '' }
  dialogVisible.value = true
}

async function confirmSave() {
  const name = draft.value.name.trim()
  const description = draft.value.description.trim()
  if (!name || !description) {
    toast(t('omp.skillRequired'), { type: 'warning' })
    return
  }
  saving.value = true
  try {
    await saveSkill(name, description, draft.value.content)
    dialogVisible.value = false
    toast(t('omp.skillSaved'), { type: 'success' })
    await refresh()
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.capLoadFailed'), { type: 'error' })
  } finally {
    saving.value = false
  }
}

async function toggle(entry: SkillEntry, enabled: boolean) {
  if (saving.value) return
  saving.value = true
  try {
    await setSkillEnabled(entry.name, enabled)
    // 重新按名字查当前列表再回写：await 期间 refresh() 可能已经换掉了整份数组，
    // 打在 await 之前捕获的旧对象上等于写进了一个已经不在界面上的对象
    const target = entries.value.find((item) => item.name === entry.name)
    if (target) target.disabled = !enabled
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.capLoadFailed'), { type: 'error' })
  } finally {
    saving.value = false
  }
}

async function remove(entry: SkillEntry) {
  const confirmed = await confirmDialog({
    title: t('omp.skillRemoveTitle'),
    message: isBuiltin(entry)
      ? `${t('omp.skillRemoveConfirm', { name: entry.name })}\n\n${t('omp.skillBuiltinRemoveHint')}`
      : t('omp.skillRemoveConfirm', { name: entry.name }),
    type: 'warning',
  })
  if (!confirmed) return
  saving.value = true
  try {
    // cwd 必须传：后端靠它把项目级技能目录纳入可删除范围，
    // 否则 source==='project' 的条目永远返回「仅支持删除一级扫描目录下的技能」
    await deleteSkill(entry.dir, settings.activeWorkspace || undefined)
    toast(t('omp.skillRemoved'), { type: 'info' })
    await refresh()
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.capLoadFailed'), { type: 'error' })
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="cap-panel" :aria-busy="loading || saving">
    <div class="cap-head">
      <div class="cap-head-main">
        <h3 class="cap-title">{{ t('omp.settingsSkills') }}</h3>
        <MySegmented v-model="view" :options="viewOptions" size="small" />
        <span class="cap-count">{{ t('omp.skillInstalled', { n: entries.length }) }}</span>
        <MyTag v-if="securityRecordCount" size="small" type="warning">{{ t('omp.skillSecurityBadge', { n: securityRecordCount }) }}</MyTag>
      </div>
      <div v-if="view === 'installed'" class="cap-head-tools">
        <el-input
          v-model="keyword"
          :placeholder="t('omp.capSearchPlaceholder')"
          :aria-label="t('omp.capSearchPlaceholder')"
          clearable
          size="small"
          class="cap-search"
        />
        <MyButton variant="secondary" size="small" :loading="loading" @click="refresh">{{ t('omp.capRefresh') }}</MyButton>
        <MyButton size="small" @click="openCreate">{{ t('omp.skillNew') }}</MyButton>
      </div>
    </div>

    <SkillMarketPanel
      v-if="view === 'market'"
      :cwd="settings.activeWorkspace || undefined"
      @installed="refresh"
    />
    <template v-else>
    <p v-if="loadError" class="cap-error" role="alert">{{ loadError }}</p>

    <p v-else class="cap-hint">{{ t('omp.skillBuiltinHint') }}</p>

    <div v-if="!loadError && filtered.length === 0 && !loading" class="cap-empty">
      <p class="cap-empty-text">{{ t('omp.skillEmpty') }}</p>
      <MyButton size="small" @click="openCreate">{{ t('omp.skillNew') }}</MyButton>
    </div>

    <div
      v-if="!loadError && (loading || filtered.length > 0)"
      class="cap-list"
      :aria-busy="loading || saving"
      v-loading="loading"
    >
      <div v-for="entry in filtered" :key="entry.dir" class="cap-row" :class="{ disabled: entry.disabled }">
        <div class="cap-row-main">
          <div class="cap-row-title">
            <span class="cap-name">{{ entry.name }}</span>
            <!-- 桌面端内置技能（omp_dt_ 前缀）：与插件/个人技能一眼区分 -->
            <el-tag v-if="isBuiltin(entry)" size="small" effect="plain" type="info">{{ t('omp.skillBuiltinTag') }}</el-tag>
            <el-tag size="small" effect="plain" :type="entry.source === 'project' ? 'warning' : entry.source === 'managed' ? 'info' : 'success'">
              {{ entry.source === 'plugin' ? pluginLabel(entry) : sourceLabel(entry.source) }}
            </el-tag>
            <!-- hide / disable-model-invocation：不进自动匹配但可显式调用 -->
            <MyTooltip v-if="entry.hidden" :content="t('omp.skillHiddenTip')" placement="top">
              <el-tag size="small" effect="plain" type="info">{{ t('omp.skillHiddenTag') }}</el-tag>
            </MyTooltip>
            <!-- 更低优先级目录存在同名副本：副本被 omp 静默遮蔽 -->
            <MyTooltip
              v-if="entry.shadowedBy"
              :content="t('omp.skillShadowedTip', { sources: shadowSourcesText(entry.shadowedBy) })"
              placement="top"
            >
              <el-tag size="small" effect="plain" type="warning">{{ t('omp.skillShadowedTag') }}</el-tag>
            </MyTooltip>
          </div>
          <p class="cap-desc" :title="descMap[entry.name]?.tip || undefined">{{ descMap[entry.name]?.text }}</p>
        </div>
        <div class="cap-row-actions">
          <el-switch
            :model-value="!entry.disabled"
            :disabled="saving"
            :aria-label="entry.name"
            size="small"
            @change="(value: string | number | boolean) => toggle(entry, Boolean(value))"
          />
          <span class="cap-action-buttons">
            <el-button
              v-if="removable(entry)"
              size="small"
              text
              type="danger"
              :aria-label="`${t('omp.remove')}: ${entry.name}`"
              @click="remove(entry)"
            >{{ t('omp.remove') }}</el-button>
          </span>
        </div>
      </div>
    </div>
    </template>

    <MyDialog v-model="dialogVisible" :title="t('omp.skillNew')" width="560px" appendToBody dismissable>
      <el-form label-width="92px">
        <el-form-item :label="t('omp.skillName')" required>
          <el-input
            v-model="draft.name"
            :aria-label="t('omp.skillName')"
            :placeholder="t('omp.skillNamePlaceholder')"
          />
        </el-form-item>
        <el-form-item :label="t('omp.skillDesc')" required>
          <el-input
            v-model="draft.description"
            :aria-label="t('omp.skillDesc')"
            :placeholder="t('omp.skillDescPlaceholder')"
          />
        </el-form-item>
        <el-form-item :label="t('omp.skillContent')">
          <el-input
            v-model="draft.content"
            type="textarea"
            :rows="8"
            :aria-label="t('omp.skillContent')"
            :placeholder="t('omp.skillContentPlaceholder')"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <MyButton @click="dialogVisible = false">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" @click="confirmSave">{{ t('common.confirm') }}</MyButton>
      </template>
    </MyDialog>
  </div>
</template>

<style scoped lang="scss">
.cap-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.cap-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-3;
  flex-wrap: wrap;
}

.cap-head-main {
  display: flex;
  align-items: baseline;
  gap: $space-2;
}

.cap-title {
  margin: 0;
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
}

.cap-count {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.cap-head-tools {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.cap-search {
  width: 220px;
}

.cap-error {
  margin: 0;
  font-size: $fs-xs;
  color: var(--danger, #f56c6c);
}

/* 内置技能说明：常驻在标题与列表之间，删除/覆盖规则必须写在用户能看到的地方 */
.cap-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.cap-empty {
  padding: $space-8 $space-4;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: $space-3;
  border: 1px dashed var(--border-subtle);
  border-radius: $radius-md;
}

.cap-empty-text {
  margin: 0;
  font-size: $fs-sm;
  color: var(--text-tertiary);
}

.cap-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: $space-2;
  min-height: 60px;
  align-items: stretch;
}

.cap-row {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
  min-width: 0;

  &.disabled {
    opacity: 0.6;
  }
}

.cap-row-main {
  flex: 1;
  min-width: 0;
}

.cap-row-title {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.cap-name {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.cap-desc {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.cap-row-actions {
  display: flex;
  align-items: center;
  gap: $space-1;
  margin-top: auto;
}

.cap-action-buttons {
  display: flex;
  align-items: center;
  gap: $space-1;
  margin-left: auto;
}
</style>
