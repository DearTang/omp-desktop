<script setup lang="ts">
/**
 * 单条消息行（system / command / user / assistant 四形态 + 轮末小结）。
 *
 * 从 TranscriptPane 拆出来的原因： TranscriptPane 的渲染函数直接读了
 * `message.text`，流式期间每个分片都让**整个消息列表**重建 vnode 再 diff；
 * 拆成子组件后文本变更只重渲染所在行，其余行 props 引用未变、直接跳过。
 * 行内的思考折叠、计划卡片等状态也随之内聚为本行私有。
 */
import { computed, nextTick, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { useNow } from '@/composables/useNow'
import { MyButton, MyIcon, MyTextArea, confirmDialog } from '@/components/MyUI'
import AppImageViewer from '@/components/AppImageViewer.vue'
import { formatTokenCount } from '@/utils/format'
import { stripModeDirective, stripSkillExpansion } from '@/config/ompPrompts'
import { formatDurationLong, isPlanMessage, type TurnSummary } from '@/services/omp/turn-stats'
import type { PlanAnnotationDraft } from '@/services/omp/plan-annotations'
import { useImageSrcs } from '@/composables/useImageSrcs'
import type { ChatMessage } from '@/services/omp/transcript'
import MessageMarkdown from './MessageMarkdown.vue'
import ToolCard from './ToolCard.vue'
import ToolGroupRow from './ToolGroupRow.vue'
import { toolCategoryOf } from '@/services/omp/tool-category'
import type { BrowserDetailsView, ToolCallView } from '@/services/omp/transcript'
import type { MessageCollapseState } from '@/services/omp/transcript-collapse'


const props = withDefaults(defineProps<{
  message: ChatMessage
  /** 该消息结尾的轮小结（null = 不是挂点） */
  summary: TurnSummary | null
  /** 会话是否在流式输出（驱动工具卡时钟与计划按钮禁用） */
  busy: boolean
  /** 待确认的计划消息 id（本行命中时展示「执行/调整」按钮） */
  pendingPlanId: string | null
  /**
   * 本行是否是计划卡片挂点（消息流按轮计算后下发：轮末成功消息）。
   * null（独立复用 / 单测未传）回落为本行自身含计划标题即挂。
   */
  planCard?: boolean | null
  /**
   * 消息流的「全部展开 / 全部折叠」下压值；null（默认）= 交给每块自己的状态。
   *
   * 单向 prop 而非 model：值由消息流统一持有，各行只读。真要让某一行脱离全局
   * 控制，子组件在自己的切换里把本地强制态置空即可，不必回写父级。
   */
  forceExpanded?: boolean | null
  /**
   * 老轮次的**工具卡**默认折叠（消息流按「是不是最新一轮」判定）。
   * 只影响工具卡的初始状态，用户点开一次之后就交给他自己。
   *
   * 助手正文不跟着走：正文折叠只看长度阈值（见 MessageMarkdown），
   * 那条保护对最新一轮同样必要，按轮次放开会把当前正在读的回复撑爆。
   */
  collapsedByDefault?: boolean
  /** 「只看对话」净屏：工具卡整段不渲染（对齐 omp Ctrl+O），思考/正文保留 */
  hideTools?: boolean
  /**
   * 本行的计划批注草稿（仅待确认的计划行有值）。
   *
   * 草稿真身在会话显示状态里（session-ui-state 的 planNotes），这里只读；
   * 编辑经 plan-notes-change 回写——单向 prop 与 MessageMarkdown 的 force 同套路。
   */
  planNotes?: PlanAnnotationDraft | null
  /**
   * 是否支持计划批注。**远程端不传**：远程胖客户端复用本组件但还没接批注链路，
   * 默认 false 让两端的界面与现在完全一致，不会出现点了没反应的发按钮。
   */
  planAnnotatable?: boolean
  /**
   * 不渲染计划卡片（徽标 + 待确认按钮）。
   *
   * 侧问面板复用本组件渲染问答：回答同样可能带「## 实施计划」，但侧问没有
   * 待确认语义（pendingPlanId 恒为空），徽标点不动反而像漏了一步。
   */
  hidePlanCard?: boolean
  /** 当前会话工作区目录：用于解析助手 Markdown 中的相对路径本地图片 */
  cwd?: string
  /** 远程会话：正文路径不得调用本机默认程序 */
  remoteSession?: boolean
  /** 虚拟滚动行卸载后保留的手动折叠选择 */
  collapseState?: MessageCollapseState

}>(), { planCard: null })

const emit = defineEmits<{
  'plan-run': []
  'plan-adjust': []
  'plan-annotate-send': []
  'plan-notes-change': [draft: PlanAnnotationDraft | null]
  'open-file': [path: string]
  'open-preview': [details: BrowserDetailsView]
  'collapse-change': [patch: MessageCollapseState]
}>()

const { t } = useLocale()

/**
 * 进行中那一轮的小结耗时由行内自算。
 *
 * 父组件的结构摘要刻意不读每秒一跳的 `now`（否则整张消息列表每秒重算），
 * 所以 running 轮的 `durationMs` 只到最后一个证据时刻；这里用行内时钟把
 * 「实时累计」补回来。完成轮直接读 durationMs，不启动定时器。
 */
const summaryNow = useNow(1000, () => props.summary?.running === true, 0)
const summaryElapsedMs = computed(() => {
  const summary = props.summary
  if (!summary) return 0
  return summary.running
    ? Math.max(0, Math.max(summary.endAt, summaryNow.value) - summary.startAt)
    : summary.durationMs
})

/**
 * 用户气泡正文：剥掉模式指令，再剥掉误粘进来的技能展开正文。
 *
 * 两者都只影响**展示**：磁盘里的原始正文不动（那是引擎与模型之间的真实记录）。
 */
const userText = computed(() => stripSkillExpansion(stripModeDirective(props.message.text)))

/**
 * 扩展 custom 消息的标题（omp-dynamic-workflows）：`workflow-result` 是后台运行
 * 结果，`workflows` 是命令输出。空串表示不是这两类，模板按普通系统行处理。
 */
const workflowNoteLabel = computed(() => {
  const customType = props.message.customType
  if (customType === 'workflow-result') return t('omp.workflowResultLabel')
  if (customType === 'workflows') return t('omp.workflowCommandLabel')
  return ''
})

/** 本行思考过程展开态（原先是父级的全量 Set，内聚后不再互相影响） */
const thinkingOpen = ref(false)
watch(() => props.collapseState?.thinkingOpen, (value) => {
  if (value !== undefined) thinkingOpen.value = value
}, { immediate: true })
function toggleThinking(): void {
  thinkingOpen.value = !thinkingOpen.value
  emit('collapse-change', { thinkingOpen: thinkingOpen.value })
}
/**
 * 折叠态思考摘要：首个有内容的行剥掉 Markdown 记号后截断。
 * 对齐 opencode 的 Thought 标题行——收起时也能知道这段思考在讲什么，
 * 长会话回看不必逐段展开。
 */
const thinkingSummary = computed(() => {
  const lines = props.message.thinking.split(/\r?\n/)
  const first = lines.find((line) => line.trim().length > 4) ?? lines[0] ?? ''
  const clean = first.replace(/^[#>*\-\s]+/, '').trim()
  if (!clean) return ''
  // 按码点截断：slice 数的是 UTF-16 码元，emoji/星形符号跨在第 48 位时
  // 会切出半个代理对（界面显示替换符）。task-hud 的 compact() 同一口径。
  const chars = Array.from(clean)
  return chars.length > 48 ? `${chars.slice(0, 48).join('')}…` : clean
})
/**
 * 工具分段：相邻的读类工具（读取/搜索）≥2 个收成组（对齐 omp ReadToolGroup
 * 与 opencode exploration 组）——调查轮常连发十几个 read/grep，逐卡排列
 * 会把转录撑成几十屏；非读类与落单的读类保持独立卡片。
 *
 * **失败的读类工具不进组**：组头只统计 reads/searches/running，没有失败数，
 * 组收起时子卡整棵不渲染——收进组里，红框与「输出首行」的错误摘要（本次新增）
 * 一起消失，与它要解决的「收起态看不出错在哪」正好相反。
 */
const toolSegments = computed(() => {
  const segments: Array<
    { kind: 'single'; key: string; tool: ToolCallView } | { kind: 'group'; key: string; tools: ToolCallView[] }
  > = []
  let run: ToolCallView[] = []
  const flush = () => {
    if (run.length >= 2) segments.push({ kind: 'group', key: run[0].id, tools: run })
    else for (const tool of run) segments.push({ kind: 'single', key: tool.id, tool })
    run = []
  }
  for (const tool of props.message.tools) {
    const category = toolCategoryOf(tool.name)
    if ((category === 'read' || category === 'search') && tool.status !== 'error') {
      run.push(tool)
      continue
    }
    flush()
    segments.push({ kind: 'single', key: tool.id, tool })
  }
  flush()
  return segments
})



/** 图片上下文：blob 目录引导 + URL 解析 + 大图预览态（与 ToolCard 共用同一实现）。
 *  消息图片是用户/供应商产出的合法外链形态，放行 http(s)。 */
const {
  urls: messageImageUrls,
  previewOpen,
  previewIndex,
  previewTrigger,
  openImagePreview,
} = useImageSrcs(() => props.message.images)

/* ---------- 计划批注（块级 + 全局） ----------
 *
 * 草稿真身在会话显示状态里（session-ui-state 的 planNotes），本组件只做编辑与展示：
 * 每次改动整份 draft 回传（emit plan-notes-change），宿主用 writePlanNotes 落账。
 * 不在这里持有副本——消息行会被复用到别的会话（history id 重名），本地副本会串稿。
 */

/** 是否渲染计划卡片：优先用消息流按轮下发的挂点判定，缺省回落本行自身 */
const showPlanCard = computed(() => props.planCard ?? isPlanMessage(props.message))

/**
 * 是否进入计划批注态（块可点 + 批注区可见）。
 *
 * 三个条件缺一不可，`!busy` 也是其中一条：会话忙碌时计划正文正在被重写/重渲染，
 * 此时点块会把批注绑到半截内容上；同一份判定同时驱动块锚点与批注区，
 * 否则会出现「按钮在、点了没反应」。
 */
const planPending = computed(
  () =>
    props.planAnnotatable === true &&
    !props.hidePlanCard &&
    !props.busy &&
    showPlanCard.value &&
    props.pendingPlanId === props.message.id,
)

/** 已写批注的块序号（高亮用；块序号是渲染期注入的位置序号，见 plan-annotations） */
const notedBlocks = computed(() =>
  Object.keys(props.planNotes?.blocks ?? {})
    .map(Number)
    .filter((n) => Number.isSafeInteger(n)),
)

/** 有内容的批注条数（空条目不算：点块后犹豫没写，不该计进「N 条批注」） */
const planNoteCount = computed(() =>
  Object.values(props.planNotes?.blocks ?? {}).filter((note) => note.note.trim()).length,
)

const globalNote = computed(() => props.planNotes?.global ?? '')

/** 整份草稿的浅拷贝回传：宿主那边的 reactive 对象不能被本组件直接改（单向数据流） */
function cloneDraft(): PlanAnnotationDraft {
  const source = props.planNotes
  return {
    blocks: Object.fromEntries(
      Object.entries(source?.blocks ?? {}).map(([key, note]) => [key, { ...note }]),
    ),
    global: source?.global ?? '',
  }
}

function publish(draft: PlanAnnotationDraft): void {
  emit('plan-notes-change', draft)
}

/**
 * 点正文块 → 加一条批注（已存在则不动，只滚去聚焦）。
 *
 * 不自动聚焦新条目：点块的人此刻视线在正文，强行把焦点抢到卡片上会打断「边读边点」。
 * 但宿主需要在插入后滚一下，否则新增条目掉在可视区外面（长计划下卡片在底部）。
 *
 * 块点击是**指针便利**，不是唯一入口：键盘用户走「调整计划」（聚焦输入框后打字），
 * 那条路一直没有变。不给每块加 tabindex——一份计划几十个块，Tab 序列会烂掉，
 * 而键盘可达的替代路径本来就在。
 */
function onBlockClick(block: number, excerpt: string): void {
  const draft = cloneDraft()
  if (!draft.blocks[String(block)]) draft.blocks[String(block)] = { block, excerpt, note: '' }
  publish(draft)
  void nextTick(() => noteInputs.get(block)?.focus())
}

const noteInputs = new Map<number, { focus: () => void }>()

function setNoteInput(block: number, el: unknown): void {
  if (el && typeof (el as { focus?: unknown }).focus === 'function') {
    noteInputs.set(block, el as { focus: () => void })
  } else {
    noteInputs.delete(block)
  }
}

function updateNote(block: number, note: string): void {
  const draft = cloneDraft()
  const key = String(block)
  const existing = draft.blocks[key]
  if (!existing) return
  draft.blocks[key] = { ...existing, note }
  publish(draft)
}

function updateGlobal(note: string): void {
  const draft = cloneDraft()
  draft.global = note
  publish(draft)
}

function removeNote(block: number): void {
  const draft = cloneDraft()
  delete draft.blocks[String(block)]
  publish(draft)
}

/** 清空：草稿清空 = 宿主删键（writePlanNotes 收到空 draft 会删），这里只需回传空草稿 */
async function clearNotes(): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.planAnnotateClear'),
    message: t('omp.planAnnotateClearConfirm'),
    type: 'warning',
  })
  if (!confirmed) return
  emit('plan-notes-change', null)
}
</script>

