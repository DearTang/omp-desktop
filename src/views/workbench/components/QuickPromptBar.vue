/**
 * 对话输入区上方的快捷提示词条：临时提示词 + 全局提示词 + 项目业务类型提示词。
 * - 临时提示词（仅会话态，sessionKey 传入当前 tabId）：琥珀 chip 排在最前，
 *   名称旁 x 一键删除（带撤销 toast），`+` 号弹窗新增；只在本会话有效，
 *   存 sessionStorage、关会话即清，维护入口不在设置页（见 temp-prompts.ts）；
 * - 项目提示词（内置 + 自定义，支持启停与排序）：管理入口 = 行首设置按钮，
 *   跳 设置 → 提示词管理；点击回填输入框（不直接发送）；
 * - 会话态（session）：全局 + 当前业务类型 + 项目级，按「修改排序」维护的顺序展示；
 * - 新建任务态（welcome）：与会话态同一套解析（项目级 + 全局 + 当前业务类型）——
 *   欢迎页属于某个项目，那个项目的业务类型提示词与全局词条一样该能直接点到；
 *   临时提示词不出现（没有会话可归属）；
 * - **溢出折叠**：提示词超过窗口宽度时，放不下的收进行尾「更多」弹层
 *   （测量行渲染全部 chip 实测宽度，ResizeObserver 跟随窗口变化重算）；
 *   行首固定组的宽度同样从测量行实测扣除，临时词再多也不会裁掉项目 chip。
 */
<script setup lang="ts">
import { computed, nextTick, onActivated, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { MyDialog, MyIcon, MyInput, MyPopover, MyTextArea, toast } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpPromptsStore, resolvedPrompts } from '@/stores/modules/omp-prompts'
import { MANUAL_QA_QUICK_PROMPT } from '@/config/ompPrompts'
import { manualQaChecklistPresent } from '@/services/omp/manual-qa'
import { addTempPrompt, removeTempPrompt, restoreTempPrompt, useTempPrompts } from './temp-prompts'
import { parsePromptSequence } from '@/utils/prompt-sequence'

const props = withDefaults(
  defineProps<{
    cwd?: string
    mode?: 'session' | 'welcome'
    embedded?: boolean
    /** 当前会话的 tabId（getter）：临时提示词按它键控隔离，欢迎态传空串 */
    sessionKey?: () => string | undefined
  }>(),
  { cwd: '', mode: 'session', embedded: false, sessionKey: undefined },
)

const emit = defineEmits<{ (event: 'select', prompt: string): void; (event: 'manage'): void }>()

const settings = useOmpSettingsStore()
const projects = useOmpProjectsStore()
const promptsStore = useOmpPromptsStore()
const tempPrompts = useTempPrompts(() => props.sessionKey?.())
const { t } = useLocale()

const projectType = computed(() => projects.projectTypeOf(props.cwd || settings.activeWorkspace))

/**
 * 带文件门槛的内置提示词（如「真机测试」）只在清单存在的项目里出现：
 * 探测未返回时按「不满足」处理——宁可晚几十毫秒出现，也不要出现后消失。
 * 探测结果是缓存的 Promise，同一项目重复切换不重复列目录。
 */
const satisfiedBuiltins = ref<ReadonlySet<string>>(new Set())

/** 卸载标记：探测是异步的，晚到的结果会对着已摘除的节点重渲染 */
let disposed = false

async function refreshSatisfied(cwd: string): Promise<void> {
  const present = await manualQaChecklistPresent(cwd)
  // 切项目够快时旧结果会晚到，别让它把新项目的结论盖回去
  if (disposed || !barRef.value?.isConnected || cwd !== (props.cwd || settings.activeWorkspace)) return
  satisfiedBuiltins.value = present ? new Set([MANUAL_QA_QUICK_PROMPT.key]) : new Set()
}

// 不用 immediate：挂载那一刻 barRef 还没赋值，写进去的状态会被上面的守卫丢掉
watch(
  () => props.cwd || settings.activeWorkspace,
  (cwd) => {
    // 切项目先按「不满足」处理，不让上一个项目的结论滞留到新探测返回
    satisfiedBuiltins.value = new Set()
    void refreshSatisfied(cwd)
  },
)

const storedPrompts = computed(() =>
  resolvedPrompts(promptsStore.$state, projectType.value, props.cwd || settings.activeWorkspace, satisfiedBuiltins.value),
)

