<script setup lang="ts">
/**
 * 模型选择器：搜索优先 + 供应商悬停级联展开 + 「管理模型」入口。
 *
 * 为什么不用 MySelect：模型动辄上百条（多供应商 × 多代际），平铺列表只能靠滚动找，
 * 供应商与同名模型混在一起也分不清来源。这里做成：
 * - 顶部搜索框：想不起模型在哪家时直接跨供应商平铺搜；
 * - 不搜索时用 MyCascadeMenu：鼠标滑到供应商，右侧直接展开该家模型，
 *   跟随鼠标即可点选，不必「点进供应商 → 选模型 → 返回」；
 * - 只有**一个模型**的供应商（含唯一供应商场景）：点一级行即直接选中该模型，
 *   不必再点二级——展开一个只有一行的面板没有信息增益，只是多一次点击；
 * - 底部固定「管理模型」入口，直接去设置页增删供应商 / 模型。
 *
 * 宽度按内容收敛（参考智谱的同类弹层）：弹层 300、模型面板 200，供应商与模型名一律
 * 单行省略号——`zhipu-coding-plan` 这类长供应商名不再把整块撑开。
 *
 * 能力标签（视觉 / 视频 / 语音 / 文件）取自 omp 的 `Model.input`，图标用 myui v0.23.0
 * 的内容类型四件套（Text / Picture / VideoCamera / VoiceWave）。**纯文本模型不挂标签**：
 * `text` 是所有模型的公共基线，逐行挂一个「文本」只是噪音。
 *
 * 值一律用 `provider/id` 选择器（与 set_model 的 provider+modelId 同源），
 * 同一模型 id 被多家提供时才能区分。
 */
import { computed, nextTick, ref } from 'vue'
import { MyCascadeMenu, MyEmpty, MyIcon, MyInput, MyPopover } from '@/components/MyUI'
import type { MyCascadeMenuItem, MyCascadeMenuSelectPayload } from '@/components/MyUI'
import type { OmpModelInfo } from '@/api/omp/types'
import { modelCaps, type ModelCap } from '@/services/omp/model-caps'
import { providerDisplayName, selectorDisplayName } from '@/utils/provider-name'
import { providerIdOrder } from '@/views/settings/components/models-order'
import { useLocale } from '@/composables/useLocale'

const props = defineProps<{
  /** 可用模型清单（omp get_available_models 上报） */
  models: OmpModelInfo[]
  /** 当前选择器（`provider/id`，空 = 未定） */
  modelValue: string
  /** 触发按钮上显示的名称（取不到时可传空，回落选择器原文） */
  label?: string
  /** 模型元数据就绪前禁用（避免点开空列表） */
  disabled?: boolean
  /**
   * 清单正在加载（首次拉取尚未返回）。
   * 空列表 + loading 显示「正在加载模型…」而不是「没有匹配的模型」：
   * 冷启动那几秒是正常等待，不是「一个模型都没有」。
   */
  loading?: boolean
  /** 供应商 id → 别名 映射（可选；用于级联一级 / 触发按钮显示别名，没传则用 id） */
  providerAliases?: Record<string, string>
  /**
   * 供应商展示顺序（可选）：模型管理页用户拖拽排好的 provider id 序。
   * 分组按它排，未登记的按字母序追加在已登记之后；不传时整体字母序（旧行为）。
   * 目标：选择器的一级顺序与模型管理页看到的卡片顺序一致。
   */
  providerOrder?: string[]
  /**
   * provider id → 声明模型 id 顺序（可选）：models.yml 里各供应商的模型声明序，
   * 即模型管理页表格的顺序（含拖拽重排）。二级按它排，未登记的按字母序追加；
   * 不传时整体字母序（旧行为）。
   */
  modelOrder?: Record<string, string[]>
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
  /** 点「管理模型」：宿主决定去哪（设置页模型管理） */
  manage: []
}>()

const { t } = useLocale()

const open = ref(false)
const keyword = ref('')
const searchRef = ref<InstanceType<typeof MyInput> | null>(null)

/** 内层 flyout 固定 200（够显示 model id + 能力标签），不再按最长供应商名硬撑 */
const PANEL_WIDTH = 200

/** provider id → 展示名（alias 优先，其次品牌名，最后 id；口径见 utils/provider-name.ts） */
function providerLabelOf(provider: string): string {
  return providerDisplayName(provider, props.providerAliases)
}

