<script setup lang="ts">
/**
 * 历史问题面板（= 原「历史问题」+ 原「会话树」合并）：
 *
 * 一份数据、两种视图——
 * - **清单视图**（默认）：当前路径上的问题点跳转按钮回到消息流对应位置；
 * - **树形视图**：完整树形结构（user/assistant 都成行），看「试过几条路线、各自走到哪」。
 *
 * 两个视图共用同一份 `get_tree` 结果、同一套动作守卫（branch/fork/busy）与同一套
 * 配对结果（`buildQuestionRows` / `jumpableTreeNodeIds`）。v1.16.0 曾合并过一次
 * （当时树是扁平问题清单），v1.32.0 又长出第二个入口——这次让数据与状态机只存在一份，
 * 视图切换只是渲染分支。
 *
 * 数据源是「树优先、消息流兜底」：面板打开即用消息流渲染（跳转能力不等 RPC），
 * `get_tree` 回来后换成覆盖全分支的清单；树加载失败则保留降级清单并给出提示，
 * 只丢分支能力，不丢跳转。
 *
 * 行不能整行做成 button：跳转与分支两个动作都要落在行内，button 不能嵌套 button。
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon, MyTag, MyTooltip, confirmDialog, toast } from '@/components/MyUI'
import { relativeTimeKey, useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { stripModeDirective, stripSkillExpansion } from '@/config/ompPrompts'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { HistoryTurnSummary, SessionTreeNodeView, SessionTreeView } from '@/services/omp/transcript'
import { formatDurationLong } from '@/services/omp/turn-stats'
import { buildQuestionRows, jumpableTreeNodeIds, type QuestionRow } from '@/services/omp/question-tree'
import { useSessionUi } from './session-ui-state'
import SessionTreeViewPanel from './SessionTreeView.vue'

const props = defineProps<{ session: OmpSession | null; modelValue: boolean }>()
const emit = defineEmits<{
  'update:modelValue': [open: boolean]
  /** 跳转到当前路径上的某条消息（id = 消息流 id，锚点在 TranscriptPane） */
  jump: [messageId: string]
  /** 分支完成：把该问题文本回填输入栏 */
  branched: [text: string]
}>()
const { t } = useLocale()

const open = computed(() => props.modelValue)
const loading = ref(false)
const errorText = ref('')
const tree = ref<SessionTreeView | null>(null)
/** 正在切换分支的行（按钮级 loading） */
const branchingId = ref('')
/** 树 / 分支请求代数：切换会话或关闭面板后，旧响应不得写回当前面板 */
let loadSeq = 0
let branchSeq = 0

/** 视图：清单（默认）/ 树形。归会话显示状态（session-ui-state）：不持久化，按会话各记一份 */
const sessionUi = useSessionUi(() => props.session?.tabId)
const viewMode = computed({
  get: () => sessionUi.value.historyViewMode,
  set: (mode: 'list' | 'tree') => {
    sessionUi.value.historyViewMode = mode
  },
})

/** 树形视图的折叠集合（按节点 id）；每次拉树重置为默认展开策略 */
const collapsed = ref(new Set<string>())

/**
 * 折叠状态跨重载保留（按节点 id）；默认展开活动路径。
 *
 * 规则精确表述：一个节点折叠，当且仅当「它的父节点不在活动路径上」且它有子节点。
 * 效果是活动路径全程展开、每个分叉点的备选分支各露出一层（足以看清「另有这条路、
 * 从哪条消息开始」，又不让长侧支挤掉主路径）。
 */
function defaultCollapsed(view: SessionTreeView): Set<string> {
  const next = new Set<string>()
  const walk = (node: SessionTreeNodeView, onActivePath: boolean): void => {
    if (!onActivePath && node.children.length > 0) next.add(node.id)
    // 传给子节点的是「父链是否全程在活动路径上」：活动路径是一条链，
    // 父节点在路径上时，子节点在路径上当且仅当它自己 active
    for (const child of node.children) walk(child, onActivePath && node.active)
  }
  for (const root of view.nodes) walk(root, true)
  return next
}

