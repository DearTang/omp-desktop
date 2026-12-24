<script setup lang="ts">
/**
 * 历史问题面板：一列可跳转、可分支的历史提问。
 *
 * 数据源是「树优先、消息流兜底」：面板打开即用消息流渲染（跳转能力不等 RPC），
 * `get_tree` 回来后换成覆盖全分支的清单（非当前分支上的问题也在列）；树加载
 * 失败则保留降级清单并给出提示，只丢分支能力，不丢跳转。
 *
 * 树形渲染（v1.32.0 的「树形」视图）已移除：抽样 12 个真实会话，4175 条 assistant
 * 条目里 3721 条（89.1%）正文为空——omp 每次工具调用都单独写一个纯工具轮，树形里
 * 九成行只能是「（空内容）」；而 20 个会话共约 15000 条目里分叉数为 0（最大扇出 1），
 * 树形唯一独有的结构信息在真实数据里不存在。分支 / 另存为新会话 / 跳转 / 复制问题
 * 四项能力清单已全部覆盖，故只保留一份渲染。
 *
 * 行不能整行做成 button：跳转与分支两个动作都要落在行内，button 不能嵌套 button。
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon, MyTag, MyTooltip, confirmDialog, toast } from '@/components/MyUI'
import { relativeTimeKey } from '@/stores/modules/omp-tasks'
import { stripModeDirective, stripSkillExpansion } from '@/config/ompPrompts'
import type { OmpSession } from '@/services/omp/rpc-client'
import { isUnknownCommandError } from '@/services/omp/rpc-client'
import type { HistoryTurnSummary, SessionTreeView } from '@/services/omp/transcript'
import { formatDurationLong } from '@/services/omp/turn-stats'
import { buildQuestionRows, type QuestionRow } from '@/services/omp/question-tree'

const props = defineProps<{ session: OmpSession | null; modelValue: boolean }>()
const emit = defineEmits<{
  'update:modelValue': [open: boolean]
  /** 跳转到当前路径上的某条消息（id = 消息流 id，锚点在 TranscriptPane） */
  jump: [messageId: string]
  /** 分支完成：把该问题文本回填输入栏 */
  branched: [text: string]
  /**
   * 老版本回退到 `branch` 时换了会话文件（sessionId 变了）：宿主需迁移 tab 键
   * 并刷新侧栏。navigate_tree 路径不触发它。
   */
  'session-switched': []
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

/** 展示与配对共用：剥离对话模式指令与误粘的技能展开后的问题正文 */
const displayText = (raw: string): string => stripSkillExpansion(stripModeDirective(raw)).trim()

