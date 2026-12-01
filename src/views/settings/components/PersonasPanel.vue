<script setup lang="ts">
/**
 * 人格库：可复用的角色定义清单，选中后注入新会话的系统提示词。
 *
 * 与提示词管理（同分区的 PromptsPanel）刻意分开两条列表：那条是「快捷指令」
 * （点击回填输入框、每次产生一条用户消息），这条是「角色覆盖」（整个会话生效）。
 * 混在一张表里，用户分不清点一下会发生什么。
 *
 * 列表形态：**卡片网格**。人格正文是给模型看的注入文本（市场专家正文 5-7KB，
 * 开头是英文身份指令与 Markdown 标题），把它塞进行内预览读不出「这个角色能做什么」。
 * 卡片固定展示名称、职称、一句话简介、来源徽标与正文规模，正文全文留在编辑弹窗。
 * 简介的三级回填与职称兜底在 `services/omp/persona-display.ts`（纯函数，可单测）。
 *
 * 市场导入：WorkBuddy 专家市场是公开只读接口（429 位专家 / 15 分类），
 * 运行时按需拉取，原文不进安装包。失败只影响导入，手写链路照常。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import {
  MyButton,
  MyDialog,
  MyDropdown,
  MyIcon,
  MyInput,
  MySelect,
  MyTextArea,
  MyToggle,
  MyTooltip,
  confirmDialog,
  toast,
} from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import {
  activePersona,
  createPersona,
  listPersonas,
  removePersona,
  selectPersona,
  setPersonaEnabled,
  updatePersona,
  type Persona,
} from '@/stores/modules/omp-personas'
import {
  fetchPersonaMarket,
  importPersonaFromMarket,
  importTeamFromMarket,
  isExpertImported,
  listPersonaChannels,
  readMarketCache,
  type MarketExpert,
} from '@/services/omp/persona-market'
import {
  formatPersonaSize,
  personaAvatarLabel,
  personaAvatarTone,
  personaProfessionOf,
  personaSummaryOf,
} from '@/services/omp/persona-display'
import { LARGE_TEAM_HINT_THRESHOLD } from '@/services/omp/expert-team'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { formatDateTime } from '@/utils/format'

defineOptions({ name: 'PersonasPanel' })

const { t, locale } = useLocale()
const settings = useOmpSettingsStore()

/** 列表直接读模块级响应式数组（就地启停 / 删除即持久化，与提示词面板同一套路） */
const personas = computed(() => listPersonas())
const active = computed(() => activePersona())

/**
 * 市场清单里的本地化简介，按 `<渠道>:<专家 id>` 建索引。
 *
 * 存量导入条目没有 summary 字段（字段是后加的），这里用市场缓存回填，**不写回存储**：
 * 用户没编辑过的人格不该被界面悄悄改写。每个渠道只解析一次缓存（缓存是整块 JSON，
 * 逐条解析会把面板渲染拖成秒级）。
 */
const marketSummaries = computed(() => {
  const index = new Map<string, string>()
  const keys = personas.value.map((item) => item.origin?.expertId).filter((key): key is string => !!key)
  if (!keys.length) return index
  const channels = new Map<string, Map<string, string>>()
  for (const key of keys) {
    const split = key.indexOf(':')
    if (split <= 0) continue
    const channelId = key.slice(0, split)
    let lookup = channels.get(channelId)
    if (!lookup) {
      lookup = new Map(
        (readMarketCache(channelId)?.market.experts ?? []).map((expert) => [expert.id, expert.description]),
      )
      channels.set(channelId, lookup)
    }
    const description = lookup.get(key.slice(split + 1))?.trim()
    if (description) index.set(key, description)
  }
  return index
})

/* ---------- 列表搜索 ---------- */

const keyword = ref('')

/** 人格库本地搜索：名称、正文、简介（含市场回填的简介）都参与匹配。
 *  与技能 / MCP 面板同一模式：小输入框 + clearable，无结果时给一句区分「没有条目」与「没有匹配」。 */
