/**
 * 子智能体转录的增量拉取（get_subagent_messages，字节游标）。
 *
 * 抽成 composable 的原因：这份轮询逻辑有两个消费方——后台控制台对话框
 * （SubagentPanel）与右侧详情窗口（AgentDetailPanel）。同一套 fromByte 游标、
 * reset 重建、切目标作废在途响应、running 轮询若各写一份，两处很快就会漂移
 * （一个漏了 reset 分支就会永远接着旧文件拼接）。
 *
 * 入口参数都是**稳定键**（id / 在跑 / 会话文件），不是快照对象：omp 每 150ms
 * 下发一次 progress 帧，若拿整个快照对象当 watch 源，每次帧都会重置清空转录。
 */
import { onActivated, onBeforeUnmount, onDeactivated, ref, watch, type Ref } from 'vue'
import { i18n } from '@/languages'
import type { OmpSession } from '@/services/omp/rpc-client'
import { getSessionHistoryPage } from '@/api/omp/commands'
import {
  createTranscriptState,
  enforceTextBudget,
  mergeHistoryPage,
  transcriptTextChars,
  trimOldestTurns,
  type ChatMessage,
} from '@/services/omp/transcript'

/** 运行中的转录多久续拉一次（毫秒） */
const POLL_INTERVAL_MS = 2500
const SUBAGENT_RETAIN_MESSAGES = 400
/** 子会话沿用主会话的 8 MiB 文本预算；当前轮由 enforceTextBudget 豁免。 */
const SUBAGENT_TEXT_BUDGET = 8 * 1024 * 1024

/** 仅供测试：按条数/字符裁剪子会话转录，保留运行中的当前轮。 */
export function trimSubagentMessages(messages: ChatMessage[], running: boolean): ChatMessage[] {
  const budgeted = createTranscriptState()
  budgeted.messages = messages
  trimOldestTurns(budgeted, SUBAGENT_RETAIN_MESSAGES)
  let currentStart = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') {
      currentStart = index
      break
    }
  }
  if (running && currentStart > 0) {
    // running 的最后一条 user 及其后的消息就是当前轮，无论多长都完整保留。
    const current = messages.slice(currentStart)
    const currentIds = new Set(current.map((message) => message.id))
    const previous = budgeted.messages.filter((message) => !currentIds.has(message.id))
    budgeted.messages = [...previous, ...current]
  }
  if (transcriptTextChars(budgeted) > SUBAGENT_TEXT_BUDGET) {
    enforceTextBudget(budgeted)
  }
  // 后续页的 toolResult 只通过 existingMessages 回挂：已结束轮若整体消失，
  // 下一页刚到工具结果就会静默丢失。最多保留最近一轮的 assistant 工具卡锚点，
  // 但剥掉正文/思考/图片，既不无限增长，也不让跨页结果失去归属。
  let anchorStart = -1
  for (let index = messages.length - 2; index > 0; index -= 1) {
    if (messages[index].role === 'assistant' && messages[index - 1].role === 'user') {
      anchorStart = index
      break
    }
  }
  const keptIds = new Set(budgeted.messages.map((message) => message.id))
  const anchor = messages[anchorStart]
  if (anchor?.tools.length && !keptIds.has(anchor.id)) {
    const toolAnchor: ChatMessage = {
      ...anchor,
      text: '',
      thinking: '',
      images: [],
      tools: anchor.tools.map((tool) => ({ ...tool, argsText: '', output: '', images: undefined })),
    }
    budgeted.messages.unshift(toolAnchor)
  }
  return budgeted.messages
}

/** useSubagentTranscript 的返回句柄：转录消息、加载/错误状态与手动刷新。 */
export interface SubagentTranscriptHandle {
  messages: Ref<ChatMessage[]>
  loading: Ref<boolean>
  error: Ref<string>
  reload: () => void
}

/**
 * @param session 归属会话（null = 不拉）
 * @param subagentId 目标子智能体 id；空串 = 当前没有目标（清空转录、停轮询）
 * @param sessionFile 子会话文件路径（转录的第二个定位键）
 * @param running 目标是否在跑（在跑才轮询续拉）
 */