/** 展示与配对共用：剥离对话模式指令与误粘的技能展开后的问题正文 */
const displayText = (raw: string): string => stripSkillExpansion(stripModeDirective(raw)).trim()

const rows = computed<QuestionRow[]>(() =>
  buildQuestionRows(props.session?.state.messages ?? [], tree.value, displayText),
)

/** 树形视图的可跳转节点（复用清单视图同一套配对；assistant 节点天然不在内） */
const jumpableIds = computed(() =>
  jumpableTreeNodeIds(tree.value, props.session?.state.messages ?? [], displayText),
)

/**
 * 树是否真的给出了可分支的行。
 *
 * 不能只看 `tree !== null`：`get_tree` 可能回一棵空树（预览态的未知命令、
 * 条目尚未就绪），此时清单已经退回消息流、每行都没有 nodeId，
 * 再显示「点分支按钮」提示与分支标记就是骗人——按行有无 nodeId 判定才对。
 */
const hasTree = computed(() => rows.value.some((row) => row.nodeId !== null))

/** 流式/等待中/进程退出时禁止切换分支（omp 侧要求会话空闲） */
const busy = computed(() => {
  const status = props.session?.state.status
  if (!status) return true
  return status.streaming || status.awaitingResponse || status.exited
})

const runningBranch = (row: QuestionRow): boolean => branchingId.value === row.nodeId

async function loadTree(): Promise<void> {
  const session = props.session
  if (!session) return
  const seq = ++loadSeq
  loading.value = true
  errorText.value = ''
  try {
    const nextTree = await session.getSessionTree()
    if (seq !== loadSeq || props.session !== session || !open.value) return
    tree.value = nextTree
    // 折叠集合按新树重置（节点 id 可能已变；沿用旧集合会出现「该展开的折叠着」）
    collapsed.value = defaultCollapsed(nextTree)
  } catch (error) {
    // 降级而非报错退出：清单退回「仅当前路径」，跳转照常
    if (seq !== loadSeq || props.session !== session || !open.value) return
    errorText.value = error instanceof Error ? error.message : String(error)
    tree.value = null
    collapsed.value = new Set()
  } finally {
    if (seq === loadSeq && props.session === session) loading.value = false
  }
}

/** 面板每次打开重拉（会话内容可能已变）；初始 modelValue=true 也要立即加载 */
watch(
  open,
  (visible) => {
    if (!visible) {
      loadSeq += 1
      branchSeq += 1
      loading.value = false
      branchingId.value = ''
      return
    }
    void loadTree()
  },
  { immediate: true },
)

/** 会话切换：面板开着就重拉（组件跨会话复用，留着旧树会误导）；关着只清缓存 */
watch(
  () => props.session,
  () => {
    loadSeq += 1
    branchSeq += 1
    jumpSeq += 1
    tree.value = null
    collapsed.value = new Set()
    errorText.value = ''
    loading.value = false
    branchingId.value = ''
    jumpingId.value = ''
    if (open.value) void loadTree()
  },
)

function jump(row: QuestionRow): void {
  if (!row.messageId) return
  emit('update:modelValue', false)
  emit('jump', row.messageId)
}

/* ---------- 未加载的早期提问：加载完整会话后跳转 ----------
 * 长会话只把最近若干条留在内存（保留窗口），更早的当前路径提问 messageId
 * 配不上（正文不在内存）——此前这些行连跳转按钮都没有，早期对话等于不可达。
 * 现在这些行给「加载并跳转」：点选后全量加载（顶部提示条给进度），加载完成
 * rows 自动按全量消息重新配对，再跳到这一问。骨架元信息（条数/工具/耗时）
 * 来自 trimOldestTurns 折叠登记的 historyTurns，按 timestamp 对到行上。 */
const historyTruncated = computed(() => props.session?.historyProgress?.value.truncated === true)

/** timestamp → 该轮骨架（两侧时间戳同源于 omp 帧的 timestampOf，可直接对齐） */
const turnMetaByTimestamp = computed(() => {
  const map = new Map<number, HistoryTurnSummary>()
  for (const turn of props.session?.state.historyTurns ?? []) {
    if (turn.timestamp !== undefined) map.set(turn.timestamp, turn)
  }
  return map
})