const filteredPersonas = computed(() => {
  const query = keyword.value.trim().toLowerCase()
  if (!query) return personas.value
  return personas.value.filter((item) => {
    const market = item.origin?.expertId ? marketSummaries.value.get(item.origin.expertId) ?? '' : ''
    const haystack = `${item.name}\n${item.body}\n${item.summary ?? ''}\n${market}`.toLowerCase()
    return haystack.includes(query)
  })
})

/* ---------- 卡片展示派生 ---------- */

function summaryOf(item: Persona): string {
  return personaSummaryOf(item, { market: marketSummaries.value })
}

/** 职称行：专家职称（与名称相同就不重复）→ 团队型 / 手写 / 专家兜底。文案走 i18n。 */
function roleOf(item: Persona): string {
  const profession = personaProfessionOf(item)
  if (profession) return profession
  if (item.origin?.team?.length) return t('omp.personaRoleTeam')
  return item.source === 'manual' ? t('omp.personaRoleManual') : t('omp.personaRoleExpert')
}

function avatarOf(item: Persona): string {
  return personaAvatarLabel(item.name)
}

/** 头像色取自侧栏标注调色板：`--tone` 由卡片内联样式给，CSS 只负责混合与着色 */
function cardStyle(item: Persona): Record<string, string> {
  return { '--tone': `var(--label-${personaAvatarTone(item.id)})` }
}

function sizeOf(item: Persona): string {
  return t('omp.personaSize', { n: formatPersonaSize(item.body.length) })
}

/** 卡片名称/职称/简介都会省略：完整文本同时给鼠标提示与辅助技术。 */
function cardDescriptionOf(item: Persona): string {
  return [item.name, roleOf(item), summaryOf(item)].filter(Boolean).join('\n')
}

/* ---------- 卡片菜单 ---------- */

/** 菜单项：默认态在「设为默认 / 取消默认」之间切换；停用条目不能设为默认（store 也会拒绝） */
function menuItemsOf(item: Persona): MyDropdownItem[] {
  const isDefault = item.id === active.value?.id
  return [
    {
      command: isDefault ? 'unset' : 'default',
      label: isDefault ? t('omp.personaUnselect') : t('omp.personaSelect'),
      selected: isDefault,
      disabled: !isDefault && !item.enabled,
    },
    { command: 'edit', label: t('omp.personaEdit'), name: 'Edit' },
    { command: 'delete', label: t('omp.personaDelete'), name: 'Delete', danger: true, divided: true },
  ]
}

function onCardCommand(item: Persona, command: MyDropdownItem): void {
  switch (String(command.command ?? '')) {
    case 'default':
      selectPersona(item.id)
      break
    case 'unset':
      selectPersona('')
      break
    case 'edit':
      openEdit(item)
      break
    case 'delete':
      void remove(item)
      break
  }
}

/* ---------- 手写条目 ---------- */

const addOpen = ref(false)
const addDraft = ref({ name: '', summary: '', body: '' })
const editingId = ref('')
const editOpen = ref(false)
const editDraft = ref({ name: '', summary: '', body: '' })

function openAdd(): void {
  addDraft.value = { name: '', summary: '', body: '' }
  addOpen.value = true
}

function confirmAdd(): void {
  const name = addDraft.value.name.trim()
  const body = addDraft.value.body.trim()
  if (!name || !body) {
    toast(t('omp.personaAddRequired'), { type: 'warning' })
    return
  }
  createPersona(name, body, undefined, addDraft.value.summary)
  addOpen.value = false
  toast(t('omp.personaAddSaved'), { type: 'success' })
}

/** 编辑弹窗只回填**已存储**的简介：市场回填值不写进草稿，避免用户只改名就把它固化下来 */
function openEdit(item: Persona): void {
  editingId.value = item.id
  editDraft.value = { name: item.name, summary: item.summary ?? '', body: item.body }
  editOpen.value = true
}

function confirmEdit(): void {
  if (!updatePersona(editingId.value, editDraft.value)) {
    toast(t('omp.personaAddRequired'), { type: 'warning' })
    return
  }
  editOpen.value = false
  editingId.value = ''
  toast(t('omp.personaEditSaved'), { type: 'success' })
}

