<script setup lang="ts">
/**
 * 侧问面板（omp RPC btw / btw_cancel / get_btw_history + btw_delta / btw_record 帧）。
 *
 * 侧问的意义是**主回合不中断**：主会话继续跑它的工具链，这里另起一条短对话问问题，
 * 回答不进入主转录、也不成为主会话的上下文。
 *
 * 两种宿主：`embedded=false` 时是右侧停靠面板（带左沿拖拽条、宽度落盘；
 * 该形态 v1.47.0 起不再挂载，分支保留备用）；
 * `embedded=true` 时嵌进居中对话框（宽度由对话框决定，拖拽条与固定宽度都撤掉）。
 * v1.47.0 起侧问一律以对话框形态出现（`embedded=true`）：它是**写操作**
 * （往会话发消息），放进只读的右侧详情窗口不合适。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon, MyResultState, MyTextArea, MyTooltip, toast, isImeKeyEvent } from '@/components/MyUI'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import MessageRow from './MessageRow.vue'
import { clipboardFilePaths, pickFiles } from '@/api/omp/commands'
import type { OmpSession } from '@/services/omp/rpc-client'
import { stripBtwInject, type BtwRecordView, type ChatMessage } from '@/services/omp/transcript'

const props = withDefaults(
  defineProps<{ session: OmpSession | null; modelValue: boolean; embedded?: boolean }>(),
  { embedded: false },
)
const emit = defineEmits<{ 'update:modelValue': [open: boolean] }>()
const { t } = useLocale()
const settings = useOmpSettingsStore()

const open = computed(() => props.modelValue)
const records = computed<BtwRecordView[]>(() => props.session?.state.btw ?? [])

/** 当前追问的目标话题（空串 = 新话题） */
const activeId = ref('')
const draft = ref('')
const sending = ref(false)
const listRef = ref<HTMLElement | null>(null)
/** 待提问的附件路径（粘贴 / 选择）：图片也走这里——omp RPC btw 只收 question 文本，没有多模态 images 字段 */
const attachments = ref<string[]>([])
/** 本次提问是否让 omp 起草可注入主会话的指令（btw.inject） */
const injectDraft = ref(false)
/** 正在发送注入指令的话题 id（防重复点击） */
const injectingId = ref('')

/** 面板打开时补拉历史：会话恢复后 state.btw 是空的 */
watch(open, (visible) => {
  if (!visible) return
  const session = props.session
  if (session) void session.btwHistory().catch(() => undefined)
})

// 会话切换：清掉追问目标与草稿（话题 id 属于上一个会话，继续沿用会发给错误的会话），
// 并重拉新会话的历史——面板可能一直开着（TranscriptPane 不按会话重建），不重拉就是空列表。
// 附件一并清掉：那是给上一个会话准备的文件，留着会随新会话的提问一起发出去。
watch(
  () => props.session,
  (next) => {
    activeId.value = ''
    draft.value = ''
    attachments.value = []
    if (props.modelValue && next) void next.btwHistory().catch(() => undefined)
  },
)

/** 取话题最新一轮的状态（有追问时看末条追问，否则看首轮） */
function latestStatus(record: BtwRecordView): BtwRecordView['status'] {
  return record.followUps[record.followUps.length - 1]?.status ?? record.status
}

/** 有任一话题仍在运行时禁用新提问（omp 一次只跑一个侧问，避免请求被拒） */
const busy = computed(() => records.value.some((record) => latestStatus(record) === 'running'))

/**
 * 侧问记录 → 与主转录同构的消息序列（问题 user / 回答 assistant）。
 *
 * 复用 MessageRow 渲染而不是自绘问答块：侧问与主会话是同一批问答，观感分裂
 * 会让「哪句是问、哪句是答」要重新学一遍；主转录里养成的位置直觉
 * （问在左上有竖线、答在下方纯文本流）在这里直接成立。
 *
 * 追问轮次按序展开成独立的消息对：MessageRow 只认单条消息，把多轮塞进一条
 * assistant 会丢掉「哪一问答哪一问」的对应关系。
 */