<template>
  <div v-if="workflowNoteLabel" class="workflow-note">
    <div class="workflow-note-title">{{ workflowNoteLabel }}</div>
    <MessageMarkdown :text="props.message.text" :debounce-ms="0" :remote-session="props.remoteSession" />
  </div>
  <div v-else-if="props.message.role === 'system'" class="system-line">{{ props.message.text }}</div>
  <div v-else-if="props.message.role === 'command'" class="command-block">
    <div v-if="props.message.command" class="command-title">{{ props.message.command }}</div>
    <pre class="command-output">{{ props.message.text }}</pre>
  </div>
  <div
    v-else-if="props.message.role === 'user'"
    class="user-block"
  >
    <span class="user-mark">&gt;</span>
    <div class="user-main">
      <div class="user-text">{{ userText }}</div>
      <div v-if="messageImageUrls.length" class="user-images">
        <button
          v-for="(url, index) in messageImageUrls"
          :key="index"
          type="button"
          class="user-image-thumb"
          :title="t('omp.messageImageZoom')"
          @click="openImagePreview(index, $event.currentTarget)"
        >
          <img :src="url" :alt="t('omp.messageImageAlt')" loading="lazy" />
        </button>
      </div>
    </div>
    <AppImageViewer
      v-if="previewOpen && messageImageUrls.length"
      :urls="messageImageUrls"
      :initial-index="previewIndex"
      :opener="previewTrigger"
      @close="previewOpen = false"
    />
  </div>
  <div v-else class="assistant-row">
    <button v-if="props.message.thinking" type="button" class="thinking-block" :class="{ 'is-open': thinkingOpen }" @click="toggleThinking">
      <span class="thinking-caret"><MyIcon :name="thinkingOpen ? 'ChevronDown' : 'ChevronRight'" /></span>
      <MyIcon name="Thinking" class="thinking-icon" />
      <span class="thinking-label">{{ t('omp.thinkingBlock') }}</span>
      <span v-if="props.message.thinkingDurationMs != null" class="thinking-duration">
        {{ t('omp.thinkingDuration', { time: formatDurationLong(props.message.thinkingDurationMs, t) }) }}
      </span>
      <span v-if="props.message.streaming && !props.message.text" class="thinking-live">{{ t('omp.thinkingLive') }}</span>
      <span v-if="!thinkingOpen && thinkingSummary && !(props.message.streaming && !props.message.text)" class="thinking-summary">{{ thinkingSummary }}</span>

    </button>
    <pre v-if="props.message.thinking && thinkingOpen" class="thinking-body">{{ props.message.thinking }}</pre>
    <MessageMarkdown
      v-if="props.message.text"
      :force="props.forceExpanded"
      :text="props.message.text"
      :debounce-ms="props.message.streaming ? 120 : 0"
      :streaming="props.message.streaming"
      :annotatable="planPending"
      :noted-blocks="notedBlocks"
      :fold-long-text="!isPlanMessage(props.message) && !showPlanCard"
      :cwd="props.cwd"
      :remote-session="props.remoteSession"
      :controlled-collapsed="props.collapseState?.markdown"
      @plan-block-click="onBlockClick"
      @collapse-change="(state: { collapsed: boolean; userToggled: boolean }) => emit('collapse-change', { markdown: state })"
    />
    <div v-if="props.message.interrupted" class="interrupted-note" role="status">
      <MyIcon name="Warning" />{{ t('omp.replyInterrupted') }}
    </div>
    <div v-if="props.message.tools.length && !props.hideTools" class="tool-list">
      <template v-for="segment in toolSegments" :key="segment.key">
        <ToolCard
          v-if="segment.kind === 'single'"
          :tool="segment.tool"
          :live="props.busy"
          :force="props.forceExpanded"
          :default-expanded="!props.collapsedByDefault"
          :remote-session="props.remoteSession"
          :controlled-expanded="props.collapseState?.tools?.[segment.tool.id]?.expanded"
          @open-file="(path: string) => emit('open-file', path)"
          @expanded-change="(expanded: boolean) => emit('collapse-change', { tools: { [segment.tool.id]: { expanded, userToggled: true } } })"
          @open-preview="(details: BrowserDetailsView) => emit('open-preview', details)"
        />
        <ToolGroupRow
          v-else
          :tools="segment.tools"
          :live="props.busy"
          :remote-session="props.remoteSession"
          :force="props.forceExpanded"
          :default-expanded="!props.collapsedByDefault"
          :controlled-expanded="props.collapseState?.tools?.[`group:${segment.key}`]?.expanded"
          :tool-states="props.collapseState?.tools"
          @open-file="(path: string) => emit('open-file', path)"
          @expanded-change="(expanded: boolean) => emit('collapse-change', { tools: { [`group:${segment.key}`]: { expanded, userToggled: true } } })"
          @tool-expanded-change="(toolId: string, expanded: boolean) => emit('collapse-change', { tools: { [toolId]: { expanded, userToggled: true } } })"
          @open-preview="(details: BrowserDetailsView) => emit('open-preview', details)"
        />
      </template>
    </div>
    <!-- 智能计划：模型主动出的实施计划 → 待确认卡片（确认/回复后按钮消失、徽标保留）。
         挂在正文**末尾**：计划动辄上百行，按钮顶在开头时正文要滚到底才看得见，
         确认与否都得先把计划读完才顺手。 -->
    <div v-if="!props.hidePlanCard && showPlanCard" class="plan-card" :class="{ 'is-pending': props.pendingPlanId === props.message.id }">
      <span class="plan-badge">
        <MyIcon name="Tickets" class="plan-badge-icon" />
        {{ t('omp.planBadge') }}
      </span>
      <template v-if="props.pendingPlanId === props.message.id">
        <MyButton size="small" variant="primary" :disabled="props.busy" @click="emit('plan-run')">
          {{ t('omp.planRun') }}
        </MyButton>
        <MyButton size="small" variant="secondary" outline :disabled="props.busy" @click="emit('plan-adjust')">
          {{ t('omp.planAdjust') }}
        </MyButton>
      </template>
    </div>
    <!-- 计划批注：点正文任一块写意见，攒在卡片里（本身就是预览），一键「按批注修订」发回。
         不做浮动气泡：块旁边飘定位/翻转/失焦关闭/流式重排四类坑，而卡片与既有
         「确认按钮放正文末尾」同思路——读完计划，手就落在卡片上。 -->
    <div v-if="planPending" class="plan-annotate">
      <div class="plan-annotate-head">
        <span class="plan-annotate-title">
          <MyIcon name="EditPen" class="plan-badge-icon" />
          {{ planNoteCount ? t('omp.planNotesTitle', { n: planNoteCount }) : t('omp.planAnnotateHint') }}
        </span>
        <span class="plan-annotate-flex" />
        <MyButton
          v-if="planNoteCount || globalNote.trim()"
          size="small"
          variant="ghost"
          :disabled="props.busy"
          @click="clearNotes"
        >
          {{ t('omp.planAnnotateClear') }}
        </MyButton>
        <MyButton
          size="small"
          variant="primary"
          :disabled="props.busy || (!planNoteCount && !globalNote.trim())"
          @click="emit('plan-annotate-send')"
        >
          {{ t('omp.planAnnotateSend') }}
        </MyButton>
      </div>
      <!-- 块级条目：按块序排列（新增的插在对应位置，与正文顺序一致，不按点击先后） -->
      <div
        v-for="note in Object.values(props.planNotes?.blocks ?? {}).sort((a, b) => a.block - b.block)"
        :key="note.block"
        class="plan-note"
      >
        <div class="plan-note-head">
          <span class="plan-note-excerpt" :title="note.excerpt">{{ note.excerpt }}</span>
          <button
            type="button"
            class="plan-note-remove"
            :aria-label="t('omp.planNoteRemove')"
            :title="t('omp.planNoteRemove')"
            @click="removeNote(note.block)"
          >
            <MyIcon name="Close" />
          </button>
        </div>
        <MyTextArea
          :ref="(el: unknown) => setNoteInput(note.block, el)"
          :model-value="note.note"
          class="plan-note-input"
          :autosize="{ minRows: 2, maxRows: 6 }"
          :placeholder="t('omp.planNotePlaceholder')"
          @update:model-value="(value: string) => updateNote(note.block, value)"
        />
      </div>
      <!-- 全局意见：不针对某一段、属于整份计划的补充（对齐 plannotator 的 global comment） -->
      <MyTextArea
        :model-value="globalNote"
        class="plan-note-input"
        :autosize="{ minRows: 1, maxRows: 4 }"
        :placeholder="t('omp.planNoteGlobalPlaceholder')"
        @update:model-value="updateGlobal"
      />
    </div>
    <!-- 每问小结：该问题完成后的 token 消耗与耗时（进行中黄色实时计时，完成绿色）。
         必须在 assistant-row 内部：作为独立根节点时虚拟列表只量第一个根元素，
         小结高度不进 offsets，长会话滚动就会与真实布局错位。 -->
    <div v-if="props.summary" class="turn-summary" :class="{ 'is-running': props.summary.running }">
      <span v-if="props.summary.tokens !== null" class="turn-chip">
        <MyIcon name="DataLine" class="turn-chip-icon" />
        {{ t('omp.turnTokens', { n: formatTokenCount(props.summary.tokens) }) }}
      </span>
      <span class="turn-chip">
        <MyIcon name="Clock" class="turn-chip-icon" />
        {{ t('omp.turnElapsed', { time: formatDurationLong(summaryElapsedMs, t) }) }}
      </span>
      <span
        v-if="props.summary.backgroundJobs > 0"
        class="turn-chip turn-chip-background"
        :title="t('omp.turnBackgroundJobsTitle')"
      >
        <MyIcon name="Monitor" class="turn-chip-icon" />
        {{ t('omp.turnBackgroundJobs', { n: props.summary.backgroundJobs }) }}
      </span>
    </div>
  </div>