async function remove(item: Persona): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.personaDelete'),
    message: t('omp.personaDeleteConfirm', { name: item.name }),
    type: 'warning',
  })
  if (!confirmed) return
  removePersona(item.id)
  toast(t('omp.personaDeleted'), { type: 'info' })
}

/* ---------- 市场导入（多渠道 + 本地缓存） ---------- */

const marketOpen = ref(false)
const marketLoading = ref(false)
const marketError = ref('')
const marketExperts = ref<MarketExpert[]>([])
const marketCategories = ref<Array<{ id: string; name: string }>>([])
const marketKeyword = ref('')
const marketCategory = ref('')
const marketChannel = ref('')
/** 当前清单的缓存时间戳（0 = 本次会话刚拉的，没走缓存）；用于「缓存于 …」提示 */
const marketFetchedAt = ref(0)
const importingId = ref('')

const channels = computed(() => listPersonaChannels(locale.value))

const filteredExperts = computed(() => {
  const query = marketKeyword.value.trim().toLowerCase()
  return marketExperts.value.filter((item) => {
    if (marketCategory.value && item.categoryId !== marketCategory.value) return false
    if (!query) return true
    return (
      item.name.toLowerCase().includes(query) ||
      item.profession.toLowerCase().includes(query) ||
      item.description.toLowerCase().includes(query)
    )
  })
})

/** 缓存时间的人类可读形态：今天只给时刻，更早的给日期 + 时刻 */
const marketCacheLabel = computed(() => {
  if (!marketFetchedAt.value) return ''
  const date = new Date(marketFetchedAt.value)
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  const sameDay = date.toDateString() === new Date().toDateString()
  return sameDay ? time : formatDateTime(marketFetchedAt.value)
})

/** 打开弹窗：先用缓存把列表填上（秒开），再后台刷新；无缓存时才转圈等 */
async function openMarket(): Promise<void> {
  marketOpen.value = true
  marketKeyword.value = ''
  marketCategory.value = ''
  marketError.value = ''
  if (!marketChannel.value) marketChannel.value = channels.value[0]?.id ?? ''
  const cached = readMarketCache(marketChannel.value)
  if (cached) {
    marketExperts.value = cached.market.experts
    marketCategories.value = cached.market.categories
    marketFetchedAt.value = cached.fetchedAt
  }
  await loadMarket(marketChannel.value, true)
}

/** 切渠道：同样先缓存后刷新 */
async function switchChannel(channelId: string): Promise<void> {
  marketChannel.value = channelId
  marketKeyword.value = ''
  marketCategory.value = ''
  const cached = readMarketCache(channelId)
  if (cached) {
    marketExperts.value = cached.market.experts
    marketCategories.value = cached.market.categories
    marketFetchedAt.value = cached.fetchedAt
  } else {
    marketExperts.value = []
    marketCategories.value = []
    marketFetchedAt.value = 0
  }
  await loadMarket(channelId, true)
}

/** 拉清单：成功才换数据与缓存时间，失败保留当前列表并说明原因。
 *  `silent` = 打开弹窗时的自动拉取（失败不弹 toast，弹窗内的提示行已说明）；
 *  非 silent = 用户点了「刷新」，成功给一句回执。 */
async function loadMarket(channelId: string, silent = false): Promise<void> {
  marketLoading.value = true
  marketError.value = ''
  try {
    const market = await fetchPersonaMarket(channelId, locale.value)
    marketExperts.value = market.experts
    marketCategories.value = market.categories
    marketFetchedAt.value = Date.now()
    if (!market.experts.length) marketError.value = t('omp.personaMarketEmpty')
    else if (!silent) toast(t('omp.personaMarketRefreshed', { n: market.experts.length }), { type: 'success' })
  } catch (error) {
    // 有缓存时不清空列表：用户仍能浏览与导入旧数据，只是看不到最新
    marketError.value = marketExperts.value.length
      ? t('omp.personaMarketStale')
      : error instanceof Error
        ? error.message
        : String(error)
  } finally {
    marketLoading.value = false
  }
}