const btwMessages = computed<ChatMessage[]>(() => {
  const out: ChatMessage[] = []
  for (const record of records.value) {
    const q = (id: string, text: string): ChatMessage => ({
      id,
      role: 'user',
      text,
      thinking: '',
      tools: [],
      streaming: false,
      timestamp: record.createdAt,
    })
    const hasFollowUps = record.followUps.length > 0
    out.push(q(`${record.id}:q`, record.question))
    // 首轮是最新轮且已抽出可注入卡片时，剥离正文里的 <inject> 块避免重复与裸露标签
    const firstText = !hasFollowUps && record.inject ? stripBtwInject(record.answer) : record.answer
    // status=running 且无文本、或整条回复只有 <inject> 块（由下方卡片承载）时不出空壳
    if (firstText || (record.status !== 'running' && !(!hasFollowUps && record.inject))) {
      out.push({
        id: `${record.id}:a`,
        role: 'assistant',
        text: firstText,
        thinking: '',
        tools: [],
        streaming: record.status === 'running',
        timestamp: record.updatedAt,
      })
    }
    for (const [index, turn] of record.followUps.entries()) {
      out.push(q(`${record.id}:f${index}:q`, turn.question))
      const isLast = index === record.followUps.length - 1
      const turnText = isLast && record.inject ? stripBtwInject(turn.answer) : turn.answer
      if (turnText) {
        out.push({
          id: `${record.id}:f${index}:a`,
          role: 'assistant',
          text: turnText,
          thinking: '',
          tools: [],
          streaming: turn.status === 'running',
          timestamp: record.updatedAt,
        })
      }
    }
  }
  return out
})

/** 新内容到达时保持贴底：侧问答案通常较长，用户想跟到最后一行 */
watch(
  () => records.value.map((record) => record.answer.length + record.followUps.length).join(','),
  async () => {
    await nextTick()
    const el = listRef.value
    if (el) el.scrollTop = el.scrollHeight
  },
)

function statusLabel(status: BtwRecordView['status']): string {
  const key = `omp.btwStatus${status.charAt(0).toUpperCase()}${status.slice(1)}`
  return t(key)
}

/** 追问某话题：把输入框切到该话题（再发送即成为该话题的追问） */
function replyTo(recordId: string): void {
  activeId.value = activeId.value === recordId ? '' : recordId
}

async function send(): Promise<void> {
  const session = props.session
  const body = draft.value.trim()
  if (!session || !body || sending.value || busy.value) return
  sending.value = true
  try {
    // 附件清单与主输入栏同格式（buildMessage 的附件段）：omp 按路径读取
    const question = attachments.value.length
      ? `${body}\n\n${t('omp.attachLabel')}\n${attachments.value.map((path) => `- ${path}`).join('\n')}`
      : body
    await session.btw(question, activeId.value || undefined, injectDraft.value || undefined)
    draft.value = ''
    attachments.value = []
    // 提问后立刻补一次历史：btw_record 首帧带来的问题文本要先显示出来
    await session.btwHistory().catch(() => undefined)
  } catch (error) {
    toast(`${t('omp.btwFailed')}${error instanceof Error ? error.message : String(error)}`, { type: 'error' })
  } finally {
    sending.value = false
  }
}

/**
 * 粘贴附件：资源管理器复制/剪切的文件走系统剪贴板（CF_HDROP），与主输入栏
 * `handlePaste` 同一口径（WebView2 的 `File.path` 恒为 null）。
 *
 * 带文本一律不接管：Word/Excel/浏览器复制会图文并存，劫持成附件不是用户要的粘贴。
 * 图片不单独走多模态——omp RPC btw 只收 question 文本，没有 images 字段，
 * 只能按路径给，让模型自己读文件（与附件同一通道）。
 */
async function onPaste(event: ClipboardEvent): Promise<void> {
  const data = event.clipboardData
  if (!data) return
  if (data.getData('text/plain')) return
  if (!Array.from(data.items ?? []).some((item) => item.kind === 'file')) return
  // 必须在第一个 await 之前：paste 的默认行为在处理器同步返回后就执行了
  event.preventDefault()
  const added = addAttachmentPaths(await clipboardFilePaths())
  if (added > 0) toast(t('omp.attachmentsAdded', { n: added }), { type: 'success' })
}