/**
 * chip 渲染所需的最小字段。不复用 store 的 `ResolvedPrompt`：那条的 `source`
 * 联合是给设置页与排序面板用的语义（builtin/global/type/project），临时提示词
 * 不属于任何一档，把 'temp' 塞进去会让所有消费方多背一个用不上的分支。
 */
interface PromptChip {
  id: string
  label: string
  prompt: string
}

/**
 * 临时提示词转成 chip 形态，排在最前。
 * 只在会话态渲染：欢迎态没有会话，「仅当前会话可用」无从归属。
 */
const tempChips = computed<PromptChip[]>(() =>
  props.mode === 'session' ? tempPrompts.value.map((item) => ({ id: item.id, label: item.label, prompt: item.prompt })) : [],
)

/** 合并列表：临时提示词在前，项目提示词随后（溢出 watch 的依赖；渲染分别取两组） */
const prompts = computed<PromptChip[]>(() => [...tempChips.value, ...storedPrompts.value])

/** chip 悬停说明：含「单独一行 enter」的多段提示词额外提示它是自动发送 + 后续排队 */
function chipTitle(item: PromptChip): string {
  const { segments, autoSend } = parsePromptSequence(item.prompt)
  if (!autoSend) return item.prompt
  return `${item.prompt}\n\n${t('omp.promptAutoQueued', { n: segments.length })}`
}

/* ---------- 溢出折叠：测量 → 计算可见数量 ---------- */

/** chip 间距（$space-2 = 8px，与样式保持一致） */
const CHIP_GAP = 8

const barRef = ref<HTMLElement | null>(null)
const prefixMeasureRef = ref<HTMLElement | null>(null)
const moreMeasureRef = ref<HTMLElement | null>(null)
const chipEls = new Map<string, HTMLElement>()
/** 可见数量；-1 = 尚未测量（先全量渲染，避免首帧闪烁） */
const visibleCount = ref(-1)
const moreOpen = ref(false)

/** 项目提示词按可见数量切片；临时提示词常驻可见（不进「更多」：它们是行首控件，折叠了位置就乱了） */
const visibleStoredPrompts = computed(() =>
  visibleCount.value >= 0 ? storedPrompts.value.slice(0, visibleCount.value) : storedPrompts.value,
)
const hiddenStoredPrompts = computed(() =>
  visibleCount.value >= 0 ? storedPrompts.value.slice(visibleCount.value) : ([] as typeof storedPrompts.value),
)

function setChipRef(id: string, el: unknown): void {
  if (el) chipEls.set(id, el as HTMLElement)
  else chipEls.delete(id)
}

/**
 * 按实测宽度算能放下几个项目提示词 chip。
 * 行首固定组（临时 chip + 两个按钮）与「更多」按钮都从可用宽度里预留：
 * 前者宽度随临时词数量变，用测量行实测；后者固定约 56px。
 */
function recompute(): void {
  const bar = barRef.value
  if (!bar) return
  // clientWidth 含左右 padding：可用宽度要扣掉，否则末尾 chip 会被裁掉一截
  const style = window.getComputedStyle(bar)
  const available = bar.clientWidth - parseFloat(style.paddingLeft || '0') - parseFloat(style.paddingRight || '0')
  if (available <= 0) return
  const prefixWidth = prefixMeasureRef.value?.offsetWidth ?? 0
  const usable = available - (prefixWidth > 0 ? prefixWidth + CHIP_GAP : 0)
  if (usable <= 0) {
    visibleCount.value = 0
    return
  }
  const widths = storedPrompts.value.map((item) => chipEls.get(item.id)?.offsetWidth ?? 0)
  if (widths.length === 0) {
    visibleCount.value = 0
    return
  }
  if (widths.some((value) => value === 0)) return // 测量行尚未挂载完成
  const total = widths.reduce((sum, value) => sum + value, 0) + CHIP_GAP * (widths.length - 1)
  if (total <= usable) {
    visibleCount.value = storedPrompts.value.length
    return
  }
  const moreWidth = (moreMeasureRef.value?.offsetWidth ?? 56) + CHIP_GAP
  let acc = 0
  let count = 0
  for (let index = 0; index < widths.length; index += 1) {
    const needed = widths[index] + (index > 0 ? CHIP_GAP : 0)
    if (acc + needed > usable - moreWidth) break
    acc += needed
    count += 1
  }
  visibleCount.value = count
}