/** 立即刷新（面板按钮）：绕过日期戳强制拉一次，用于「我就要最新的」 */
async function refreshMarket(): Promise<void> {
  if (!marketChannel.value || marketLoading.value) return
  await loadMarket(marketChannel.value)
}

/**
 * 导入入口：团队走团队导入（人格 + 主理人/成员子智能体 + 专家团工作流），单人走原路径。
 *
 * 导入**不自动选中**：选中即生效到全局默认（下一个新会话、定时任务、工作流），
 * 而用户此刻只是在「往人格库里加一条」。自动选中会让刚导入的人格立刻出现在
 * 所有界面——正是「明明我没选却到处显示」的来源。要用在哪就在哪选。
 */
async function importExpert(expert: MarketExpert): Promise<void> {
  importingId.value = expert.id
  try {
    if (expert.expertType === 'team') {
      const result = await importTeamFromMarket(marketChannel.value, expert, {
        cwd: settings.activeWorkspace || undefined,
      })
      const failed = result.failedMembers.length
      toast(
        failed
          ? t('omp.personaTeamImportPartial', { name: expert.name, ok: result.installedMembers.length, failed })
          : t('omp.personaTeamImported', { name: expert.name, members: result.installedMembers.length }),
        { type: failed ? 'warning' : 'success' },
      )
      if (result.workflowId) {
        toast(t('omp.personaTeamWorkflowReady', { name: expert.name }), { type: 'success' })
      } else if (result.workflowSkipReason) {
        const key = {
          'no-members': 'personaTeamWorkflowSkipNoMembers',
          'lead-missing': 'personaTeamWorkflowSkipLead',
          'no-workspace': 'personaTeamWorkflowSkipNoWorkspace',
        }[result.workflowSkipReason]
        toast(t(`omp.${key}`), { type: 'info' })
      } else if (result.workflowError) {
        toast(t('omp.personaTeamWorkflowSkipped', { reason: result.workflowError }), { type: 'info' })
      }
      if (expert.members.length > LARGE_TEAM_HINT_THRESHOLD) {
        toast(t('omp.personaTeamLargeHint', { n: expert.members.length }), { type: 'info' })
      }
      return
    }
    await importPersonaFromMarket(marketChannel.value, expert)
    toast(t('omp.personaImported', { name: expert.name }), { type: 'success' })
  } catch (error) {
    toast(t('common.actionFailed', { reason: error instanceof Error ? error.message : String(error) }), { type: 'error' })
  } finally {
    importingId.value = ''
  }
}
</script>