/** 未加载行的一行元信息（空串 = 无对应骨架，不渲染） */
function unloadedMetaText(row: QuestionRow): string {
  const turn = row.timestamp === undefined ? undefined : turnMetaByTimestamp.value.get(row.timestamp)
  if (!turn) return ''
  const parts = [t('omp.historyTurnMessages', { n: turn.messageCount })]
  if (turn.toolCount > 0) parts.push(t('omp.historyTurnTools', { n: turn.toolCount }))
  if (turn.durationMs !== undefined) parts.push(formatDurationLong(turn.durationMs, t))
  return parts.join(' · ')
}

/** 当前路径的问题、正文不在内存：历史被截断时给「加载并跳转」入口 */
function isUnloadableJump(row: QuestionRow): boolean {
  return historyTruncated.value && row.active && !row.messageId && row.nodeId !== null
}

/** 跳转加载中的行（按钮级 loading） */
const jumpingId = ref('')
let jumpSeq = 0

async function jumpToUnloaded(row: QuestionRow): Promise<void> {
  const session = props.session
  if (!session || !isUnloadableJump(row) || jumpingId.value) return
  const seq = ++jumpSeq
  jumpingId.value = row.key
  try {
    await session.loadFullHistory()
    if (seq !== jumpSeq || props.session !== session || !open.value) return
    // 全量加载后 rows 按全量消息自动重新配对；按 key 找回这一行的新 messageId
    const paired = rows.value.find((item) => item.key === row.key)
    if (paired?.messageId) {
      emit('update:modelValue', false)
      emit('jump', paired.messageId)
    }
    // 配对仍失败：不跳也不报错（树/消息不一致的极端情形），行保留可再试
  } catch {
    // 失败文案由消息流顶部的提示条呈现（historyProgress.error），这里不重复
  } finally {
    if (seq === jumpSeq) jumpingId.value = ''
  }
}

async function branchFrom(row: QuestionRow): Promise<void> {
  const session = props.session
  if (!open.value || !session || !row.nodeId || busy.value || branchingId.value) return
  const seq = ++branchSeq
  branchingId.value = row.nodeId
  try {
    const result = await session.branchAt(row.nodeId)
    if (seq !== branchSeq || props.session !== session || !open.value) return
    if (result.cancelled) {
      // omp 拒绝了分支（已在当前端点等）：路径未变，不做任何状态切换
      toast(t('omp.sessionTreeNoop'), { type: 'info' })
      return
    }
    // 当前路径已变：重载消息流（失败不阻断——面板关闭后仍可手动重进会话恢复）
    await session.reloadTranscript().catch(() => undefined)
    if (seq !== branchSeq || props.session !== session || !open.value) return
    emit('branched', result.text)
    emit('update:modelValue', false)
    toast(t('omp.sessionTreeBranched'), { type: 'success' })
  } catch (error) {
    if (seq !== branchSeq || props.session !== session || !open.value) return
    toast(`${t('omp.sessionTreeBranchFailed')}${error instanceof Error ? error.message : ''}`, { type: 'error' })
  } finally {
    if (seq === branchSeq && props.session === session) branchingId.value = ''
  }
}

/* ---------- 树形视图的动作：与清单视图共用同一套守卫与计数器 ----------
 * 树形视图传进来的是节点（不是 QuestionRow），这里只做「节点 → 通用动作」的适配：
 * 折叠是纯视图状态，分支/分叉直接复用上面两个函数（把 node 包成最小的行形状），
 * 跳转用配对结果查表。这样两个视图的状态机是同一份。 */

function toggleCollapse(node: SessionTreeNodeView): void {
  const next = new Set(collapsed.value)
  if (next.has(node.id)) next.delete(node.id)
  else next.add(node.id)
  collapsed.value = next
}

/** 节点 → 最小行形状（分支/分叉只读 nodeId 与文本） */
function rowOf(node: SessionTreeNodeView): QuestionRow {
  return {
    key: node.id,
    nodeId: node.id,
    messageId: jumpableIds.value.has(node.id) ? node.id : null,
    text: displayText(node.text),
    timestamp: node.timestamp,
    active: node.active,
    branchCount: node.branchCount,
    label: node.label,
  }
}