function onSelectHidden(id: string, prompt: string): void {
  moreOpen.value = false
  emit('select', prompt)
}

/** 新增：名称与正文必填（与设置页新增提示词同一套校验话术，不另造一种） */
function confirmAdd(): void {
  const label = addDraft.value.label.trim()
  const prompt = addDraft.value.prompt.trim()
  if (!label || !prompt) {
    toast(t('omp.promptAddRequired'), { type: 'warning' })
    return
  }
  addTempPrompt(props.sessionKey?.(), { label, prompt })
  addOpen.value = false
}

/**
 * 删除：直接移除 + 带撤销的 toast。
 * 不弹确认框——这些词本就「本次有效」，删错重加一个的成本极低；
 * 撤销按**原条目**回填（不是复制一条新 id），否则删了再恢复会串味。
 */
function removeTemp(item: PromptChip): void {
  const removed = removeTempPrompt(props.sessionKey?.(), item.id)
  if (!removed) return
  toast(t('omp.tempPromptDeleted', { name: removed.label }), {
    type: 'success',
    action: {
      label: t('omp.tempPromptUndo'),
      onClick: () => restoreTempPrompt(props.sessionKey?.(), removed),
    },
  })
}

let observer: ResizeObserver | null = null
let recomputeFrame: number | null = null

function scheduleRecompute(): void {
  if (recomputeFrame !== null) return
  recomputeFrame = requestAnimationFrame(() => {
    recomputeFrame = null
    recompute()
  })
}

// KeepAlive 失活期间 DOM 离屏，晚到的结果会被 isConnected 守卫丢弃：重新激活时补一次探测
onActivated(() => {
  void refreshSatisfied(props.cwd || settings.activeWorkspace)
})

onMounted(async () => {
  // ResizeObserver 不可用的环境（个别测试/旧运行时）退化为仅在挂载与集合变化时重算
  if (typeof ResizeObserver === 'function' && barRef.value) {
    observer = new ResizeObserver(scheduleRecompute)
    observer.observe(barRef.value)
  }
  await nextTick()
  recompute()
  void refreshSatisfied(props.cwd || settings.activeWorkspace)
})

onBeforeUnmount(() => {
  disposed = true
  observer?.disconnect()
  observer = null
  if (recomputeFrame !== null) cancelAnimationFrame(recomputeFrame)
  recomputeFrame = null
})

/**
 * 需要重算的两类变化合并成一个 watch：
 * - 项目提示词集合变化（切业务类型 / 编辑提示词 / 语言切换）——宽度变；
 * - 临时提示词增删——行首固定组宽度变，会挤占项目 chip 的空间。
 * 分开写两份同样的 nextTick 逻辑只会多一处要同步修改的地方。
 */
watch([prompts, tempPrompts], () => {
  visibleCount.value = -1
  void nextTick(async () => {
    await nextTick()
    recompute()
  })
})

/** 新增临时提示词弹窗 */
const addOpen = ref(false)
const addDraft = ref<{ label: string; prompt: string }>({ label: '', prompt: '' })

function openAdd(): void {
  addDraft.value = { label: '', prompt: '' }
  addOpen.value = true
}
</script>