<template>
  <div class="personas-panel">
    <div class="panel-head">
      <!-- 标题由设置页页头给（独立分区）；这里只留统计与操作，长说明收进 ⓘ -->
      <p class="panel-hint">
        <span>{{ t('omp.personaCount', { n: personas.length }) }}</span>
        <template v-if="active">
          <span class="hint-sep" aria-hidden="true">·</span>
          <span>{{ t('omp.personaDefaultOf', { name: active.name }) }}</span>
        </template>
        <MyTooltip :content="t('omp.personaPanelHint')" placement="top-start">
          <button type="button" class="hint-tip" :aria-label="t('omp.personaPanelHint')">
            <MyIcon name="InfoFilled" :size="13" />
          </button>
        </MyTooltip>
      </p>
      <div class="panel-head-tools">
        <MyInput
          v-model="keyword"
          size="small"
          clearable
          class="persona-search"
          :placeholder="t('omp.personaSearchList')"
          :aria-label="t('omp.personaSearchList')"
        />
        <MyButton variant="secondary" size="small" @click="openMarket">
          <template #prefix><MyIcon name="Download" /></template>
          {{ t('omp.personaMarketOpen') }}
        </MyButton>
        <MyButton variant="primary" size="small" @click="openAdd">
          <template #prefix><MyIcon name="Plus" /></template>
          {{ t('omp.personaAdd') }}
        </MyButton>
      </div>
    </div>

    <div v-if="personas.length > 0" class="persona-grid">
      <article
        v-for="item in filteredPersonas"
        :key="item.id"
        class="persona-card"
        :class="{ 'is-default': item.id === active?.id, 'is-off': !item.enabled }"
        :style="cardStyle(item)"
      >
        <button
          type="button"
          class="card-open"
          :aria-label="`${t('omp.personaEdit')}：${item.name}`"
          :aria-description="cardDescriptionOf(item)"
          :title="cardDescriptionOf(item)"
          @click="openEdit(item)"
        >
          <span class="card-head">
            <span class="card-avatar" aria-hidden="true">{{ avatarOf(item) }}</span>
            <span class="card-ident">
              <span class="card-name">{{ item.name }}</span>
              <span class="card-role">{{ roleOf(item) }}</span>
            </span>
          </span>
          <span class="card-desc" :class="{ 'is-empty': !summaryOf(item) }">{{ summaryOf(item) || t('omp.personaNoSummary') }}</span>
        </button>
        <MyDropdown
          :items="menuItemsOf(item)"
          trigger="click"
          placement="bottom-end"
          class="card-menu"
          @command="(command: MyDropdownItem) => onCardCommand(item, command)"
        >
          <button type="button" class="card-more" :aria-label="t('omp.personaMore')">
            <MyIcon name="More" :size="14" />
          </button>
        </MyDropdown>
        <div class="card-foot">
          <span v-if="item.id === active?.id" class="card-badge card-badge--default">{{ t('omp.personaActiveBadge') }}</span>
          <span
            v-if="item.origin?.team?.length"
            class="card-badge card-badge--team"
            :title="t('omp.personaTeamMembers', { names: item.origin.team.join('、') })"
          >
            {{ t('omp.personaTeamBadgeShort', { n: item.origin.team.length }) }}
          </span>
          <span v-if="item.source === 'market'" class="card-badge">{{ t('omp.personaSourceMarket') }}</span>
          <span v-if="!item.enabled" class="card-badge card-badge--off">{{ t('omp.personaDisabledBadge') }}</span>
          <span class="card-size">{{ sizeOf(item) }}</span>
          <MyToggle
            class="card-switch"
            :model-value="item.enabled"
            size="small"
            :aria-label="t('omp.personaEnabled')"
            @update:model-value="(value: boolean | string | number) => setPersonaEnabled(item.id, Boolean(value))"
          />
        </div>
      </article>
    </div>

    <div v-else class="persona-empty">
      <span class="empty-icon"><MyIcon name="Robot" :size="22" /></span>
      <p class="empty-text">{{ t('omp.personaEmptyHint') }}</p>
      <div class="empty-actions">
        <MyButton variant="primary" size="small" @click="openAdd">
          <template #prefix><MyIcon name="Plus" /></template>
          {{ t('omp.personaAdd') }}
        </MyButton>
        <MyButton variant="secondary" size="small" @click="openMarket">
          <template #prefix><MyIcon name="Download" /></template>
          {{ t('omp.personaMarketOpen') }}
        </MyButton>
      </div>
    </div>
    <p v-if="personas.length > 0 && filteredPersonas.length === 0" class="section-hint">{{ t('omp.personaNoMatch') }}</p>

    <!-- 新增人格 -->
    <MyDialog v-model="addOpen" :title="t('omp.personaAddTitle')" size="sm" dismissable>
      <div class="add-field">
        <span class="add-label">{{ t('omp.personaName') }}</span>
        <MyInput v-model="addDraft.name" size="small" :placeholder="t('omp.personaNamePlaceholder')" maxlength="40" />
      </div>
      <div class="add-field">
        <span class="add-label">{{ t('omp.personaSummary') }}</span>
        <MyInput v-model="addDraft.summary" size="small" :placeholder="t('omp.personaSummaryPlaceholder')" maxlength="60" />
      </div>
      <div class="add-field">
        <span class="add-label">{{ t('omp.personaBody') }}</span>
        <MyTextArea v-model="addDraft.body" :autosize="{ minRows: 4, maxRows: 14 }" :placeholder="t('omp.personaBodyPlaceholder')" />
      </div>
      <p class="add-hint">{{ t('omp.personaSummaryHint') }}</p>
      <p class="add-hint">{{ t('omp.personaBodyHint') }}</p>
      <template #footer>
        <MyButton variant="secondary" @click="addOpen = false">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" @click="confirmAdd">{{ t('common.save') }}</MyButton>
      </template>
    </MyDialog>

    <!-- 编辑人格 -->
    <MyDialog v-model="editOpen" :title="t('omp.personaEditTitle')" size="sm" dismissable>
      <div class="add-field">
        <span class="add-label">{{ t('omp.personaName') }}</span>
        <MyInput v-model="editDraft.name" size="small" :placeholder="t('omp.personaNamePlaceholder')" maxlength="40" />
      </div>
      <div class="add-field">
        <span class="add-label">{{ t('omp.personaSummary') }}</span>
        <MyInput v-model="editDraft.summary" size="small" :placeholder="t('omp.personaSummaryPlaceholder')" maxlength="60" />
      </div>
      <div class="add-field">
        <span class="add-label">{{ t('omp.personaBody') }}</span>
        <MyTextArea v-model="editDraft.body" :autosize="{ minRows: 4, maxRows: 14 }" :placeholder="t('omp.personaBodyPlaceholder')" />
      </div>
      <template #footer>
        <MyButton variant="secondary" @click="editOpen = false">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" @click="confirmEdit">{{ t('common.save') }}</MyButton>
      </template>
    </MyDialog>

    <!-- 市场导入 -->
    <MyDialog v-model="marketOpen" :title="t('omp.personaMarketTitle')" size="lg" dismissable>
      <div class="market-tools">
        <MyInput
          v-model="marketKeyword"
          size="small"
          clearable
          class="market-search"
          :placeholder="t('omp.personaMarketSearch')"
          :aria-label="t('omp.personaMarketSearch')"
        />
        <MySelect
          :model-value="marketChannel"
          :options="channels.map((channel) => ({ label: channel.name, value: channel.id }))"
          size="small"
          class="market-channel"
          :aria-label="t('omp.personaMarketChannel')"
          @update:model-value="(value: unknown) => switchChannel(String(value))"
        />
        <MySelect v-model="marketCategory" :options="[{ label: t('omp.personaMarketAllCats'), value: '' }, ...marketCategories.map((cat) => ({ label: cat.name, value: cat.id }))]" size="small" class="market-cat" />
      </div>
      <div class="market-status">
        <span v-if="marketCacheLabel" class="market-cache">{{ t('omp.personaMarketCachedAt', { time: marketCacheLabel }) }}</span>
        <span v-else class="market-cache">{{ t('omp.personaMarketNoCache') }}</span>
        <MyButton variant="secondary" size="small" :loading="marketLoading" class="market-refresh" @click="refreshMarket">
          {{ t('omp.personaMarketRefresh') }}
        </MyButton>
      </div>
      <div class="market-list" :aria-busy="marketLoading">
        <div v-for="expert in filteredExperts" :key="expert.id" class="market-item">
          <div class="market-item-main">
            <div class="market-item-title">
              <span class="market-item-name">{{ expert.name }}</span>
              <span v-if="expert.profession" class="market-item-profession">{{ expert.profession }}</span>
              <!-- 团队徽标 + 成员数：让用户在点导入前就知道这会装下几个人 -->
              <span v-if="expert.expertType === 'team'" class="market-item-team">
                {{ t('omp.personaTeamBadge', { n: expert.members.filter((m) => m.role !== 'lead').length }) }}
              </span>
            </div>
            <p class="market-item-desc">{{ expert.description }}</p>
          </div>
          <MyButton
            v-if="isExpertImported(marketChannel, expert.id)"
            variant="secondary"
            size="small"
            disabled
          >
            {{ t('omp.personaMarketImported') }}
          </MyButton>
          <MyButton
            v-else
            variant="primary"
            size="small"
            :loading="importingId === expert.id"
            @click="importExpert(expert)"
          >
            {{ expert.expertType === 'team' ? t('omp.personaMarketImportTeam') : t('omp.personaMarketImport') }}
          </MyButton>
        </div>
        <p v-if="marketLoading" class="market-hint">{{ t('omp.personaMarketLoading') }}</p>
        <p v-else-if="marketError" class="market-hint market-hint--error">{{ t('omp.personaMarketFailed', { reason: marketError }) }}</p>
        <p v-else-if="filteredExperts.length === 0" class="market-hint">{{ t('omp.personaMarketEmpty') }}</p>
      </div>
      <template #footer>
        <MyButton variant="secondary" @click="marketOpen = false">{{ t('common.close') }}</MyButton>
      </template>
    </MyDialog>
  </div>