/** 选择器 → 模型（models 里 provider 可能缺失，两种写法都认） */
function selectorOf(model: OmpModelInfo): string {
  return model.provider ? `${model.provider}/${model.id}` : model.id
}

/**
 * 触发按钮上的模型显示名：`供应商/模型名`（同名模型跨供应商时能看出是哪家）。
 *
 * 供应商段用展示名（alias 优先），与下拉一级、设置页卡片一致——
 * 之前这里用 provider id，级联一级用 alias，同一家两个名字。
 */
const displayLabel = computed(() => {
  const selector = props.modelValue
  if (!selector) return ''
  // 优先用宿主给的友好名（如欢迎页的目录条目），缺省回落选择器原文
  const friendly = props.label?.trim()
  if (friendly) {
    // 友好名不含供应商前缀时补上（选择器是 `provider/id`）
    const provider = selector.includes('/') ? selector.slice(0, selector.indexOf('/')) : ''
    if (!provider || friendly.includes('/')) return friendly
    const name = providerLabelOf(provider)
    return name ? `${name}/${friendly}` : friendly
  }
  return selectorDisplayName(selector, props.providerAliases)
})

const groups = computed(() => {
  const map = new Map<string, Array<OmpModelInfo & { selector: string }>>()
  for (const model of props.models) {
    const provider = model.provider?.trim() || t('omp.modelProviderUnknown')
    const list = map.get(provider) ?? []
    list.push({ ...model, selector: selectorOf(model) })
    map.set(provider, list)
  }
  const rank = providerIdOrder(props.providerOrder ?? [])
  return [...map.entries()]
    // 二级按 models.yml 声明序（= 模型管理页表格顺序，含拖拽重排），未登记的
    // 目录并入项按字母序追加在已登记之后——与一级 providerOrder 的兜底口径一致。
    // 上游两条通道数组序不同（CLI 字母序、RPC 声明序），不收敛的话握手前后会跳。
    .map(([provider, models]) => {
      const order = props.modelOrder?.[provider]
      const modelRank = new Map<string, number>()
      for (const id of order ?? []) if (!modelRank.has(id)) modelRank.set(id, modelRank.size)
      return {
        provider,
        models: [...models].sort((a, b) => {
          const rankA = modelRank.get(a.id)
          const rankB = modelRank.get(b.id)
          if (rankA !== undefined && rankB !== undefined) return rankA - rankB
          if (rankA !== undefined) return -1
          if (rankB !== undefined) return 1
          return a.id.localeCompare(b.id)
        }),
      }
    })
    .sort((a, b) => {
      const rankA = rank.get(a.provider)
      const rankB = rank.get(b.provider)
      // 已登记的按用户拖拽序；未登记的按字母序追加在已登记之后
      if (rankA !== undefined && rankB !== undefined) return rankA - rankB
      if (rankA !== undefined) return -1
      if (rankB !== undefined) return 1
      return a.provider.localeCompare(b.provider)
    })
})

/**
 * 弹层宽度按内容收敛：
 * - 最长供应商展示名（别名优先）+ 模型数量徽标 + padding
 * - 内层 flyout 用 PANEL_WIDTH，弹层主宽度 = max(供应商名估宽 + 112, 180) 上限 420
 * 少供应商时面板会显著缩窄（之前固定 300，2 个供应商时空 70%+）
 */
const POPOVER_WIDTH = computed(() => {
  const providers = groups.value
  if (providers.length === 0) return 200
  const maxName = Math.max(
    ...providers.map((group) => providerLabelOf(group.provider).length),
  )
  // 经验值：每字 ~8px + 32 padding + 32 徽标位 + 16 安全边
  return Math.max(180, Math.min(420, maxName * 8 + 112))
})

/** 能力名（按 omp 的模态名索引，双语同步） */
const capLabels = computed<Record<string, string>>(() => ({
  image: t('omp.modelCapVision'),
  video: t('omp.modelCapVideo'),
  audio: t('omp.modelCapAudio'),
  file: t('omp.modelCapFile'),
}))

/** 选择器 → 能力标签。级联叶子按 key 回查，避免把可变对象塞进 item.data */
const capsBySelector = computed(() => {
  const map = new Map<string, ModelCap[]>()
  for (const group of groups.value) {
    for (const model of group.models) {
      map.set(model.selector, modelCaps(model, capLabels.value))
    }
  }
  return map
})

