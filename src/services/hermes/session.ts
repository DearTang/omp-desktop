/** HermesSession：把 Hermes gateway 适配成宿主已认识的 OmpSession。 */
import { OmpSession, type OmpSessionStartOptions, type StreamBehavior } from '@/services/omp/rpc-client'
import type { OmpImageContent } from '@/api/omp/types'
import { applyFrame, applySessionStats, mergeHistoryPage } from '@/services/omp/transcript'
import { attachHermesGateway, detachHermesGateway } from '@/services/omp/remote-dev'
import { HermesGatewayClient, type HermesEvent, type HermesHistoryRow, type HermesServerRequest } from './gateway-client'
import { eventToFrames, serverRequestToUi, uiResponseToHermes } from './session-adapter'

const MAX_HISTORY_PAGES = 200
const MAX_HISTORY_ROWS = 20_000
const MAX_HISTORY_ELAPSED_MS = 60_000

export interface HermesSessionStartOptions extends OmpSessionStartOptions {
  tunnelId?: string
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function historyText(row: HermesHistoryRow): string {
  if (typeof row.text === 'string' && row.text) return row.text
  if (typeof row.content === 'string') return row.content
  if (Array.isArray(row.content)) {
    return row.content.map((part) => {
      const item = record(part)
      return item?.type === 'text' ? String(item.text ?? '') : ''
    }).join('')
  }
  return ''
}

export class HermesSession extends OmpSession {
  override readonly backend = 'hermes' as const
  private client: HermesGatewayClient | null = null
  private tunnelId = ''
  private sessionId = ''
  private executionGeneration = 0
  private turn = 0
  private messageId = ''
  private requests = new Map<string, HermesServerRequest>()
  private unsubscribers: Array<() => void> = []
  private closed = false
  private externalRefresh = false
  private deltaReplays = new Map<string, Set<string>>()
  private lastCompletedTurn: number | null = null

  constructor(tabId: string, _options: { gatewayUrl?: string; tunnelId?: string } = {}) {
    // 父类的自动应答、静默应答与补拉都面向 omp RPC；Hermes 由适配器负责。
    super(tabId, { mirrored: true })
  }

  override async start(options: HermesSessionStartOptions): Promise<void> {
    if (this.started) return
    this.started = true
    this.cwd = options.cwd
    this.setRemoteIdentity(options.remoteHostId || '', options.remoteWorkspace || options.cwd)
    // 每次 start 都重新 attach：ticket 单次有效，列表探测用过的 ticket 不能复用。
    const attachment = await attachHermesGateway(options.remoteHostId)
    this.tunnelId = attachment.tunnelId
    const client = new HermesGatewayClient(attachment.wsUrl)
    this.client = client
    this.unsubscribers.push(
      client.onEvent((event) => this.onGatewayEvent(event)),
      client.onServerRequest((request) => this.onServerRequest(request)),
      client.onState((state) => {
        if (state === 'closed' && !this.closed) void this.failConnection()
      }),
    )
    try {
      await client.connect()
      if (options.resume) {
        this.sessionId = options.resume
        const resumed = await client.sessionResume(options.resume)
        this.applyResumeSnapshot(resumed)
      } else {
        const created = await client.sessionCreate({
          ...(options.cwd ? { cwd: options.cwd } : {}),
          source: 'gui',
        })
        this.sessionId = created.sessionId
      }
      this.state.status.sessionId = this.sessionId
      this.messageId = `hermes-${this.sessionId}-${++this.turn}`
      this.markReady()
      // 历史是辅助数据：拉取失败不能销毁已经连上的 gateway 会话。
      await this.loadHistory().catch((error: unknown) => {
        this.historyProgress.value = {
          ...this.historyProgress.value,
          loading: false,
          error: error instanceof Error ? error.message : String(error),
        }
      })
      this.refreshModels().catch(() => undefined)
    } catch (error) {
      await this.dispose()
      throw error
    }
  }

  private resumedPromptMethod(kind: unknown): string | null {
    switch (kind) {
      case 'approval':
      case 'clarify':
      case 'sudo':
      case 'secret':
      case 'vault.code':
      case 'vault.unlock_prompt':
        return `${kind}.request`
      default:
        return null
    }
  }

  private applyResumeSnapshot(snapshot: Record<string, unknown>): void {
    const info = record(snapshot.info) ?? snapshot
    this.executionGeneration = typeof snapshot.execution_generation === 'number' ? snapshot.execution_generation : 0
    const model = typeof info.model === 'string' ? info.model : ''
    const provider = typeof info.provider === 'string' ? info.provider : ''
    if (model) this.state.status.model = provider && !model.includes('/') ? `${provider}/${model}` : model
    if (typeof info.title === 'string' && info.title) this.state.status.sessionName = info.title
    const prompts = Array.isArray(snapshot.prompts) ? snapshot.prompts : []
    for (const raw of prompts) {
      const prompt = record(raw)
      if (!prompt || typeof prompt.prompt_id !== 'string') continue
      const method = this.resumedPromptMethod(prompt.kind)
      if (!method) continue
      this.showRequest({
        id: `${this.sessionId}:${prompt.prompt_id}`,
        method,
        params: { ...prompt, session_id: this.sessionId, execution_generation: prompt.execution_generation },
      })
    }
  }