</template>

<style scoped lang="scss">
.personas-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-3;
}

/* 一行统计（标题在设置页页头）：长说明收进 ⓘ，窄屏时让位给工具行 */
.panel-hint {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: $space-1;
  min-width: 0;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  line-height: 1.5;
  /* 统计项自身不逐字断行：父级被压窄时中文会一个字一行 */
  white-space: nowrap;
}

.hint-sep {
  color: var(--border-strong);
}

.hint-tip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: $radius-full;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-secondary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.panel-head-tools {
  display: flex;
  flex-shrink: 0;
  gap: $space-2;
}

/* 窄屏（远程端手机）：统计独占一行、工具行换行铺满，搜索框吃掉剩余宽度。
   不这么做时 flex 会把统计文字压成竖排、搜索框压到不可用。 */
@media (max-width: 720px) {
  .panel-head {
    flex-wrap: wrap;
  }

  .panel-hint {
    width: 100%;
  }

  .panel-head-tools {
    width: 100%;
  }

  .panel-head-tools .persona-search {
    flex: 1 1 auto;
    width: auto;
    min-width: 0;
  }
}

/* 列表搜索：与技能 / MCP 面板同宽同档（220px） */
.persona-search {
  width: 220px;
}

/* 卡片网格：200px 起排，900px 内容宽下 4 列；窄屏自动降到 2 / 1 列 */
.persona-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: $space-3;
}