/** 搜索命中：跨供应商平铺（命中 id / 名称 / 供应商 id / 供应商展示名） */
const matches = computed(() => {
  const key = keyword.value.trim().toLowerCase()
  if (!key) return []
  const hits: Array<OmpModelInfo & { selector: string }> = []
  for (const group of groups.value) {
    for (const model of group.models) {
      const haystack = `${model.id} ${model.name ?? ''} ${group.provider} ${providerLabelOf(group.provider)}`.toLowerCase()
      if (haystack.includes(key)) hits.push(model)
    }
  }
  return hits
})

const searching = computed(() => keyword.value.trim().length > 0)
/** 空清单时的呈现：加载中（首次拉取未返回）优先于「没有匹配」 */
const loadingEmpty = computed(() => props.models.length === 0 && props.loading === true)
/** 列表里的选择器集合：用于给行打勾（当前模型可能不在清单里，此时无勾） */
const current = computed(() => props.modelValue)

/**
 * 叶子行的展示：name 与 id 二选一展示，避免「重叠两个模型名」。
 * 优先用 displayName（name 兜底 id），仅当两者不同且有 displayName 时
 * 才把 id 折成淡色尾缀（供应商名 + 缩写）拼到 name 后，方便区分同名模型。
 * 没有 displayName 时直接显示 id，不再追加冗余副标题。
 */
function modelNameOf(model: OmpModelInfo & { selector: string }): string {
  return model.name?.trim() || model.id
}

/**
 * 模型副标题：name 与 id 相同时返回空（避免与 label 重复展示）；否则以 id 作辨识副标题。
 * 搜索行仍用 `model.id`，级联行已不再消费它（见 cascadeDescOf）。
 */
function modelDescOf(model: OmpModelInfo & { selector: string }): string | undefined {
  const name = model.name?.trim()
  if (!name) return undefined
  return name !== model.id ? model.id : undefined
}

/** 级联叶子取名：与 modelNameOf 同源，去掉「name==id」分支的退化 */
function cascadeLabelOf(model: OmpModelInfo & { selector: string }): string {
  const name = model.name?.trim()
  return name && name !== model.id ? name : model.id
}

/**
 * 级联叶子描述：用户反馈「二级菜单重叠 2 个模型名称」，
 * name 与 id 形如 `GLM-4.5 / glm-4.5` 时视觉上像是同一条目重复。
 * 级联行一律不再渲染副标题，需要辨识信息时整行单击不会糊在一起。
 */
function cascadeDescOf(_model: OmpModelInfo & { selector: string }): string | undefined {
  return undefined
}

/**
 * 级联菜单数据：一级供应商（带模型数量徽标），二级该家模型。
 *
 * 叶子 key 与 data.selector 都是 `provider/id` 选择器，选中值直接取自载荷。
 * activeKey 命中叶子时库内会打勾，并让所属供应商行显示选中迹象。
 */
const cascadeItems = computed<MyCascadeMenuItem[]>(() =>
  groups.value.map((group) => ({
    key: `provider:${group.provider}`,
    label: providerLabelOf(group.provider),
    badge: group.models.length,
    children: group.models.map((model) => ({
      key: model.selector,
      label: cascadeLabelOf(model),
      description: cascadeDescOf(model),
      data: model.selector,
    })),
  })),
)

/** 级联行 → 能力标签（供应商行查不到，返回空 = 不渲染标签） */
function capsOfItem(item: MyCascadeMenuItem): ModelCap[] {
  return capsBySelector.value.get(item.key) ?? []
}

/** 一级行 key → 该家唯一模型的选择器（仅单模型供应商；多模型的点行仍是展开） */
const singleModelByProvider = computed(() => {
  const map = new Map<string, string>()
  for (const group of groups.value) {
    if (group.models.length === 1) map.set(`provider:${group.provider}`, group.models[0].selector)
  }
  return map
})

/**
 * 单模型供应商的一级行：点一下即选中它唯一的模型。
 *
 * MyCascadeMenu 只对叶子发 select，带 children 的一级行点击只切换展开。这里在**捕获阶段**
 * 把「点的是单模型供应商行」翻译成选中：晚于库里 onClick 就要先炸出一个只有一行的二级面板，
 * 而那一屏没有任何新信息，只是多一次点击。多模型行不拦，照旧展开。
 */