/** 对话框选文件（图片一并收入：这里没有压缩通道，路径即内容） */
async function attach(): Promise<void> {
  const added = addAttachmentPaths(await pickFiles(t('omp.attachFiles')))
  if (added > 0) toast(t('omp.attachmentsAdded', { n: added }), { type: 'success' })
}

/** 按路径去重加入附件，返回实际新增数量（口径同主输入栏 addAttachmentPaths） */
function addAttachmentPaths(paths: string[]): number {
  let added = 0
  for (const raw of paths) {
    const path = raw.trim()
    if (!path || attachments.value.includes(path)) continue
    attachments.value.push(path)
    added += 1
  }
  return added
}

function removeAttachment(index: number): void {
  attachments.value.splice(index, 1)
}

/** 附件芯片上的文件名（悬停给全路径） */
function attachmentName(path: string): string {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] || path
}

/**
 * 回车发送、Shift+Enter 换行；必须放过输入法组字中的回车。
 * 中日韩输入法用回车**选词**，此时 keydown 也会冒泡到组件；不加这道守卫会在候选
 * 阶段就把半成品问题发出去（判据统一走 myui 的 isImeKeyEvent：isComposing 与
 * keyCode 229 两个信号互补，仓库其他输入框同此处理）。
 */
function onDraftKeydown(event: KeyboardEvent): void {
  if (isImeKeyEvent(event)) return
  if (event.shiftKey) return
  event.preventDefault()
  void send()
}

/** 把侧问回答里的可注入指令发给主会话（omp 的 btw inject 语义：steering 消息） */
async function injectToMain(record: BtwRecordView): Promise<void> {
  const session = props.session
  const text = record.inject?.trim()
  if (!session || !text || injectingId.value) return
  injectingId.value = record.id
  try {
    await session.steer(text)
    toast(t('omp.btwInjected'), { type: 'success' })
  } catch (error) {
    toast(`${t('omp.btwInjectFailed')}${error instanceof Error ? error.message : String(error)}`, { type: 'error' })
  } finally {
    injectingId.value = ''
  }
}

async function cancel(recordId?: string): Promise<void> {
  const session = props.session
  if (!session) return
  try {
    const cancelled = await session.btwCancel(recordId)
    if (!cancelled) toast(t('omp.btwCancelNoop'), { type: 'info' })
    await session.btwHistory().catch(() => undefined)
  } catch (error) {
    toast(`${t('omp.btwCancelFailed')}${error instanceof Error ? error.message : String(error)}`, { type: 'error' })
  }
}

/* ---------- 拖拽左沿调整宽度（与 TerminalDock 的调高同构） ---------- */

/** 宽度上下限：低于 320 消息读不下，高于 720 主转录被挤没 */
const BTW_MIN_WIDTH = 320
const BTW_MAX_WIDTH = 720

const resizing = ref(false)
/** 拖拽中的解绑函数：重入前先解掉上一次，避免两套监听同时改宽度 */
let stopResize: (() => void) | null = null

function startResize(event: MouseEvent): void {
  stopResize?.()
  const startX = event.clientX
  const startWidth = settings.btwPanelWidth
  resizing.value = true

  const onMove = (moveEvent: MouseEvent): void => {
    // 面板在右侧：向左拖（clientX 变小）应变宽，所以取反
    const next = startWidth + (startX - moveEvent.clientX)
    settings.btwPanelWidth = Math.min(BTW_MAX_WIDTH, Math.max(BTW_MIN_WIDTH, next))
  }
  const onUp = (): void => {
    resizing.value = false
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    stopResize = null
  }

  stopResize = onUp
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
  // 指针在窗口外松开时 mouseup 会丢，blur 兜底解绑
  window.addEventListener('blur', onUp, { once: true })
}

onBeforeUnmount(() => {
  stopResize?.()
  stopResize = null
})
</script>