</template>

<style scoped lang="scss">
.system-line {
  align-self: center;
  max-width: 80%;
  padding: $space-1 $space-3;
  border-radius: $radius-md;
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  font-size: $fs-xs;
  color: var(--text-tertiary);
  text-align: center;
}

/* 扩展工作流消息（omp-dynamic-workflows）：结果正文走 Markdown，自带长文折叠与链接 */
.workflow-note {
  align-self: stretch;
  max-width: 92%;
  margin: $space-1 0;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.workflow-note-title {
  margin-bottom: $space-1;
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--text-secondary);
}

/* 本地斜杠命令输出：等宽原样呈现，贴近 omp 终端观感 */
.command-block {
  align-self: stretch;
  max-width: 92%;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
  overflow: hidden;
}

.command-title {
  padding: $space-1 $space-3;
  border-bottom: 1px solid var(--border-subtle);
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.command-output {
  margin: 0;
  padding: $space-2 $space-3;
  font-family: $font-mono;
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 320px;
  overflow-y: auto;
}

/* 用户消息：CLI 式 > 引导 + 左侧强调竖线，全宽可读（不再用右对齐气泡） */
.user-block {
  display: flex;
  align-items: baseline;
  gap: $space-2;
  padding: $space-2 $space-3;
  border-left: 2px solid var(--accent);
  border-radius: 0 $radius-md $radius-md 0;
  background: var(--accent-subtle);
}

.user-mark {
  flex-shrink: 0;
  font-family: $font-mono;
  font-size: $fs-sm;
  line-height: 1.6;
  color: var(--accent);
}

/* 正文与图片列：图片跟在提问正文下面（user-block 是行式 flex，这里收拢成一列） */
.user-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.user-text {
  min-width: 0;
  color: var(--text-primary);
  /* 与助手正文同号（ZCode text-ui-base 14px）：提问和回答连着读，尺寸跳档会割裂 */
  font-size: $fs-md;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* 用户消息图片：缩略图等比收进 240×150，点击进大图预览（AppImageViewer，按应用窗口适配，Esc/关闭按钮/点空白处均可退出） */
.user-images {
  display: flex;
  flex-wrap: wrap;
  gap: $space-2;
}

.user-image-thumb {
  display: block;
  padding: 2px;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-surface);
  cursor: zoom-in;

  img {
    display: block;
    max-width: 240px;
    max-height: 150px;
    object-fit: contain;
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* 助手回复：纯文本流，无边框无气泡，占满可用宽度 */
.assistant-row {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

/* 智能计划卡片：出计划消息的头部徽标；待确认态高亮并挂操作按钮 */
.plan-card {
  display: inline-flex;
  align-items: center;
  gap: $space-2;
  align-self: flex-start;
  padding: $space-1 $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-elevated);
  font-size: $fs-xs;

  &.is-pending {
    border-color: var(--accent);
    background: var(--accent-subtle);
  }
}

.plan-badge {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  color: var(--accent);
  font-weight: 600;
}

.plan-badge-icon {
  font-size: 13px;
}

/* 计划批注区：卡片下方独立一块（计划正文动辄上百行，批注长期挂在末尾）。
   与 .plan-card 同一族但整行铺开——条目是表单，不该再挤在胶囊里。 */
.plan-annotate {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-elevated);
}

.plan-annotate-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.plan-annotate-title {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  min-width: 0;
}

.plan-annotate-flex {
  flex: 1;
}

.plan-note {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.plan-note-head {
  display: flex;
  align-items: center;
  gap: $space-2;
}

/* 摘录：单行省略，标题全文走 title 属性（长计划里摘录偶尔重复，靠悬停确认） */
.plan-note-excerpt {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: $fs-xs;
  color: var(--text-secondary);
  border-left: 2px solid var(--accent);
  padding-left: $space-2;
}

.plan-note-remove {
  display: inline-flex;
  padding: 2px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  font-size: $fs-xs;
  color: var(--text-disabled);
  cursor: pointer;

  &:hover {
    color: var(--danger);
    background: var(--bg-surface);
  }
}

.interrupted-note {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  align-self: flex-start;
  color: var(--warning);
  font-size: $fs-xs;
}

/* 思考过程：暗灰单行折叠（ZCode 式），正文等宽暗色 */
.thinking-block {
  display: inline-flex;
  align-items: center;
  gap: $space-2;
  align-self: flex-start;
  padding: 2px $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  font-size: $fs-xs;
  color: var(--text-disabled);
  cursor: pointer;

  &:hover {
    color: var(--text-tertiary);
    background: var(--bg-surface);
  }
}

.thinking-caret {
  display: inline-flex;
  font-size: 12px;
}

.thinking-icon {
  display: inline-flex;
  font-size: 14px;
}

.thinking-label {
  font-weight: 500;
}
.thinking-summary {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-tertiary);
  font-weight: 400;
}


.thinking-live {
  color: var(--warning);
}

.thinking-body {
  margin: 0;
  padding: $space-2 $space-3;
  border-left: 2px solid var(--border-subtle);
  font-family: $font-mono;
  font-size: $fs-xs;
  line-height: 1.7;
  color: var(--text-tertiary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 280px;
  overflow-y: auto;
}

/* 每问小结：Tokens / 耗时 两枚胶囊，挂在每轮最后一条消息下方（靠左、贴紧上文） */
.turn-summary {
  display: flex;
  justify-content: flex-start;
  gap: $space-2;
  /* assistant-row 的 gap 是 $space-2：上收 $space-1 后与正文净距为 $space-1（同旧布局的 4px） */
  margin-top: -$space-1;
}

.turn-chip {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  padding: 2px $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-full;
  background: var(--bg-surface);
  font-family: $font-mono;
  font-size: 10px;
  color: var(--text-secondary);

  .is-running & {
    border-color: var(--warning);
    color: var(--warning);
  }
}

/* 后台任务胶囊：恒定 warning 色，即使小结本身是绿色「已完成」也要醒目 */
.turn-chip-background {
  border-color: var(--warning);
  color: var(--warning);
}

.turn-chip-icon {
  font-size: 11px;
}


.tool-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
</style>