.persona-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: $space-2;
  min-height: 168px;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-lg;
  background: var(--bg-surface);
  transition: border-color $duration-fast $ease-out, box-shadow $duration-fast $ease-out;

  &:hover {
    border-color: var(--border-base);
  }

  &.is-default {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 4%, var(--bg-surface));
  }

  /* 停用：只弱化名称/简介/头像，徽标与字数保持可读（整卡 opacity 会让「已停用」看不清） */
  &.is-off {
    background: color-mix(in srgb, var(--bg-surface) 72%, transparent);

    .card-name,
    .card-desc {
      color: var(--text-tertiary);
    }

    .card-avatar {
      opacity: 0.6;
    }
  }
}

/* 卡片主体是按钮（点开编辑），内部只用 span 保证 phrasing content 合法 */
.card-open {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  width: 100%;
  min-width: 0;
  padding: 0;
  border: none;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    border-radius: $radius-md;
  }
}

.card-head {
  display: flex;
  align-items: flex-start;
  gap: $space-2;
  /* 给右上角的「⋯」让位，避免长名称压到菜单按钮下 */
  padding-right: $space-5;
}

.card-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 32px;
  height: 32px;
  margin-top: 1px;
  border-radius: $radius-md;
  background: color-mix(in srgb, var(--tone) 20%, transparent);
  color: var(--tone);
  font-size: $fs-sm;
  font-weight: 600;
  line-height: 1;
}