<template>
  <section
    v-if="open"
    class="btw-panel"
    :class="{ resizing, 'is-dialog': embedded }"
    :style="embedded ? undefined : { width: `${settings.btwPanelWidth}px` }"
    :aria-busy="sending"
  >
    <!-- 左沿拖拽条：role=separator + 键盘可调（与终端面板的调高同构）。
         嵌入对话框时宽度由对话框决定，拖拽条没有意义且会拖出对话框边界。 -->
    <div
      v-if="!embedded"
      class="btw-resizer"
      role="separator"
      aria-orientation="vertical"
      :aria-label="t('omp.btwResize')"
      :aria-valuenow="settings.btwPanelWidth"
      :aria-valuemin="BTW_MIN_WIDTH"
      :aria-valuemax="BTW_MAX_WIDTH"
      tabindex="0"
      @mousedown.prevent="startResize"
      @keydown.left.prevent="settings.btwPanelWidth = Math.min(BTW_MAX_WIDTH, settings.btwPanelWidth + 24)"
      @keydown.right.prevent="settings.btwPanelWidth = Math.max(BTW_MIN_WIDTH, settings.btwPanelWidth - 24)"
    />
    <div class="btw-inner">
      <!-- 嵌入对话框时标题与关闭按钮由 MyDialog 提供，这里再画一遍就是双层标题框 -->
      <div v-if="!embedded" class="btw-head">
        <MyIcon name="ChatDotRound" />
        <span class="btw-title">{{ t('omp.btwTitle') }}</span>
        <span class="btw-flex" />
        <button type="button" class="btw-close" :aria-label="t('common.close')" @click="emit('update:modelValue', false)">
          <MyIcon name="Close" />
        </button>
      </div>
      <p class="btw-hint">{{ t('omp.btwHint') }}</p>

      <div ref="listRef" class="btw-list">
        <MyResultState v-if="records.length === 0" type="empty" :title="t('omp.btwEmpty')" description="" compact />
        <!-- 问答本体走 MessageRow：与主转录同一套观感（问 = 左竖线引导块，答 = 纯文本流），
             不必在两处各维护一份问答排版。plan-annotatable 不传：侧问没有待确认语义，
             计划徽标与批注区都不该出现。 -->
        <div v-for="record in records" :key="record.id" class="btw-record">
          <div class="btw-thread">
            <MessageRow
              v-for="message in btwMessages.filter((item) => item.id.startsWith(`${record.id}:`))"
              :key="message.id"
              :message="message"
              :summary="null"
              :busy="latestStatus(record) === 'running'"
              :pending-plan-id="null"
              hide-plan-card
              :remote-session="Boolean(props.session?.mirrored)"
            />
          </div>
          <div class="btw-meta">
            <span class="btw-status">{{ statusLabel(latestStatus(record)) }}</span>
            <span class="btw-flex" />
            <MyButton v-if="latestStatus(record) === 'running'" size="small" variant="secondary" outline @click="cancel(record.id)">
              {{ t('common.cancel') }}
            </MyButton>
            <MyButton v-else size="small" variant="secondary" outline @click="replyTo(record.id)">
              {{ activeId === record.id ? t('omp.btwReplyActive') : t('omp.btwReply') }}
            </MyButton>
          </div>
          <div v-if="record.error" class="btw-error">{{ record.error }}</div>
          <!-- 可注入指令：omp 从回答里解析出的 steering prompt，一键交给主会话 -->
          <div v-if="record.inject" class="btw-inject">
            <div class="btw-inject-head">
              <span class="btw-inject-title">{{ t('omp.btwInjectTitle') }}</span>
              <MyButton
                size="small"
                variant="secondary"
                outline
                :loading="injectingId === record.id"
                @click="injectToMain(record)"
              >
                {{ t('omp.btwInject') }}
              </MyButton>
            </div>
            <div class="btw-inject-text">{{ record.inject }}</div>
          </div>
        </div>
      </div>

      <div class="btw-compose">
        <div v-if="activeId" class="btw-target">
          <span>{{ t('omp.btwReplyingTo') }}</span>
          <button type="button" class="btw-target-clear" @click="activeId = ''">{{ t('omp.btwNewTopic') }}</button>
        </div>
        <!-- 输入面：多行 textarea 与发送键收进同一块操作面（无底输入框 + 底部操作条），
             与主输入卡同语言；此前 textarea 自带描边底色、按钮裸拼在右侧，看不来是两块。 -->
        <div class="btw-input-shell">
          <!-- 多行自适应：侧问常要写几行上下文，单行输入框写不下也看不清。
               MyTextArea 的自适应走 autosize（不是 rows/maxRows 两个独立 prop）。 -->
          <MyTextArea
            v-model="draft"
            class="btw-textarea"
            :autosize="{ minRows: 2, maxRows: 6 }"
            :placeholder="busy ? t('omp.btwBusyPlaceholder') : t('omp.btwPlaceholder')"
            :disabled="busy"
            @keydown.enter="onDraftKeydown"
            @paste="onPaste"
          />
          <!-- 附件芯片：可逐条删（误粘的文件要能撤） -->
          <div v-if="attachments.length" class="btw-attachments">
            <span v-for="(path, index) in attachments" :key="path" class="btw-attach-chip" :title="path">
              <MyIcon name="Document" :size="12" decorative />
              <span class="btw-attach-name">{{ attachmentName(path) }}</span>
              <button type="button" class="btw-attach-remove" :aria-label="`${t('omp.attachmentRemove')}: ${attachmentName(path)}`" @click="removeAttachment(index)">
                <MyIcon name="Close" :size="11" decorative />
              </button>
            </span>
          </div>
          <div class="btw-compose-bar">
            <MyTooltip :content="t('omp.attachFiles')" placement="top">
              <button type="button" class="btw-attach-btn" :disabled="busy || sending" :aria-label="t('omp.attachFiles')" @click="attach">
                <MyIcon name="Plus" :size="13" decorative />
              </button>
            </MyTooltip>
            <!-- 本次提问起草可注入主会话的指令（omp btw.inject，19.4.3+）：与附件键同一操作行 -->
            <label class="btw-inject-toggle">
              <input v-model="injectDraft" type="checkbox" :disabled="busy || sending" />
              <span>{{ t('omp.btwInjectDraft') }}</span>
            </label>
            <span class="btw-flex" />
            <MyButton
              class="btw-send-btn"
              size="small"
              variant="primary"
              :disabled="!draft.trim() || busy || sending"
              :loading="sending"
              @click="send"
            >
              {{ t('omp.btwSend') }}
            </MyButton>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