const rows = computed<QuestionRow[]>(() =>
  buildQuestionRows(props.session?.state.messages ?? [], tree.value, displayText),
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
  } catch (error) {
    // 降级而非报错退出：清单退回「仅当前路径」，跳转照常
    if (seq !== loadSeq || props.session !== session || !open.value) return
    errorText.value = error instanceof Error ? error.message : String(error)
    tree.value = null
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

/* ---------- 未加载的早期提问：搜索目标历史页后跳转 ----------
 * 长会话只把最近若干条留在内存（保留窗口），更早的当前路径提问 messageId
 * 配不上（正文不在内存）——此前这些行连跳转按钮都没有，早期对话等于不可达。
 * 现在这些行给「加载并跳转」：点选后流式搜索活动分支并只加载命中页，rows
 * 自动按目标页消息重新配对，再跳到这一问。骨架元信息（条数/工具/耗时）
 * 来自 trimOldestTurns 折叠登记的 historyTurns，按 timestamp 对到行上。 */
const historyTruncated = computed(() => {
  const progress = props.session?.historyProgress?.value
  if (progress?.truncated === true) return true
  return (props.session?.state.historyTurns?.length ?? 0) > 0
})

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

/**
 * 当前路径的问题、正文不在内存：给「加载并跳转」入口。
 * 不再依赖一次性的 historyTruncated 布尔（预算裁剪 / 状态同步延迟会让它长期为假，
 * 早期提问于是连按钮都没有）；active 且配对不上就是需要加载，点下去自行判定。
 */
function isUnloadableJump(row: QuestionRow): boolean {
  return row.active && !row.messageId && row.nodeId !== null
}

/** 跳转加载中的行（按钮级 loading） */
const jumpingId = ref('')
let jumpSeq = 0

async function jumpToUnloaded(row: QuestionRow): Promise<void> {
  const session = props.session
  if (!session || !isUnloadableJump(row) || jumpingId.value) return
  if (session.historyProgress?.value.loading === true) {
    toast(t('omp.historyBusy'), { type: 'info' })
    return
  }
  const seq = ++jumpSeq
  jumpingId.value = row.key
  try {
    const located = await session.loadHistoryAroundPrompt(row.text, row.timestamp)
    if (seq !== jumpSeq || props.session !== session || !open.value) return
    if (!located) {
      toast(t('omp.historyJumpNotFound'), { type: 'warning' })
      return
    }
    // 目标页合并后 rows 自动重新配对；优先按 key，正文兜底时时间戳不能冲突
    const sameTextFallback = (item: QuestionRow): boolean =>
      item.messageId !== null &&
      item.text === row.text &&
      (row.timestamp === undefined || item.timestamp === undefined || item.timestamp === row.timestamp)
    const paired =
      rows.value.find((item) => item.key === row.key && item.messageId) ??
      rows.value.find(sameTextFallback)
    if (paired?.messageId) {
      emit('update:modelValue', false)
      emit('jump', paired.messageId)
      return
    }
    // 加载成功了但目标仍未配对：多是超内存预算被 enforceTextBudget 再次裁掉。
    // 预算裁剪只登记 historyTurns、不回写 historyProgress.truncated，判据必须与
    // historyTruncated（progress.truncated ∪ historyTurns 非空）同源。
    const budgetBlocked = historyTruncated.value
    toast(t(budgetBlocked ? 'omp.historyJumpBudgetBlocked' : 'omp.historyJumpNotFound'), {
      type: 'warning',
    })
  } catch (error) {
    // 失败不再静默：session_busy / 分页错误都给出可见原因，行保留可再试
    const reason =
      session.historyProgress?.value.error ||
      (error instanceof Error ? error.message : String(error))
    toast(t('omp.historyJumpFailed', { reason }), { type: 'error' })
  } finally {
    if (seq === jumpSeq) jumpingId.value = ''
  }
}

/**
 * 从事后换方向：优先 `navigate_tree`（同一会话文件内移动叶子，原路径留在树里，
 * 侧栏不新增会话），老版本 omp（<18.13.2）没有该命令时回退 `branch`。
 *
 * 回退路径的代价是换新会话文件：sessionId 变了，必须通知宿主把 tab 键迁过去，
 * 否则运行记录 / 保活 / 会话记忆留在旧 id 上，且新文件要等下次刷列表才进侧栏。
 */
async function branchFrom(row: QuestionRow): Promise<void> {
  const session = props.session
  if (!open.value || !session || !row.nodeId || busy.value || branchingId.value) return
  const seq = ++branchSeq
  branchingId.value = row.nodeId
  try {
    let text = ''
    let switchedFile = false
    try {
      const result = await session.navigateTree(row.nodeId)
      if (result.cancelled) {
        // omp 拒绝了导航（已在当前端点）：路径未变，不做任何状态切换
        toast(t('omp.sessionTreeNoop'), { type: 'info' })
        return
      }
      text = result.text
    } catch (error) {
      if (!isUnknownCommandError(error)) throw error
      const legacy = await session.branchAt(row.nodeId)
      if (legacy.cancelled) {
        toast(t('omp.sessionTreeNoop'), { type: 'info' })
        return
      }
      text = legacy.text
      switchedFile = true
    }
    if (seq !== branchSeq || props.session !== session || !open.value) return
    // 当前路径已变：重载消息流（失败不阻断——面板关闭后仍可手动重进会话恢复）
    await session.reloadTranscript().catch(() => undefined)
    if (switchedFile) {
      await session.refreshState().catch(() => undefined)
      if (seq !== branchSeq || props.session !== session) return
      emit('session-switched')
    }
    if (seq !== branchSeq || props.session !== session || !open.value) return
    emit('branched', text)
    emit('update:modelValue', false)
    toast(t('omp.sessionTreeBranched'), { type: 'success' })
  } catch (error) {
    if (seq !== branchSeq || props.session !== session || !open.value) return
    toast(`${t('omp.sessionTreeBranchFailed')}${error instanceof Error ? error.message : ''}`, { type: 'error' })
  } finally {
    if (seq === branchSeq && props.session === session) branchingId.value = ''
  }
}

/** 相对时间标签（复用侧栏的 x小时前 口径），无时间戳时留空 */
function questionTime(row: QuestionRow): string {
  if (!row.timestamp) return ''
  const { key, n } = relativeTimeKey(row.timestamp / 1000)
  return t(key, { n })
}

/**
 * 复制一条问题正文到剪贴板。
 *
 * 口径与面板显示一致（displayText 之后）：剥离档位指令与技能展开的正文，
 * 粘到别的会话里才是用户当时真正问的那句话。
 */
async function copyQuestion(text: string): Promise<void> {
  const body = text.trim()
  if (!body) return
  try {
    await navigator.clipboard.writeText(body)
    toast(t('omp.copyQuestionDone'), { type: 'success' })
  } catch (error) {
    toast(`${t('omp.copyQuestionFailed')}${error instanceof Error ? error.message : ''}`, { type: 'error' })
  }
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
    // 新会话文件要进侧栏、tab 键要跟着迁：否则用户得等下次刷列表才看得见
    emit('session-switched')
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
        <p v-if="hasTree" class="qh-hint">{{ t('omp.sessionTreeHint') }}</p>
        <!-- 历史被保留窗口截断：早期提问点跳转会先加载完整会话 -->
        <p v-if="historyTruncated" class="qh-hint">{{ t('omp.historyJumpLoadHint') }}</p>
        <!-- 树加载失败：降级提示（清单仍在，跳转不受影响），不遮住列表 -->
        <p v-if="errorText" class="qh-warn" role="status">
          {{ t('omp.sessionTreeLoadFailed') }}{{ errorText }}
        </p>
        <div class="qh-list">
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
              <!-- 非当前分支：不自动切分支，跳转入口禁用并说明原因 -->
              <MyTooltip v-else-if="row.nodeId && !row.active" :content="t('omp.historyJumpOtherBranch')" placement="left">
                <button
                  type="button"
                  class="qh-jump-btn"
                  disabled
                  :aria-label="`${t('omp.historyJumpOtherBranch')}: ${row.text}`"
                >
                  <MyIcon name="ArrowUp" />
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
              <!-- 复制问题：把这一问的正文放进剪贴板（换个会话接着问同一件事时直接粘贴） -->
              <MyTooltip :content="t('omp.copyQuestion')" placement="left">
                <button
                  type="button"
                  class="qh-copy-btn"
                  :aria-label="`${t('omp.copyQuestion')}: ${row.text}`"
                  @click="copyQuestion(row.text)"
                >
                  <MyIcon name="Document" />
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
.qh-branch-btn,
.qh-copy-btn {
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