/** 树节点的分支：直接走清单视图那条（守卫、代数、toast 全一致） */
async function branchFromNode(node: SessionTreeNodeView): Promise<void> {
  await branchFrom(rowOf(node))
}

async function forkFromNode(node: SessionTreeNodeView): Promise<void> {
  await forkFrom(rowOf(node))
}

/** 树节点跳转：配对成功才给按钮，这里再判一次防误跳 */
function jumpFromNode(node: SessionTreeNodeView): void {
  if (!jumpableIds.value.has(node.id)) return
  emit('update:modelValue', false)
  emit('jump', node.id)
}

/** 相对时间标签（复用侧栏的 x小时前 口径），无时间戳时留空 */
function questionTime(row: QuestionRow): string {
  if (!row.timestamp) return ''
  const { key, n } = relativeTimeKey(row.timestamp / 1000)
  return t(key, { n })
}

/**
 * 从该点分叉到**新会话文件**（与「分支」语义不同，故二次确认说明差别）。
 * branch 原地换分支、原路径仍在树里；fork 把历史复制进新文件，原会话保持完整。
 * 落盘文件变了，所以除了重载转录还要通知侧栏刷新会话列表——否则新会话要等
 * 下次刷列表才出现。
 */
async function forkFrom(row: QuestionRow): Promise<void> {
  const session = props.session
  if (!open.value || !session || !row.nodeId || busy.value || branchingId.value) return
  const confirmed = await confirmDialog({
    title: t('omp.sessionTreeForkAction'),
    message: t('omp.sessionTreeForkConfirm'),
    type: 'info',
  })
  if (!confirmed) return
  const seq = ++branchSeq
  branchingId.value = row.nodeId
  try {
    const result = await session.forkAt(row.nodeId)
    if (seq !== branchSeq || props.session !== session || !open.value) return
    if (result.cancelled) {
      toast(t('omp.sessionTreeNoop'), { type: 'info' })
      return
    }
    // 落盘文件已变：先重载转录，再刷新状态（sessionFile/sessionId 变了）
    await session.reloadTranscript().catch(() => undefined)
    await session.refreshState().catch(() => undefined)
    if (seq !== branchSeq || props.session !== session || !open.value) return
    // 新会话文件要进侧栏：否则用户得等下次刷列表才看得见
    await useOmpTasksStore()
      .loadTasks(true)
      .catch(() => undefined)
    emit('update:modelValue', false)
    toast(t('omp.sessionTreeForked'), { type: 'success' })
  } catch (error) {
    if (seq !== branchSeq || props.session !== session || !open.value) return
    toast(`${t('omp.sessionTreeForkFailed')}${error instanceof Error ? error.message : ''}`, { type: 'error' })
  } finally {
    if (seq === branchSeq && props.session === session) branchingId.value = ''
  }
}
</script>