export function useSubagentTranscript(
  session: Ref<OmpSession | null>,
  subagentId: Ref<string>,
  sessionFile: Ref<string | undefined>,
  running: Ref<boolean>,
): SubagentTranscriptHandle {
  const messages = ref<ChatMessage[]>([])
  const loading = ref(false)
  const error = ref('')
  /** fromByte 增量游标（按目标记账；转录文件可能被替换 → reset 时清空重来） */
  let fromByte = 0
  /** 已接受响应的 sessionFile：同一子代理后续页换了文件就不能继续拼接 */
  let acceptedFile = ''
  let pollTimer: ReturnType<typeof setInterval> | null = null
  /** 拉取代数：切换目标/会话后旧响应直接丢弃，不用 loading 锁堵新目标的首拉 */
  let pullSeq = 0
  /** 在途请求的代数，0 表示空闲：响应慢于轮询间隔时不重发，否则游标永远停在 0、每次都是全量 */
  let inflightSeq = 0

  function stopPolling(): void {
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  function startPolling(): void {
    stopPolling()
    pollTimer = setInterval(() => {
      if (!running.value || !subagentId.value) {
        stopPolling()
        return
      }
      if (inflightSeq !== 0) return
      void pull()
    }, POLL_INTERVAL_MS)
  }

  function clear(): void {
    pullSeq += 1
    stopPolling()
    messages.value = []
    error.value = ''
    loading.value = false
    fromByte = 0
    acceptedFile = ''
  }

  async function pull(): Promise<void> {
    const active = session.value
    const id = subagentId.value
    const seq = ++pullSeq
    if (!active || !id) return
    inflightSeq = seq
    const requestedFromByte = fromByte
    loading.value = true
    try {
      const result = await active.subagentMessages({
        subagentId: id,
        sessionFile: sessionFile.value,
        fromByte: requestedFromByte,
        existingMessages: messages.value,
      })
      // 等待期间可能换会话/换子代理，或被更新一代拉取代。
      if (seq !== pullSeq || session.value !== active || subagentId.value !== id) return
      if (!Number.isSafeInteger(result.nextByte) || result.nextByte < result.fromByte) {
        throw new Error(i18n.global.t('omp.subagentTranscriptBadNextByte'))
      }
      if (result.reset) {
        if (result.fromByte !== 0) throw new Error(i18n.global.t('omp.subagentTranscriptBadReset'))
        messages.value = []
        fromByte = 0
        acceptedFile = ''
      } else if (result.fromByte !== requestedFromByte) {
        throw new Error(i18n.global.t('omp.subagentTranscriptBadFromByte'))
      }
      if (acceptedFile && result.sessionFile && result.sessionFile !== acceptedFile) {
        throw new Error(i18n.global.t('omp.subagentTranscriptFileChanged'))
      }
      if (result.sessionFile) acceptedFile = result.sessionFile

      const seenIds = new Set(messages.value.map((message) => message.id))
      for (const message of result.messages) {
        if (seenIds.has(message.id)) continue
        seenIds.add(message.id)
        messages.value.push(message)
      }
      messages.value = trimSubagentMessages(messages.value, running.value)
      // nextByte 是服务端确认的真实字节游标，不能用 `|| fromByte` 把 0 吞掉。
      fromByte = result.nextByte
      error.value = ''
    } catch (cause) {
      if (seq !== pullSeq || session.value !== active || subagentId.value !== id) return
      error.value = cause instanceof Error ? cause.message : String(cause)
    } finally {
      if (inflightSeq === seq) inflightSeq = 0
      // 只有最新一代拉取才收 loading（旧代数晚归不应清掉新目标的状态）
      if (seq === pullSeq) loading.value = false
    }
  }

  // 换了目标（切换子代理 / 面板关闭）或换了会话即清态重拉：
  // 两条目标的转录不是同一份文件，会话换了更是连子代理 id 域都不同。
  // immediate：详情面板挂载时目标已就位，等不到「变化」也必须拉第一次。
  // flush:'sync'：连点两条时每次都真的发请求，旧请求由代数校验丢弃——
  //   延迟到下一 tick 合并的话，前一条根本不会发，被丢弃路径也就无人验证。
  watch(
    [session, subagentId],
    ([, id]) => {
      clear()
      if (!id) return
      void pull()
      if (running.value) startPolling()
    },
    { immediate: true, flush: 'sync' },
  )

  // 进入 running 开始轮询；翻到终态时最后补拉一次并停轮询
  watch(running, (isRunning, wasRunning) => {
    if (isRunning && !wasRunning) startPolling()
    else if (wasRunning && !isRunning) {
      void pull()
      stopPolling()
    }
  })

  onBeforeUnmount(() => {
    pullSeq += 1
    stopPolling()
  })

  // 工作台路由在 keep-alive 里：切到设置页时组件不卸载，只有 deactivated。
  // 少了这对钩子，用户看不到面板时仍每 2.5s 打一次 RPC。
  // 首次挂载时 onActivated 也会触发，而上面 watch 的 immediate 已经拉过第一页，
  // 这里必须跳过——否则每次挂载都白发一次请求（前一代响应还会被代数校验丢弃）。
  let activatedOnce = false
  onDeactivated(() => {
    pullSeq += 1
    stopPolling()
  })
  onActivated(() => {
    if (!activatedOnce) {
      activatedOnce = true
      return
    }
    // 回来时补一次增量，然后按运行状态恢复轮询（失活期间可能已经跑完）
    if (!subagentId.value) return
    void pull()
    if (running.value) startPolling()
  })

  function reload(): void {
    if (inflightSeq !== 0) return
    void pull()
  }

  return { messages, loading, error, reload }
}

/**
 * 工作流子智能体转录：插件把子会话落盘后，按 sessionFile 走 Rust 会话尾页
 * 读本地 jsonl（omp RPC 的 get_subagent_messages 只认注册表内的子会话，不认它）。
 * 运行中每 2.5s 重读尾页；终态补拉一次并停轮询。
 */
export function useWorkflowTranscript(sessionFile: Ref<string | undefined>, running: Ref<boolean>) {
  const messages = ref<ChatMessage[]>([])
  const loading = ref(false)
  const error = ref('')
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let pullSeq = 0

  function stopPolling(): void {
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  function startPolling(): void {
    stopPolling()
    pollTimer = setInterval(() => {
      if (running.value && sessionFile.value) void pull()
      else stopPolling()
    }, POLL_INTERVAL_MS)
  }

  function clear(): void {
    pullSeq += 1
    stopPolling()
    messages.value = []
    error.value = ''
    loading.value = false
  }

  async function pull(): Promise<void> {
    const file = sessionFile.value
    const seq = ++pullSeq
    if (!file) return
    loading.value = true
    try {
      const page = await getSessionHistoryPage(file)
      if (seq !== pullSeq || sessionFile.value !== file) return
      const scratch = createTranscriptState()
      mergeHistoryPage(scratch, page.messages)
      messages.value = trimSubagentMessages(scratch.messages, running.value)
      error.value = ''
    } catch (cause) {
      if (seq !== pullSeq || sessionFile.value !== file) return
      error.value = cause instanceof Error ? cause.message : String(cause)
    } finally {
      if (seq === pullSeq) loading.value = false
    }
  }

  watch(
    sessionFile,
    (file) => {
      clear()
      if (!file) return
      void pull()
      if (running.value) startPolling()
    },
    { immediate: true, flush: 'sync' },
  )

  watch(running, (isRunning, wasRunning) => {
    if (isRunning && !wasRunning) startPolling()
    else if (wasRunning && !isRunning) {
      if (sessionFile.value) void pull()
      stopPolling()
    }
  })

  onBeforeUnmount(() => {
    pullSeq += 1
    stopPolling()
  })

  let activatedOnce = false
  onDeactivated(() => {
    pullSeq += 1
    stopPolling()
  })
  onActivated(() => {
    if (!activatedOnce) {
      activatedOnce = true
      return
    }
    if (!sessionFile.value) return
    void pull()
    if (running.value) startPolling()
  })

  return { messages, loading, error, reload: pull }
}
