/** Hermes gateway 最小客户端。Rust 回环代理持有 ticket，并负责每次重连。 */
export interface HermesSessionSummary {
  id: string
  session_id?: string
  title?: string
  cwd?: string
  workspace?: string
  source?: string
  last_active_at?: number
}

export interface HermesHistoryRow {
  id?: string | number
  row_id?: number
  role?: string
  text?: string | null
  content?: unknown
  timestamp?: number | string
  row_kind?: string
}

export interface HermesTranscriptPage {
  rows: HermesHistoryRow[]
  next_cursor?: string | null
  reset?: boolean
}

export type HermesEvent = {
  type: string
  session_id?: string
  [key: string]: unknown
}

export interface HermesServerRequest {
  id: string
  method: string
  params?: Record<string, unknown>
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const REQUEST_TIMEOUT_MS = 30_000
const MAX_SESSION_LIST_PAGES = 50
const MAX_SESSION_LIST_ROWS = 5_000

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export class HermesGatewayClient {
  private socket: WebSocket | null = null
  private abortConnect: ((error: Error) => void) | null = null
  private readyTimer: ReturnType<typeof setTimeout> | null = null
  private readyAbort: ((error: Error) => void) | null = null
  private pending = new Map<string, Pending>()
  private listeners = new Set<(event: HermesEvent) => void>()
  private requestListeners = new Set<(request: HermesServerRequest) => void>()
  private stateListeners = new Set<(state: 'connecting' | 'open' | 'closed') => void>()
  private nextId = 0
  private heartbeat: ReturnType<typeof setInterval> | null = null

  private readonly url: string

  constructor(url: string) {
    this.url = url
  }

  get connected(): boolean { return this.socket?.readyState === WebSocket.OPEN }

  onEvent(listener: (event: HermesEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onServerRequest(listener: (request: HermesServerRequest) => void): () => void {
    this.requestListeners.add(listener)
    return () => this.requestListeners.delete(listener)
  }

  onState(listener: (state: 'connecting' | 'open' | 'closed') => void): () => void {
    this.stateListeners.add(listener)
    return () => this.stateListeners.delete(listener)
  }

  async connect(): Promise<void> {
    if (this.connected) return
    const socket = new WebSocket(this.url, 'hermes-gateway-v1')
    this.socket = socket
    this.setState('connecting')
    const { promise, resolve, reject } = deferred<void>()
    this.abortConnect = reject
    const ready = deferred<void>()
    this.readyAbort = ready.reject
    void promise.catch(() => undefined)
    void ready.promise.catch(() => undefined)
    const timer = setTimeout(() => {
      socket.close()
      reject(new Error('Hermes gateway 连接超时'))
    }, REQUEST_TIMEOUT_MS)
    socket.onopen = () => {
      clearTimeout(timer)
      if (this.socket !== socket) return
      this.setState('open')
      this.abortConnect = null
      resolve()
    }
    socket.onerror = () => {
      clearTimeout(timer)
      if (this.socket === socket) {
        this.abortConnect = null
        reject(new Error('Hermes gateway 连接失败'))
      }
    }
    socket.onclose = () => {
      clearTimeout(timer)
      if (this.socket !== socket) return
      this.socket = null
      ready.resolve()
      this.readyAbort = null
      this.abortConnect?.(new Error('Hermes gateway 连接已断开'))
      this.abortConnect = null
      if (this.readyTimer !== null) clearTimeout(this.readyTimer)
      this.readyTimer = null
      if (this.heartbeat) clearInterval(this.heartbeat)
      this.heartbeat = null
      this.setState('closed')
      this.failAll(new Error('Hermes gateway 连接已断开'))
    }
    socket.onmessage = (message) => {
      if (this.socket !== socket) return
      this.handleMessage(message.data)
      const frame = record(parseJson(message.data))
      if (frame?.method === 'event' && record(frame.params)?.type === 'gateway.ready') {
        ready.resolve()
        if (this.readyTimer) clearTimeout(this.readyTimer)
      }
    }
    await promise
    if (this.socket !== socket) throw new Error('Hermes gateway 已断开')
    // 等 gateway.ready；超时只防止服务端静默，不掩盖真正的连接失败。
    await Promise.race([ready.promise, new Promise<void>((done) => {
      this.readyTimer = setTimeout(done, 5_000)
    })])
    if (this.readyTimer !== null) clearTimeout(this.readyTimer)
    this.readyTimer = null
    this.readyAbort = null
    if (this.socket !== socket) throw new Error('Hermes gateway 已断开')
    await this.request('runtime.describe', {}).catch(() => undefined)
    if (this.socket !== socket) throw new Error('Hermes gateway 已断开')
    await this.request('client.capabilities', { server_requests: true }).catch(() => undefined)
    if (this.socket !== socket) throw new Error('Hermes gateway 已断开')
    this.heartbeat = setInterval(() => { void this.request('gateway.ping', {}).catch(() => undefined) }, 15_000)
  }

  disconnect(): void {
    const socket = this.socket
    this.socket = null
    this.abortConnect?.(new Error('Hermes gateway 已断开'))
    this.abortConnect = null
    if (this.readyTimer !== null) clearTimeout(this.readyTimer)
    this.readyTimer = null
    this.readyAbort?.(new Error('Hermes gateway 连接已断开'))
    this.readyAbort = null
    if (socket) socket.onopen = socket.onerror = socket.onclose = socket.onmessage = null
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = null
    socket?.close()
    this.failAll(new Error('Hermes gateway 已断开'))
    this.setState('closed')
  }

  async sessionCreate(options: Record<string, unknown> = {}): Promise<{ sessionId: string; [key: string]: unknown }> {
    const result = await this.request('session.create', { request_id: `hermes-${Date.now()}-${++this.nextId}`, ...options })
    if (!result || typeof result !== 'object') throw new Error('Hermes session.create 未返回会话')
    const value = result as Record<string, unknown>
    const id = value.sessionId ?? value.session_id ?? value.id
    if (typeof id !== 'string' || !id) throw new Error('Hermes session.create 未返回 sessionId')
    return { sessionId: id, ...value }
  }

  async sessionList(workspace?: string): Promise<HermesSessionSummary[]> {
    const rows: HermesSessionSummary[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      if (++pages > MAX_SESSION_LIST_PAGES) throw new Error('Hermes 会话列表超过分页预算')
      const result = await this.request('session.list', {
        ...(workspace ? { workspace } : {}), picker: true, scope: 'stored', limit: 100,
        ...(cursor ? { cursor } : {}),
      })
      const value = record(result)
      const sessions = Array.isArray(result) ? result : value?.sessions
      if (Array.isArray(sessions)) {
        rows.push(...sessions.flatMap((item) => {
          const row = record(item)
          if (!row) return []
          const id = row.id ?? row.session_id
          return typeof id === 'string' ? [{ ...row, id } as HermesSessionSummary] : []
        }))
      }
      if (rows.length > MAX_SESSION_LIST_ROWS) throw new Error('Hermes 会话列表超过条数预算')
      cursor = typeof value?.next_cursor === 'string' && value.next_cursor ? value.next_cursor : undefined
    } while (cursor)
    return rows
  }

  async sessionResume(sessionId: string): Promise<Record<string, unknown>> {
    const result = await this.request('session.resume', { session_id: sessionId })
    return result && typeof result === 'object' ? result as Record<string, unknown> : {}
  }

  async sessionTranscript(sessionId: string, cursor?: string, limit = 100): Promise<HermesTranscriptPage> {
    const result = await this.request('session.transcript', {
      session_id: sessionId, ...(cursor ? { cursor } : {}), limit, order: 'oldest',
    })
    const value = record(result) ?? {}
    return {
      rows: Array.isArray(value.rows) ? value.rows as HermesHistoryRow[] : [],
      next_cursor: typeof value.next_cursor === 'string' ? value.next_cursor : null,
      reset: value.reset === true,
    }
  }

  async sessionHistory(sessionId: string): Promise<HermesHistoryRow[]> {
    const result = await this.request('session.history', { session_id: sessionId })
    const value = Array.isArray(result) ? result : (result as { messages?: unknown } | null)?.messages
    return Array.isArray(value) ? value as HermesHistoryRow[] : []
  }

  async promptSubmit(sessionId: string, text: string): Promise<unknown> {
    return this.request('prompt.submit', { session_id: sessionId, text })
  }

  async interrupt(sessionId: string, executionGeneration?: number): Promise<unknown> {
    return this.request('session.interrupt', {
      session_id: sessionId,
      ...(typeof executionGeneration === 'number' ? { execution_generation: executionGeneration } : {}),
    })
  }

  async sessionStats(sessionId: string): Promise<Record<string, unknown>> {
    const result = await this.request('session.stats', { session_id: sessionId })
    return result && typeof result === 'object' ? result as Record<string, unknown> : {}
  }

  async modelOptions(): Promise<Record<string, unknown>> {
    const result = await this.request('model.options', {})
    return result && typeof result === 'object' ? result as Record<string, unknown> : {}
  }

  async slashExec(sessionId: string, command: string): Promise<unknown> {
    return this.request('slash.exec', { session_id: sessionId, command })
  }

  async commandCatalog(): Promise<Record<string, unknown>> {
    const result = await this.request('commands.list', {})
    return result && typeof result === 'object' ? result as Record<string, unknown> : {}
  }

  async respondApproval(sessionId: string, executionGeneration: number, promptId: string, choice: string): Promise<unknown> {
    return this.request('approval.respond', {
      session_id: sessionId, execution_generation: executionGeneration, prompt_id: promptId, choice,
    })
  }

  async respondClarify(sessionId: string, executionGeneration: number, promptId: string, answer: string): Promise<unknown> {
    return this.request('clarify.respond', {
      session_id: sessionId, execution_generation: executionGeneration, prompt_id: promptId, answer,
    })
  }

  respond(requestId: string, result: unknown): void {
    this.sendRaw({ jsonrpc: '2.0', id: requestId, result })
  }

  reject(requestId: string, message = '宿主不支持此请求'): void {
    this.sendRaw({ jsonrpc: '2.0', id: requestId, error: { code: -32601, message } })
  }

  private async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.connected) throw new Error('Hermes gateway 未连接')
    const id = `hermes-${++this.nextId}`
    const { promise, resolve, reject } = deferred<unknown>()
    const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Hermes ${method} 超时`)) }, REQUEST_TIMEOUT_MS)
    this.pending.set(id, { resolve, reject, timer })
    try {
      this.sendRaw({ jsonrpc: '2.0', id, method, params })
    } catch (error) {
      // 发送即失败（socket 在检查与 send 之间关闭等）：立刻回收占位，
      // 否则这条 pending 会挂到 30s 超时并留下一次无人接的 rejection。
      clearTimeout(timer)
      this.pending.delete(id)
      throw error
    }
    return promise
  }

  private sendRaw(frame: unknown): void {
    if (!this.connected) throw new Error('Hermes gateway 未连接')
    this.socket!.send(JSON.stringify(frame))
  }

  private handleMessage(raw: unknown): void {
    if (typeof raw !== 'string') return
    const frame = record(parseJson(raw))
    if (!frame) return
    if (typeof frame.method === 'string' && frame.id !== undefined) {
      const params = record(frame.params) ?? {}
      for (const listener of this.requestListeners) listener({ id: String(frame.id), method: frame.method, params })
      return
    }
    if (frame.id !== undefined) {
      const pending = this.pending.get(String(frame.id))
      if (!pending) return
      this.pending.delete(String(frame.id))
      clearTimeout(pending.timer)
      if (frame.error) {
        const error = record(frame.error)
        pending.reject(new Error(String(error?.message ?? `Hermes RPC 错误 ${error?.code ?? ''}`)))
      } else pending.resolve(frame.result)
      return
    }
    if (frame.method === 'event') {
      const params = record(frame.params)
      if (!params || typeof params.type !== 'string') return
      this.emit({ type: params.type, ...params })
    }
  }

  private emit(event: HermesEvent): void { for (const listener of this.listeners) listener(event) }
  private setState(state: 'connecting' | 'open' | 'closed'): void { for (const listener of this.stateListeners) listener(state) }
  private failAll(error: Error): void {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error) }
    this.pending.clear()
  }
}

function parseJson(raw: unknown): unknown {
  try { return JSON.parse(String(raw)) } catch { return null }
}