function onCascadeClick(event: MouseEvent): void {
  const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-key]') : null
  const selector = row?.dataset.key ? singleModelByProvider.value.get(row.dataset.key) : undefined
  if (!selector) return
  event.stopPropagation()
  pick(selector)
}

/** 打开：重置搜索，并把焦点交给搜索框（键盘用户可直接输） */
async function onVisibleChange(visible: boolean): Promise<void> {
  open.value = visible
  if (!visible) return
  keyword.value = ''
  await nextTick()
  searchRef.value?.focus()
}

function pick(selector: string): void {
  emit('update:modelValue', selector)
  open.value = false
}

/** 级联叶子激活：选择器挂在 item.data 上（key 同值，作兜底） */
function onCascadeSelect(payload: MyCascadeMenuSelectPayload): void {
  const data = payload.item.data
  const selector = typeof data === 'string' ? data : payload.key
  if (selector) pick(selector)
}

function manage(): void {
  open.value = false
  emit('manage')
}
</script>

<template>
  <MyPopover
    :model-value="open"
    trigger="click"
    placement="top-end"
    :width="POPOVER_WIDTH"
    :disabled="disabled"
    popper-class="model-picker-popper"
    :popper-style="{ padding: '0' }"
    @update:model-value="onVisibleChange"
  >
    <button type="button" class="picker-trigger" :disabled="disabled" :title="displayLabel || modelValue">
      <MyIcon name="Cpu" class="picker-trigger-icon" />
      <span class="picker-trigger-label">{{ displayLabel || t('omp.modelPlaceholder') }}</span>
      <MyIcon name="ArrowDown" class="picker-trigger-arrow" />
    </button>

    <template #content>
      <div class="model-picker">
        <div class="picker-search">
          <MyInput
            ref="searchRef"
            v-model="keyword"
            size="small"
            clearable
            bare
            :placeholder="t('omp.modelSearchPlaceholder')"
          >
            <template #prefix><MyIcon name="Search" /></template>
          </MyInput>
        </div>

        <div class="picker-list">
          <!-- 首次拉取未返回：冷启动那几秒是正常等待，不能报成「没有匹配的模型」 -->
          <template v-if="loadingEmpty">
            <MyEmpty compact :image-size="40" :description="t('omp.modelListLoading')">
              <template #image>
                <MyIcon name="Loading" :size="40" spin decorative />
              </template>
            </MyEmpty>
          </template>

          <!-- 搜索态：跨供应商平铺命中 -->
          <template v-else-if="searching">
            <button
              v-for="model in matches"
              :key="model.selector"
              type="button"
              class="picker-row"
              :class="{ 'is-active': model.selector === current }"
              @click="pick(model.selector)"
            >
              <span class="picker-row-label">
                <!-- 平铺态跨供应商：行首标出是哪一家，否则同名模型分不清 -->
                <span v-if="model.provider" class="picker-row-provider">{{ providerLabelOf(model.provider) }}</span>
                {{ modelNameOf(model) }}
                <span v-if="modelDescOf(model)" class="picker-row-desc">{{ modelDescOf(model) }}</span>
              </span>
              <span v-for="cap in modelCaps(model, capLabels)" :key="cap.modality" class="cap-tag" :title="cap.label">
                <MyIcon :name="cap.icon" :size="10" decorative />
                <span class="cap-tag-text">{{ cap.label }}</span>
              </span>
              <MyIcon v-if="model.selector === current" name="Check" class="picker-row-check" />
            </button>
            <MyEmpty
              v-if="!matches.length"
              compact
              :image-size="40"
              :description="t('omp.modelSearchEmpty')"
            />
          </template>

          <!-- 默认态：供应商悬停展开该家模型（MyCascadeMenu，叶子点击即选）；
               单模型供应商点一级行直接选中（@click.capture 经 attrs 落到根元素） -->
          <MyCascadeMenu
            v-else
            :items="cascadeItems"
            :active-key="current"
            :item-height="34"
            :max-visible="8"
            :panel-width="PANEL_WIDTH"
            :aria-label="t('omp.modelPlaceholder')"
            @click.capture="onCascadeClick"
            @select="onCascadeSelect"
          >
            <!--
              接管行内容：供应商名与模型名一律单行省略号，能力标签跟在名字右侧。
              勾选与展开箭头仍由库在插槽之后渲染，这里不用重复画。
            -->
            <template #item="{ item, level }">
              <span class="mp-body">
                <span class="mp-label">{{ item.label }}</span>
                <span v-if="level > 0 && item.description" class="mp-desc">{{ item.description }}</span>
              </span>
              <span v-if="level > 0" class="mp-caps">
                <span v-for="cap in capsOfItem(item)" :key="cap.modality" class="cap-tag" :title="cap.label">
                  <MyIcon :name="cap.icon" :size="10" decorative />
                  <span class="cap-tag-text">{{ cap.label }}</span>
                </span>
              </span>
              <span v-else-if="item.badge !== undefined" class="mp-badge">{{ item.badge }}</span>
            </template>
            <template #empty>
              <MyEmpty compact :image-size="40" :description="t('omp.modelSearchEmpty')" />
            </template>
          </MyCascadeMenu>
        </div>

        <!-- 管理入口：供应商 / 模型增删改一律去设置页（单一管理界面） -->
        <button type="button" class="picker-manage" @click="manage">
          <MyIcon name="Setting" />
          {{ t('omp.modelManage') }}
        </button>
      </div>
    </template>
  </MyPopover>