.card-ident {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.card-name {
  overflow: hidden;
  color: var(--text-primary);
  font-size: $fs-sm;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;

  .is-default & {
    font-weight: 600;
  }
}

.card-role {
  overflow: hidden;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.card-desc {
  display: -webkit-box;
  min-height: 38px;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: $fs-xs;
  line-height: 1.6;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;

  &.is-empty {
    color: var(--text-tertiary);
  }
}

.card-menu {
  position: absolute;
  top: $space-1;
  right: $space-1;
}

.card-more {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.card-foot {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: $space-1;
  margin-top: auto;
}

.card-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 5px;
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  color: var(--text-tertiary);
  font-size: $fs-xs;
  line-height: 16px;
  white-space: nowrap;

  &--default {
    background: var(--accent-subtle);
    /* accent 直接压在 accent-subtle 底上只有 4.3-4.4:1（12px 文字不达标，实测）；
       混入正文色把对比推到 4.5 以上，色相方向仍由 accent 主导 */
    color: color-mix(in srgb, var(--accent) 70%, var(--text-primary));
  }

  /* 团队徽标用信息色而不是强调色：强调色已经给了「默认」。
     文字同样混入正文色：info 直接压 18% info 底只有 3.3-4.2:1（实测） */
  &--team {
    background: color-mix(in srgb, var(--info) 14%, transparent);
    color: color-mix(in srgb, var(--info) 60%, var(--text-primary));
  }

  &--off {
    background: color-mix(in srgb, var(--text-tertiary) 12%, transparent);
    /* tertiary 压 12% tertiary 底在暗色只有 3.8:1；状态徽标需要读得清 */
    color: var(--text-secondary);
  }
}

.card-size {
  color: var(--text-tertiary);
  font-size: $fs-xs;
  white-space: nowrap;
}

.card-switch {
  flex-shrink: 0;
  margin-left: auto;
}

.persona-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: $space-2;
  padding: $space-10 $space-5;
  border: 1px dashed var(--border-base);
  border-radius: $radius-lg;
  background: color-mix(in srgb, var(--bg-surface) 55%, transparent);
  text-align: center;
}

.empty-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border-radius: $radius-lg;
  background: var(--bg-elevated);
  color: var(--text-tertiary);
}

.empty-text {
  margin: 0;
  color: var(--text-secondary);
  font-size: $fs-sm;
}

.empty-actions {
  display: flex;
  gap: $space-2;
  margin-top: $space-1;
}

.section-hint {
  margin: 0;
  padding: $space-3;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  text-align: center;
}

.add-field {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  margin-bottom: $space-2;
}

.add-label {
  color: var(--text-secondary);
  font-size: $fs-xs;
}

.add-hint {
  margin: 0;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  line-height: 1.5;
}

.market-tools {
  display: flex;
  gap: $space-2;
  margin-bottom: $space-2;
}

.market-search {
  flex: 1;
}

.market-channel {
  width: 200px;
}

.market-cat {
  width: 140px;
}

/* 缓存状态行：左一句「清单缓存于 …」、右一个刷新按钮。
   用三级色而不是警告色——看旧数据是正常状态（断网、今天已刷过都这样），
   只有用户点了刷新还失败才值得变色，那由 market-hint--error 承担。 */
.market-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-2;
  margin-bottom: $space-2;
}

.market-cache {
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.market-refresh {
  flex-shrink: 0;
}

.market-list {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  max-height: 420px;
  overflow-y: auto;
}

.market-item {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
}

.market-item-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.market-item-title {
  display: flex;
  align-items: center;
  gap: $space-1;
}

.market-item-name {
  font-size: $fs-sm;
  color: var(--text-primary);
}

.market-item-profession {
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

/* 市场里的团队徽标：与人格卡片的团队徽标同色系，两处一眼能对应上 */
.market-item-team {
  padding: 0 4px;
  border-radius: 2px;
  background: color-mix(in srgb, var(--info) 14%, transparent);
  color: color-mix(in srgb, var(--info) 60%, var(--text-primary));
  font-size: $fs-xs;
}

.market-item-desc {
  margin: 0;
  color: var(--text-secondary);
  font-size: $fs-xs;
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.market-hint {
  margin: 0;
  padding: $space-3;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  text-align: center;

  &--error {
    color: var(--warning);
  }
}
</style>