  private onGatewayEvent(event: HermesEvent): void {
    if (!this.sessionId || this.closed) return
    const eventSession = typeof event.session_id === 'string' ? event.session_id : ''
    if (eventSession && eventSession !== this.sessionId) return
    if (event.type === 'session.info') {
      const payload = record(event.payload) ?? event
      if (Array.isArray(payload.pending) && payload.pending.length > 0) this.externalRefresh = true
      return
    }
    if (event.type === 'approval.request' || event.type === 'clarify.request') {
      const payload = record(event.payload) ?? event
      if (typeof payload.prompt_id !== 'string') return
      this.showRequest({
        id: `${this.sessionId}:${payload.prompt_id}`,
        method: event.type,
        params: { ...payload, session_id: this.sessionId },
      })
      return
    }
    const payload = record(event.payload) ?? event
    const turnId = payload.turn_id
    const trackedDelta = event.type === 'message.delta'
      && [turnId, payload.segment, payload.offset].every((value) => typeof value === 'number' && Number.isFinite(value))
    const replayKey = trackedDelta ? `${turnId}:${payload.segment}:${payload.offset}` : ''
    if (event.type === 'message.start') {
      this.deltaReplays.clear()
      this.lastCompletedTurn = null
      this.messageId = `hermes-${this.sessionId}-${++this.turn}`
    } else if (trackedDelta) {
      if (this.lastCompletedTurn !== null && Number(turnId) <= this.lastCompletedTurn) return
      const turnKey = String(turnId)
      const offsets = this.deltaReplays.get(turnKey) ?? new Set<string>()
      if (offsets.has(replayKey)) return
      offsets.add(replayKey)
      this.deltaReplays.set(turnKey, offsets)
    }
    const frames = eventToFrames(event, this.sessionId, this.messageId)
    for (const frame of frames) this.onFrame(frame)
    if (event.type === 'message.complete') {
      if (typeof turnId === 'number' && Number.isFinite(turnId)) this.lastCompletedTurn = turnId
      this.deltaReplays.clear()
      if (this.externalRefresh) {
        this.externalRefresh = false
        void this.loadHistory().catch(() => undefined)
      }
      void this.refreshState().catch(() => undefined)
    }
  }

  private showRequest(request: HermesServerRequest): void {
    this.requests.set(request.id, request)
    const ui = serverRequestToUi(request)
    if (!ui) {
      this.client?.reject(request.id)
      return
    }
    applyFrame(this.state, { type: 'extension_ui_request', ...ui, method: request.method })
  }

  private onServerRequest(request: HermesServerRequest): void {
    this.showRequest(request)
  }

  override async respondUi(requestId: string, fields: Record<string, unknown>): Promise<void> {
    const request = this.requests.get(requestId)
    if (!request) return
    const response = uiResponseToHermes(request, fields)
    if (request.method === 'approval.request' || request.method === 'clarify.request') {
      const params = request.params ?? {}
      const generation = Number(params.execution_generation ?? this.executionGeneration)
      const promptId = String(params.prompt_id ?? request.id)
      if (request.method === 'approval.request') {
        await this.client?.respondApproval(this.sessionId, generation, promptId, String(record(response)?.choice ?? 'deny'))
      } else {
        const answers = record(response)?.answers
        const answer = answers && typeof answers === 'object' ? Object.values(answers)[0] : ''
        await this.client?.respondClarify(this.sessionId, generation, promptId, String(answer ?? ''))
      }
    } else {
      this.client?.respond(request.id, response)
    }
    this.requests.delete(requestId)
    this.state.uiRequests = this.state.uiRequests.filter((item) => item.id !== requestId)
  }