<template>
  <div ref="barRef" class="quick-prompt-bar" :class="{ 'is-embedded': embedded }">
    <!-- 行首固定组：临时提示词（仅会话态，琥珀底，名称旁 x 一键删除）+ 新增 + 号 + 提示词管理入口。
         包一层 div 只为整体测量宽度（溢出计算要把它从可用宽度里整块扣掉）。 -->
    <div class="qp-prefix">
      <template v-if="mode === 'session'">
        <span v-for="item in tempChips" :key="`temp-${item.id}`" class="qp-chip qp-chip--temp" :title="chipTitle(item)">
          <button type="button" class="qp-chip-body" @click="emit('select', item.prompt)">
            <span>{{ item.label }}</span>
          </button>
          <button
            type="button"
            class="qp-chip-remove"
            :aria-label="t('omp.tempPromptRemove')"
            :title="t('omp.tempPromptRemove')"
            @click="removeTemp(item)"
          >
            <MyIcon name="Close" />
          </button>
        </span>
        <!-- 新增临时提示词：只影响当前会话，不进设置页 -->
        <button type="button" class="qp-action" :aria-label="t('omp.tempPromptAdd')" :title="t('omp.tempPromptAdd')" @click="openAdd">
          <MyIcon name="Plus" />
        </button>
      </template>
      <!-- 提示词管理入口：跳设置 → 提示词管理（与项目提示词的维护入口同一个） -->
      <button
        type="button"
        class="qp-action"
        :aria-label="t('omp.tempPromptManageTip')"
        :title="t('omp.tempPromptManageTip')"
        @click="emit('manage')"
      >
        <MyIcon name="Setting" />
      </button>
    </div>

    <button
      v-for="item in visibleStoredPrompts"
      :key="item.id"
      type="button"
      class="qp-chip"
      :title="chipTitle(item)"
      @click="emit('select', item.prompt)"
    >
      <span>{{ item.label }}</span>
    </button>

    <!-- 溢出部分：行尾「更多」弹层（纯文字 + 强调色，与提示词 chip 区分） -->
    <MyPopover
      v-if="hiddenStoredPrompts.length > 0"
      v-model="moreOpen"
      trigger="click"
      placement="top-start"
      :width="280"
      :show-after="80"
      :popper-style="{ padding: '6px' }"
    >
      <button type="button" class="qp-more">
        <span>{{ t('omp.promptMore', { n: hiddenStoredPrompts.length }) }}</span>
      </button>
      <template #content>
        <div class="qp-more-list">
          <button
            v-for="item in hiddenStoredPrompts"
            :key="item.id"
            type="button"
            class="qp-more-item"
            :title="chipTitle(item)"
            @click="onSelectHidden(item.id, item.prompt)"
          >
            <span>{{ item.label }}</span>
          </button>
        </div>
      </template>
    </MyPopover>

    <!-- 测量行：渲染项目提示词全部 chip + 行首固定组（不可见、不参与交互），只用于实测宽度 -->
    <div class="qp-measure" aria-hidden="true">
      <div ref="prefixMeasureRef" class="qp-prefix">
        <template v-if="mode === 'session'">
          <span v-for="item in tempChips" :key="`m-temp-${item.id}`" class="qp-chip qp-chip--temp" tabindex="-1">
            <span class="qp-chip-body"><span>{{ item.label }}</span></span>
            <span class="qp-chip-remove"><MyIcon name="Close" /></span>
          </span>
          <button type="button" class="qp-action" tabindex="-1"><MyIcon name="Plus" /></button>
        </template>
        <button type="button" class="qp-action" tabindex="-1"><MyIcon name="Setting" /></button>
      </div>
      <button
        v-for="item in storedPrompts"
        :key="`m-${item.id}`"
        :ref="(el) => setChipRef(item.id, el)"
        type="button"
        class="qp-chip"
        tabindex="-1"
      >
        <span>{{ item.label }}</span>
      </button>
      <button ref="moreMeasureRef" type="button" class="qp-more" tabindex="-1">
        <span>{{ t('omp.promptMore', { n: 9 }) }}</span>
      </button>
    </div>

    <!-- 新增临时提示词：一次填完（名称 + 正文必填）。只在当前会话有效，不进设置页 -->
    <MyDialog
      v-model="addOpen"
      :title="t('omp.tempPromptAddTitle')"
      size="sm"
      dismissable
      manual-close
      :confirm-text="t('common.save')"
      @confirm="confirmAdd"
    >
      <div class="qp-add-body">
        <MyInput v-model="addDraft.label" :label="t('omp.tempPromptName')" required maxlength="40" />
        <MyTextArea v-model="addDraft.prompt" :label="t('omp.tempPromptContent')" required :autosize="{ minRows: 4, maxRows: 10 }" />
        <p class="qp-add-hint">{{ t('omp.tempPromptHint') }}</p>
      </div>
    </MyDialog>
  </div>
</template>

<style scoped lang="scss">
.quick-prompt-bar {
  position: relative;
  display: flex;
  gap: $space-2;
  /* 单行排布：放不下的收进「更多」，不再换行撑高输入区 */
  flex-wrap: nowrap;
  flex-shrink: 0;
  overflow: hidden;
  padding: $space-2 $space-4;
  background: var(--bg-surface);

  /* 嵌入输入卡（embedded）：卡片自带 padding 与背景，条自身去内边距透明化，
     与下方内容的间距交给卡片列的 gap（$space-2） */
  &.is-embedded {
    padding: 0;
    background: transparent;
  }
}