<template>
  <div v-if="open" class="qh-panel">
    <div class="qh-head">
      <MyIcon name="Clock" class="qh-head-icon" />
      <span>{{ t('omp.historyQuestions') }}</span>
      <!-- 视图切换：清单（可跳转的提问列表）/ 树形（完整分支结构）。
           两个视图共用同一份 get_tree 结果与同一套动作守卫，切换只是换渲染。 -->
      <span class="qh-views" role="group" :aria-label="t('omp.historyViewLabel')">
        <button
          type="button"
          class="qh-view-btn"
          :class="{ 'is-active': viewMode === 'list' }"
          :aria-pressed="viewMode === 'list'"
          @click="viewMode = 'list'"
        >
          {{ t('omp.historyViewList') }}
        </button>
        <button
          type="button"
          class="qh-view-btn"
          :class="{ 'is-active': viewMode === 'tree' }"
          :aria-pressed="viewMode === 'tree'"
          @click="viewMode = 'tree'"
        >
          {{ t('omp.historyViewTree') }}
        </button>
      </span>
      <span class="qh-flex" />
      <button type="button" class="qh-close" :aria-label="t('common.close')" @click="emit('update:modelValue', false)">
        <MyIcon name="Close" />
      </button>
    </div>

    <div class="qh-body" :aria-busy="loading">
      <div v-if="loading && rows.length === 0" class="qh-state" role="status">{{ t('common.loading') }}</div>
      <div v-else-if="rows.length === 0" class="qh-state">{{ t('omp.noQuestions') }}</div>
      <template v-else>
        <!-- 分支说明：只在树数据到位（有分支按钮）时给 -->
        <p v-if="hasTree && viewMode === 'list'" class="qh-hint">{{ t('omp.sessionTreeHint') }}</p>
        <!-- 历史被保留窗口截断：早期提问点跳转会先加载完整会话 -->
        <p v-if="historyTruncated && viewMode === 'list'" class="qh-hint">{{ t('omp.historyJumpLoadHint') }}</p>
        <!-- 树加载失败：降级提示（清单仍在，跳转不受影响），不遮住列表 -->
        <p v-if="errorText" class="qh-warn" role="status">
          {{ t('omp.sessionTreeLoadFailed') }}{{ errorText }}
        </p>
        <!-- 树形视图：完整结构（user/assistant 都成行，缩进按分叉层级） -->
        <SessionTreeViewPanel
          v-if="viewMode === 'tree' && tree"
          :nodes="tree.nodes"
          :collapsed="collapsed"
          :acting-id="branchingId"
          :busy="busy"
          :jumpable-ids="jumpableIds"
          @toggle="toggleCollapse"
          @branch="branchFromNode"
          @fork="forkFromNode"
          @jump="jumpFromNode"
        />
        <div v-else class="qh-list">
          <div
            v-for="row in rows"
            :key="row.key"
            class="qh-row"
            :class="{ 'is-active': row.active }"
          >
            <div class="qh-main">
              <span class="qh-text" :title="row.text">{{ row.text }}</span>
              <span class="qh-meta">
                <span v-if="questionTime(row)" class="qh-time">{{ questionTime(row) }}</span>
                <span v-if="!row.messageId && unloadedMetaText(row)" class="qh-unloaded">
                  {{ unloadedMetaText(row) }}
                </span>
                <template v-if="hasTree">
                  <MyTag v-if="row.active" size="small" type="success" aria-current="true">
                    {{ t('omp.sessionTreeCurrent') }}
                  </MyTag>
                  <MyTag v-else size="small" type="info">{{ t('omp.sessionTreeOther') }}</MyTag>
                  <MyTag v-if="row.branchCount > 1" size="small" type="warning">
                    {{ t('omp.sessionTreeBranches', { n: row.branchCount }) }}
                  </MyTag>
                  <MyTag v-if="row.label" size="small">{{ row.label }}</MyTag>
                </template>
              </span>
            </div>
            <div class="qh-actions">
              <!-- 跳转：配对成功直接跳；当前路径但正文不在内存（保留窗口外）→ 先全量加载再跳 -->
              <MyTooltip
                v-if="row.messageId || isUnloadableJump(row)"
                :content="row.messageId ? t('omp.jumpToQuestion') : t('omp.historyJumpLoadTooltip')"
                placement="left"
              >
                <button
                  type="button"
                  class="qh-jump-btn"
                  :aria-label="`${row.messageId ? t('omp.jumpToQuestion') : t('omp.historyJumpLoadTooltip')}: ${row.text}`"
                  @click="row.messageId ? jump(row) : jumpToUnloaded(row)"
                >
                  <MyIcon
                    :name="jumpingId === row.key ? 'Loading' : 'ArrowUp'"
                    :class="{ 'is-busy': jumpingId === row.key }"
                  />
                </button>
              </MyTooltip>
              <!-- 分支：树不可用时没有 nodeId，这一列整体不渲染 -->
              <MyTooltip
                v-if="row.nodeId"
                :content="busy ? t('omp.sessionTreeBusy') : t('omp.sessionTreeBranchAction')"
                placement="left"
              >
                <button
                  type="button"
                  class="qh-branch-btn"
                  :disabled="busy || !!branchingId"
                  :aria-label="`${t('omp.sessionTreeBranchAction')}: ${row.text}`"
                  @click="branchFrom(row)"
                >
                  <MyIcon :name="runningBranch(row) ? 'Loading' : 'Share'" :class="{ 'is-busy': runningBranch(row) }" />
                </button>
              </MyTooltip>
              <!-- 分叉为新会话：与分支的差别在于落盘——fork 复制进新文件，原会话不动 -->
              <MyTooltip
                v-if="row.nodeId"
                :content="busy ? t('omp.sessionTreeBusy') : t('omp.sessionTreeForkAction')"
                placement="left"
              >
                <button
                  type="button"
                  class="qh-branch-btn"
                  :disabled="busy || !!branchingId"
                  :aria-label="`${t('omp.sessionTreeForkAction')}: ${row.text}`"
                  @click="forkFrom(row)"
                >
                  <MyIcon :name="runningBranch(row) ? 'Loading' : 'CopyDocument'" />
                </button>
              </MyTooltip>
            </div>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped lang="scss">