/* 右侧停靠面板：与消息流并排（主转录不被遮住，这是侧问的用途决定的）。
   背景走「弹窗不透明度」玻璃 token（弹层族），不再用 --bg-surface 实底——
   面板叠在消息流/壁纸之上，属于弹窗族应统一吃弹窗滑杆（2026-10-15）。 */
.btw-panel {
  position: relative;
  display: flex;
  flex-direction: row;
  flex-shrink: 0;
  height: 100%;
  min-height: 0;
  border-left: 1px solid var(--border-base);
  background: var(--glass-bg-popup);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
}

/* 嵌入对话框：宽度由对话框决定，铺满即可；高度由外层容器给。
   边框/背景/毛玻璃一律撤掉——那是「停靠面板与消息流并排」时才需要的分隔，
   留在对话框内会变成套在内容外面的第二个框。 */
.btw-panel.is-dialog {
  position: static;
  width: 100%;
  height: 100%;
  min-height: 0;
  border: none;
  background: transparent;
  backdrop-filter: none;
}

/* 拖拽条：贴在面板左沿，命中区比视觉宽（视觉 1px 细线，命中 6px） */
.btw-resizer {
  position: absolute;
  left: -3px;
  top: 0;
  bottom: 0;
  width: 6px;
  cursor: col-resize;
  z-index: 2;
  background: transparent;

  &:hover,
  &:focus-visible {
    background: color-mix(in oklab, var(--accent) 40%, transparent);
  }
}