/* 行首固定组（临时提示词 + 新增 + 管理入口）：不收缩，项目提示词放不下时收进「更多」 */
.qp-prefix {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-shrink: 0;
}

/* 临时提示词 chip：琥珀底（与侧栏「等待确认」行同一配方），
   和中性底的项目提示词一眼可分——用户扫一眼就知道这排是「本次临时的」。
   名字旁带 x：这一排的生命周期是会话，删一个的成本比重加一个还低。 */
.qp-chip--temp {
  gap: 0;
  padding: 0 $space-1 0 $space-3;
  border-color: color-mix(in srgb, var(--warning) 45%, transparent);
  background: color-mix(in srgb, var(--warning) 16%, var(--bg-base));
  color: var(--warning);

  &:hover {
    border-color: var(--warning);
  }
}

/* chip 内两个可点区域：名称（回填输入框）与 x（删除）。
   拆成两个 button 而不是一个 chip + 内部 click 判断——嵌套 button 不合法，
   合成一个则「点名字误删」防不住。 */
.qp-chip-body {
  display: inline-flex;
  align-items: center;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  font-size: inherit;
  white-space: nowrap;
  cursor: pointer;

  span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.qp-chip-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  margin-left: 2px;
  padding: 0;
  border: none;
  border-radius: $radius-full;
  background: transparent;
  color: var(--warning);
  cursor: pointer;

  &:hover {
    background: color-mix(in srgb, var(--warning) 24%, transparent);
    color: var(--text-primary);
  }
}

/* 行首两个动作按钮（新增 / 提示词管理）：26px 无框图标按钮，
   与输入卡底栏 .tool-btn 同档——透明默认、hover 才浮出底色；
   放最左不缩，项目 chip 放不下时由它们让位。 */
.qp-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 26px;
  height: 26px;
  border: 1px solid transparent;
  border-radius: $radius-md;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }
}

/* 高度锁 26px，与输入框工具条上的 .tool-btn 同一档。
 * 此前靠 `padding: $space-1 $space-3` 让高度随字号浮动，算出来约 28px，
 * 比工具条那排高 2px —— 同一张输入卡里两排控件差一道，肉眼读作「间隔不一致」。
 * 高度必须由 token 锁死，不能由内边距凑出来。 */
.qp-chip {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  flex-shrink: 0;
  height: 26px;
  padding: 0 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: 999px;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: $fs-xs;
  white-space: nowrap;
  cursor: pointer;

  &:hover {
    border-color: var(--accent);
    color: var(--accent);
  }
}

/* 行尾「更多」：纯文字按钮（无边框、无图标），用强调色与提示词 chip 区分，
   让人一眼看出这是「展开其余提示词」的动作入口，而不是又一条提示词。
   高度同样锁 26px，否则它比邻居矮一截、底边不齐。 */
.qp-more {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  height: 26px;
  padding: 0 $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--accent);
  font-size: $fs-xs;
  white-space: nowrap;
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    text-decoration: underline;
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* 「更多」弹层里的清单 */
.qp-more-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 320px;
  overflow-y: auto;
}

.qp-more-item {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  padding: $space-1 $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-xs;
  text-align: left;
  cursor: pointer;

  span:last-child {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &:hover {
    background: var(--bg-elevated);
    color: var(--accent);
  }
}

/* 测量行：与真实行同布局但完全不可见，不拦截交互 */
.qp-measure {
  position: absolute;
  top: 0;
  left: 0;
  display: flex;
  gap: $space-2;
  visibility: hidden;
  pointer-events: none;
  white-space: nowrap;
}

/* ---------- 新增临时提示词弹窗 ---------- */
/* 标签走 MyUI 的 label（MyFieldShell 顶部标签），不再自绘左标签列：
   左标签列是固定 64px，长文案会在窄弹窗里折成四行并挤压控件。
   这里只留字段间距与说明文字。 */
.qp-add-body {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.qp-add-body :deep(textarea.my-textarea) {
  font-family: inherit;
  font-size: $fs-sm;
  line-height: 1.6;
}

.qp-add-hint {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-tertiary);
}

/* 手机 / 远程端：提示词是输入区的高频动作，视觉仍是 chip，但命中区统一 44px。 */
@media (max-width: 820px) {
  .qp-action {
    width: 44px;
    height: 44px;
  }

  .qp-chip,
  .qp-more,
  .qp-more-item {
    min-height: 44px;
  }
}
</style>