</template>

<style scoped lang="scss">
.picker-trigger {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  /* 长选择器（`zhipu-coding-plan/glm-5.2-highspeed[1m]`）到此为止，其余省略 */
  max-width: 200px;
  height: 26px;
  padding: 0 $space-2;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: $fs-sm;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease;

  &:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--accent);
  }

  &:disabled {
    color: var(--text-disabled);
    cursor: not-allowed;
  }
}

.picker-trigger-icon {
  flex-shrink: 0;
  display: inline-flex;
  color: var(--accent);
}

.picker-trigger-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.picker-trigger-arrow {
  flex-shrink: 0;
  font-size: 10px;
  color: var(--text-disabled);
}

.model-picker {
  display: flex;
  flex-direction: column;
  max-height: 380px;
}

.picker-search {
  padding: $space-2;
  border-bottom: 1px solid var(--border-subtle);
}

/* 滚动区独立：搜索框与管理入口固定，只有清单滚动。
   级联菜单的弹出面板渲染进宿主弹层内容体（myui v0.22.2 起自适应，避免点面板条目
   被判成「点击外部」而关掉本弹层），此处滚动由组件内部的 capture 监听重算锚点。 */
.picker-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: $space-1 0;
}

.picker-row {
  display: flex;
  align-items: center;
  gap: $space-1;
  width: 100%;
  padding: $space-1 $space-3;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-sm;
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &.is-active {
    color: var(--accent);
  }
}

.picker-row-label {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: $space-1;
  overflow: hidden;
  white-space: nowrap;
}

.picker-row-desc {
  flex-shrink: 0;
  overflow: hidden;
  color: var(--text-tertiary);
  font-size: 10px;
  text-overflow: ellipsis;
}

/* 平铺搜索态的供应商标记：淡色前缀，与级联一级的供应商名同一口径 */
.picker-row-provider {
  flex-shrink: 0;
  max-width: 45%;
  overflow: hidden;
  color: var(--text-tertiary);
  text-overflow: ellipsis;
}

.picker-row-check {
  flex-shrink: 0;
  display: inline-flex;
  color: var(--accent);
}

/* 级联行：名字区吃掉剩余宽度并省略，标签区不吃宽度（flex-shrink: 0） */
.mp-body {
  display: flex;
  flex: 1;
  min-width: 0;
  align-items: center;
}

.mp-label {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

/* 副标题已不再渲染（name 与 id 同时显示会「重叠」），保留空规则便于以后恢复 */
.mp-desc {
  display: none;
}

.mp-caps {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 2px;
}

.mp-badge {
  flex-shrink: 0;
  margin-left: auto;
  color: var(--text-tertiary);
  font-family: var(--font-mono);
  font-size: $fs-xs;
  font-variant-numeric: tabular-nums;
}

/* 能力标签：图标 + 短名，尺寸压到与副标题同级，避免把行撑高 */
.cap-tag {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  gap: 2px;
  max-width: 62px;
  padding: 0 4px;
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  color: var(--text-tertiary);
  font-size: 10px;
  line-height: 16px;
  white-space: nowrap;
}

.cap-tag-text {
  overflow: hidden;
  text-overflow: ellipsis;
}

.picker-manage {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: $space-1;
  padding: $space-2;
  border: none;
  border-top: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    color: var(--accent);
  }
}
</style>