.qh-panel {
  position: absolute;
  right: $space-4;
  bottom: 52px;
  z-index: 9;
  display: flex;
  flex-direction: column;
  width: min(560px, 92%);
  max-height: 72%;
  border: 1px solid var(--glass-border);
  border-radius: $radius-lg;
  /* 浮层面板：跟随「弹窗不透明度」 */
  background: var(--glass-bg-popup);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  -webkit-backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  box-shadow: var(--glass-highlight), var(--shadow-lg);
  overflow: hidden;
}

.qh-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 $space-3;
  border-bottom: 1px solid var(--border-subtle);
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.qh-head-icon {
  display: inline-flex;
  color: var(--accent);
}

/* 视图切换：两枚小胶囊，选中态用强调色底 */
.qh-views {
  display: inline-flex;
  gap: 2px;
  margin-left: $space-1;
  padding: 2px;
  border-radius: $radius-sm;
  background: var(--surface-translucent);
}

.qh-view-btn {
  padding: 1px 8px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    color: var(--text-primary);
  }

  &.is-active {
    background: color-mix(in oklab, var(--accent) 18%, transparent);
    color: var(--accent);
    font-weight: 600;
  }
}

.qh-flex {
  flex: 1;
}

.qh-close {
  display: inline-flex;
  border: none;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    color: var(--text-primary);
  }
}

.qh-body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

.qh-state {
  padding: $space-5 $space-4;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  text-align: center;
}

.qh-hint,
.qh-warn {
  margin: 0;
  padding: $space-2 $space-3;
  font-size: $fs-xs;
  line-height: 1.5;
}

.qh-hint {
  border-bottom: 1px solid var(--border-subtle);
  color: var(--text-tertiary);
}

/* 降级提示：树拿不到只影响分支，不影响跳转，所以用弱化的警示色而不是报错红 */
.qh-warn {
  color: var(--warning);
  overflow-wrap: anywhere;
}

.qh-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.qh-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 $space-3;
  border-top: 1px solid var(--border-subtle);

  &:first-child {
    border-top: none;
  }

  &:hover {
    background: var(--bg-elevated);
  }

  /* 当前路径：左侧强调条，与非当前分支一眼分开 */
  &.is-active {
    box-shadow: inset 2px 0 0 var(--accent);
  }
}

.qh-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.qh-text {
  display: -webkit-box;
  overflow: hidden;
  font-size: $fs-xs;
  color: var(--text-primary);
  text-overflow: ellipsis;
  word-break: break-all;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.qh-meta {
  display: flex;
  align-items: center;
  gap: $space-1;
  flex-wrap: wrap;
}

.qh-time {
  font-size: 10px;
  color: var(--text-disabled);
}

/* 未加载轮次的骨架元信息（条数/工具/耗时）：比时间更弱一档的补充说明 */
.qh-unloaded {
  font-size: 10px;
  color: var(--text-disabled);
}

.qh-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.qh-jump-btn,
.qh-branch-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: 1px solid transparent;
  border-radius: $radius-md;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  &:disabled {
    color: var(--text-disabled);
    cursor: not-allowed;
  }
}

.qh-jump-btn {
  &:hover:not(:disabled) {
    background: var(--accent-subtle);
  }
}

.is-busy {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