.btw-panel.resizing {
  user-select: none;
}

.btw-inner {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  flex: 1;
  min-width: 0;
  min-height: 0;
  padding: $space-3;
}

/* 对话框 body 自带内边距，这里再叠一层会让内容缩进过深。
   只撤左右：上下由对话框标题与 body 边距提供。 */
.btw-panel.is-dialog .btw-inner {
  padding: 0;
}

.btw-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.btw-title {
  flex: 0 0 auto;
}

.btw-flex {
  flex: 1;
}

.btw-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;

  &:hover {
    background: var(--surface-translucent-hover);
    color: var(--text-primary);
  }
}

.btw-hint {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-tertiary);
}

.btw-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.btw-record {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

/* 问答本体容器：与主转录同构（gap 同 $space-4），但侧问面板本身行距更紧，
   这里收到 $space-2——同一批消息在窄一截的面板里，$space-4 会显得散。 */
.btw-thread {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.btw-meta {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.btw-status {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.btw-error {
  font-size: $fs-xs;
  color: var(--danger);
  overflow-wrap: anywhere;
}

/* 可注入指令卡片：与输入面同语言的内嵌描边块 */
.btw-inject {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--surface-translucent);
}

.btw-inject-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-2;
}

.btw-inject-title {
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.btw-inject-text {
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.btw-inject-toggle {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  min-width: 0;
  font-size: $fs-xs;
  line-height: 1.4;
  color: var(--text-tertiary);
  cursor: pointer;
  user-select: none;

  input {
    margin: 0;
    flex-shrink: 0;
    accent-color: var(--accent);
  }
}

/* 输入面：textarea 与发送键收进同一块操作面。内嵌描边框（与主输入卡的输入层
   同语言），textarea 无底色融进面板玻璃；操作条贴在输入层底部。 */
.btw-compose {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  flex-shrink: 0;
}

.btw-input-shell {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--surface-translucent);

  &:focus-within {
    border-color: var(--accent);
  }
}

/* MyInput scoped class 坑：class 经两层透传落到 .el-textarea 上不带 data-v，
   在 .btw-textarea 上写 :deep 编译成 `.btw-textarea[data-v-x] …` 永不命中
   （输入框自带 EP 的 inset 描边，于是外框 + 内框 = 双层框）。改为从带 scope
   的包裹层往下穿透。 */
.btw-input-shell :deep(textarea.my-textarea) {
  padding: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  color: var(--text-primary);
  font-family: inherit;
  font-size: $fs-sm;
  line-height: 1.6;
  resize: none;
}

.btw-input-shell :deep(textarea.my-textarea:hover),
.btw-input-shell :deep(textarea.my-textarea:focus) {
  box-shadow: none;
}

.btw-input-shell :deep(textarea.my-textarea::placeholder) {
  color: var(--text-tertiary);
}

.btw-input-shell :deep(textarea.my-textarea:focus-visible) {
  outline: none;
}

.btw-compose-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: $space-2;
}

.btw-send-btn {
  flex-shrink: 0;
}

/* 附件芯片：与主输入栏的附件行同语言（文档图标 + 文件名 + 删除） */
.btw-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: $space-1;
}

.btw-attach-chip {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  max-width: 100%;
  padding: 2px $space-1;
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: $fs-xs;
}

.btw-attach-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.btw-attach-remove {
  display: inline-flex;
  align-items: center;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-disabled);
  cursor: pointer;

  &:hover {
    color: var(--danger);
  }
}

/* 添加附件：与起草勾选、发送键同一操作条，贴左端（发送键贴右） */
.btw-attach-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 22px;
  height: 22px;

  padding: 0;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;

  &:hover {
    color: var(--accent);
  }

  &:disabled {
    color: var(--text-disabled);
    cursor: not-allowed;
  }
}

.btw-target {
  display: flex;
  align-items: center;
  gap: $space-2;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.btw-target-clear {
  border: none;
  background: transparent;
  padding: 0;
  color: var(--accent);
  cursor: pointer;
  font-size: $fs-xs;
}
</style>

