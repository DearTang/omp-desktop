/** Hermes gateway 帧 → omp 转录帧。只做形状适配，不引入 UI 依赖。 */
import type { OmpUiRequest, RawFrame } from '@/api/omp/types'
import type { HermesEvent, HermesHistoryRow, HermesServerRequest } from './gateway-client'

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map((part) => {
    const item = record(part)
    return item?.type === 'text' ? String(item.text ?? '') : ''
  }).join('')
  const item = record(value)
  return item ? textOf(item.content) || textOf(item.text) || textOf(item.message) : ''
}

function timestampOf(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

export function historyRowsToFrames(rows: HermesHistoryRow[]): RawFrame[] {
  return rows.filter((row) => row.role === 'user' || row.role === 'assistant').map((row, index) => ({
    type: 'message_end',
    message: {
      id: `hermes-history-${row.row_id ?? row.id ?? index}`,
      role: row.role,
      content: [{ type: 'text', text: row.text || textOf(row.content) }],
      timestamp: timestampOf(row.timestamp),
    },
  }))
}

export function eventToFrames(event: HermesEvent, sessionId: string, messageId = `hermes-${sessionId}-assistant`): RawFrame[] {
  const sid = typeof event.session_id === 'string' ? event.session_id : sessionId
  const payload = record(event.payload) ?? event
  switch (event.type) {
    case 'message.start':
      return [{ type: 'agent_start' }]
    case 'message.delta': {
      if (payload.text === null) return []
      const delta = typeof payload.text === 'string' ? payload.text : ''
      if (!delta) return []
      return [{
        type: 'message_update',
        message: { id: messageId, role: 'assistant' },
        assistantMessageEvent: { type: 'text_delta', delta },
      }]
    }
    case 'message.complete': {
      const status = typeof payload.status === 'string' ? payload.status : 'complete'
      const text = payload.text == null ? textOf(payload.message) : textOf(payload.text)
      const hasTextPayload = payload.text != null || payload.message != null
      const stopReason = status === 'error' ? 'error' : status === 'interrupted' ? 'aborted' : 'stop'
      const frames: RawFrame[] = [
        { type: 'message_end', message: {
          id: messageId, role: 'assistant',
          ...(hasTextPayload && text ? { content: [{ type: 'text', text }] } : {}),
          timestamp: Date.now(), stopReason,
        } },
        { type: 'agent_end', isTerminal: true },
      ]
      if (status !== 'complete') frames.push({ type: 'notice', level: status === 'error' ? 'error' : 'info', message: String(payload.error ?? payload.failure_reason ?? status) })
      return frames
    }
    case 'tool.start': {
      const callId = String(payload.tool_id ?? payload.callId ?? `hermes-tool-${Date.now()}`)
      return [{
        type: 'tool_execution_start', toolCallId: callId,
        toolName: String(payload.name ?? payload.tool ?? 'tool'), args: payload.args,
      }]
    }
    case 'tool.complete': {
      const callId = String(payload.tool_id ?? payload.callId ?? '')
      const result = payload.result_text ?? payload.result
      const error = payload.is_error === true || payload.isError === true
        || (typeof result === 'string' && /^(?:error|exit\s+[1-9])/i.test(result.trim()))
      return [{
        type: 'tool_execution_end', toolCallId: callId,
        toolName: String(payload.name ?? payload.tool ?? 'tool'), result, isError: error,      }]
    }
    case 'error':
      return [{ type: 'notice', level: 'error', message: String(payload.message ?? 'Hermes 运行失败') }, { type: 'agent_end', isTerminal: true }]
    case 'agent.end':
    case 'run.completed':
      return [{ type: 'agent_end', isTerminal: true }]
    default:
      return []
  }
}

function optionsOf(value: unknown): Array<{ label: string; value: string }> {
  if (!Array.isArray(value)) return []
  return value.map((item) => {
    if (typeof item === 'string') return { label: item, value: item }
    const option = record(item)
    const label = String(option?.label ?? option?.name ?? option?.value ?? '')
    return { label, value: String(option?.value ?? label) }
  })
}

/** canonical approval/clarify 事件，以及旧式 server request，统一映射为 UI 请求。 */
export function serverRequestToUi(request: HermesServerRequest): OmpUiRequest | null {
  const params = request.params ?? {}
  const method = request.method.replace(/\.request$/, '')
  if (method === 'clarify') {
    const rawQuestions = Array.isArray(params.questions) ? params.questions : [params]
    const questions = rawQuestions.map((raw, index) => {
      const question = record(raw) ?? {}
      return {
        id: String(question.qid ?? question.id ?? index),
        question: String(question.question ?? question.text ?? ''),
        options: optionsOf(question.choices ?? question.options),
        multi: question.multi_select === true || question.multi === true,
        recommended: typeof question.recommended === 'number' ? question.recommended : -1,
      }
    }).filter((question) => question.question)
    if (!questions.length) return null
    return { id: request.id, kind: 'ask', title: 'Hermes', message: '', options: [], requestedAt: Date.now(), questions }
  }
  if (['approval', 'sudo', 'secret', 'vault.code', 'vault.unlock_prompt'].includes(method)) {
    const secret = ['secret', 'vault.code', 'vault.unlock_prompt'].includes(method)
    const message = String(params.description ?? params.command ?? params.prompt ?? params.message ?? request.method)
    return {
      id: request.id, kind: secret ? 'input' : 'select', title: 'Hermes', message, requestedAt: Date.now(),
      options: secret ? [] : optionsOf(params.choices ?? params.options).length
        ? optionsOf(params.choices ?? params.options)
        : [{ label: 'Allow once', value: 'once' }, { label: 'Allow for session', value: 'session' }, { label: 'Deny', value: 'deny' }],
      ...(secret ? { secret: true } : {}),
    }
  }
  return null
}

export function uiResponseToHermes(request: HermesServerRequest, fields: Record<string, unknown>): unknown {
  const method = request.method.replace(/\.request$/, '')
  if (method === 'approval') {
    const value = String(fields.value ?? fields.choice ?? fields.confirmed ?? 'deny')
    if (['once', 'allow_once', 'true'].includes(value)) return { choice: 'once' }
    if (['session', 'allow_session'].includes(value)) return { choice: 'session' }
    if (['always', 'allow_always', 'allow'].includes(value)) return { choice: 'always' }
    return { choice: 'deny' }
  }
  if (method === 'clarify') {
    const answers: Record<string, string> = {}
    const source = Array.isArray(fields.answers) ? fields.answers : []
    for (const raw of source) {
      const item = record(raw)
      if (!item) continue
      const id = String(item.id ?? '')
      if (!id) continue
      answers[id] = String(item.customInput ?? (Array.isArray(item.selectedOptions) ? item.selectedOptions[0] : '') ?? '')
    }
    if (fields.answers && !Array.isArray(fields.answers) && typeof fields.answers === 'object') Object.assign(answers, fields.answers)
    return { answers, ...(fields.outcome ? { outcome: fields.outcome } : {}) }
  }
  return { value: fields.value ?? '' }
}