  override async prompt(message: string, _behavior: StreamBehavior = 'followUp', _images?: OmpImageContent[], silent = false): Promise<void> {
    if (!this.client || !this.sessionId || this.closed) throw new Error('Hermes gateway 未连接')
    this.onUserInput?.()
    this.externalRefresh = false
    // 本地输入一旦开始，外部转录刷新必须让位，包括等待 ready 的窗口。
    this.historyGen += 1
    await this.waitForInputReady()
    this.historyGen += 1
    this.state.lastPrompt = message
    this.state.silentCommand = silent
    this.onFrame({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: message }], timestamp: Date.now() } })
    this.state.status.awaitingResponse = true
    try {
      if (message.startsWith('/')) await this.client.slashExec(this.sessionId, message)
      else await this.client.promptSubmit(this.sessionId, message)
    } catch (error) {
      this.state.status.awaitingResponse = false
      throw error
    }
  }

  override async abort(): Promise<void> {
    await this.waitForInputReady()
    this.userAborted = true
    await this.client?.interrupt(this.sessionId, this.executionGeneration)
    this.onFrame({ type: 'agent_end', isTerminal: true })
  }

  override async abortAndPrompt(message: string, images?: OmpImageContent[]): Promise<void> {
    await this.abort()
    await this.prompt(message, 'followUp', images)
  }

  override async steer(message: string, images?: OmpImageContent[]): Promise<void> {
    await this.prompt(message, 'steer', images)
  }

  override async followUp(message: string, images?: OmpImageContent[]): Promise<void> {
    await this.prompt(message, 'followUp', images)
  }

  override async loadHistory(_options: { retainAll?: boolean } = {}): Promise<void> {
    if (!this.client || !this.sessionId || this.closed) return
    const generation = ++this.historyGen
    const rows: HermesHistoryRow[] = []
    const seen = new Set<string>()
    const startedAt = Date.now()
    let cursor: string | undefined
    let pages = 0
    do {
      if (++pages > MAX_HISTORY_PAGES) throw new Error('Hermes 历史记录超过分页预算')
      if (Date.now() - startedAt > MAX_HISTORY_ELAPSED_MS) throw new Error('Hermes 历史记录加载超时')
      const page = await this.client.sessionTranscript(this.sessionId, cursor)
      rows.push(...page.rows)
      if (rows.length > MAX_HISTORY_ROWS) throw new Error('Hermes 历史记录超过条数预算')
      const next = page.next_cursor
      if (!next || seen.has(next)) break
      seen.add(next)
      cursor = next
    } while (cursor)
    if (this.closed || generation !== this.historyGen || this.state.status.streaming) return
    this.state.messages = []
    this.state.historyTurns = []
    mergeHistoryPage(this.state, rows.map((row, index) => ({
      id: `hermes-history-${row.row_id ?? row.id ?? index}`,
      role: row.role,
      content: [{ type: 'text', text: historyText(row) }],
      timestamp: row.timestamp,
    })))
    this.historyProgress.value = {
      loading: false, loaded: rows.length, total: rows.length,
      retained: this.state.messages.length, truncated: false, error: '',
    }
  }

  override async refreshState(): Promise<void> {
    if (!this.client || !this.sessionId || this.closed) return
    const state = await this.client.sessionResume(this.sessionId)
    if (this.closed) return
    this.applyResumeSnapshot(state)
  }

  override async refreshModels(): Promise<void> {
    if (!this.client || this.closed) return
    const result = await this.client.modelOptions()
    const providers = Array.isArray(result.providers) ? result.providers : []
    const models = providers.flatMap((raw) => {
      const provider = record(raw)
      if (!provider) return []
      const providerId = String(provider.id ?? '')
      const list = Array.isArray(provider.models) ? provider.models : []
      return list.map((item) => {
        const id = typeof item === 'string' ? item : String(record(item)?.id ?? '')
        return { id, provider: providerId, name: id }
      })
    })
    if (!this.closed) this.state.models = models
  }

  override async refreshCommands(): Promise<void> {
    if (!this.client || this.closed) return
    const result = await this.client.commandCatalog().catch((): Record<string, unknown> => ({}))
    if (this.closed) return
    if (Array.isArray(result.commands)) {
      this.state.commands = result.commands as typeof this.state.commands
    }
  }

  override async setModel(selector: string): Promise<void> {
    await this.client?.slashExec(this.sessionId, `/model ${selector}`)
    this.state.status.model = selector
    this.onModelSwitched?.()
  }

  override async compact(): Promise<void> {
    await this.client?.slashExec(this.sessionId, '/compact')
  }

  override async renameSession(name: string): Promise<void> {
    await this.client?.slashExec(this.sessionId, `/title ${name}`)
    this.state.status.sessionName = name
  }

  override async setTodos(): Promise<void> {
    throw new Error('Hermes 待办由 gateway 管理，桌面端当前不能改写')
  }

  override async refreshSessionStats(): Promise<void> {
    if (!this.client || !this.sessionId || this.closed) return
    applySessionStats(this.state, await this.client.sessionStats(this.sessionId))
  }

  override async switchApprovalTier(): Promise<boolean> {
    throw new Error('Hermes 审批档位由服务器配置决定，桌面端不能覆盖')
  }

  private async failConnection(): Promise<void> {
    if (this.closed || this.isDisposed) return
    this.closed = true
    for (const off of this.unsubscribers) off()
    this.unsubscribers = []
    this.releaseRuntime('Hermes gateway 连接已断开')
    this.client?.disconnect()
    const tunnelId = this.tunnelId
    this.tunnelId = ''
    if (tunnelId) await detachHermesGateway(tunnelId).catch(() => undefined)
    this.onExit?.(null)
  }

  override async dispose(): Promise<void> {
    if (this.closed || this.isDisposed) return
    this.closed = true
    for (const off of this.unsubscribers) off()
    this.unsubscribers = []
    this.releaseRuntime('Hermes 会话已关闭')
    this.client?.disconnect()
    const tunnelId = this.tunnelId
    this.tunnelId = ''
    if (tunnelId) await detachHermesGateway(tunnelId).catch(() => undefined)
  }

  /**
   * Hermes 会话没有本机 omp 进程（跑在远端 gateway 上），
   * 不能走 OmpSession 的 stopAgent——那会停一个不存在的 tab。
   */
  override async stopAndWait(): Promise<void> {
    await this.dispose()
  }
}
