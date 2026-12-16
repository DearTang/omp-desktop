/**
 * ompDesktop 跨项目会话协作扩展（由桌面端经 `--extension=<绝对路径>` 自动挂载）。
 *
 * 能力：让当前项目的会话（A）主动发现桌面端已登记的其它项目（B），在 B 项目启动
 * 一个真实的、桌面侧栏可见的独立会话，下发修复/排查任务并等待本轮结果返回；
 * 若 A 验证后仍有问题，可复用同一个 sessionId 向 B 继续多轮对话修复，完成后关闭。
 *
 * 安全边界（宿主 Rust 侧同时强校验）：
 * - 仅通过本机 loopback（127.0.0.1）+ 进程级随机 Bearer Token 通信；
 * - 递归深度上限默认 1：被跨项目拉起的 B 会话（depth >= 1）不会注册这些工具，防止循环套娃；
 * - 仅允许操作桌面端已登记的工作区项目，不能越权拉起任意磁盘目录。
 */

const URL_ENV = 'OMP_DESKTOP_CROSS_SESSION_URL'
const TOKEN_ENV = 'OMP_DESKTOP_CROSS_SESSION_TOKEN'
const SOURCE_TAB_ENV = 'OMP_DESKTOP_CROSS_SESSION_TAB'
const DEPTH_ENV = 'OMP_DESKTOP_CROSS_SESSION_DEPTH'
const MAX_DEPTH_ENV = 'OMP_DESKTOP_CROSS_SESSION_MAX_DEPTH'

function readEnv(key) {
  try {
    return String((globalThis.process?.env?.[key] ?? '')).trim()
  } catch {
    return ''
  }
}

function parseIntEnv(key, fallback) {
  const raw = readEnv(key)
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) ? n : fallback
}

async function callBridge(baseUrl, token, path, method, body, signal) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  })
  const text = await res.text()
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : {}
  } catch {
    parsed = { error: text || `HTTP ${res.status}` }
  }
  if (!res.ok) {
    const reason = (parsed && typeof parsed.error === 'string' && parsed.error) || `HTTP ${res.status}`
    throw new Error(reason)
  }
  return parsed
}

function sessionModelSelector(ctx) {
  const provider = typeof ctx?.model?.provider === 'string' ? ctx.model.provider.trim() : ''
  const id = typeof ctx?.model?.id === 'string' ? ctx.model.id.trim() : ''
  if (!provider || !id) {
    throw new Error('Cannot start cross-project session: the current session model is unavailable; switch to a model and retry.')
  }
  return `${provider}/${id}`
}

/**
 * 当前会话思考等级：omp 的 ExtensionContext 不提供 thinkingLevel，
 * 实时值在 ExtensionAPI.getThinkingLevel()（空值交给 omp 默认）。
 */
function sessionThinkingLevel(pi, ctx) {
  try {
    if (typeof pi?.getThinkingLevel === 'function') {
      const level = pi.getThinkingLevel()
      if (typeof level === 'string' && level.trim()) return level.trim()
    }
  } catch {
    // 读取失败按未指定处理
  }
  return typeof ctx?.thinkingLevel === 'string' ? ctx.thinkingLevel.trim() : ''
}

function formatTurnSummary(data) {
  const lines = []
  lines.push(`sessionId: ${data.sessionId ?? ''}`)
  if (data.projectPath) lines.push(`projectPath: ${data.projectPath}`)
  lines.push(`status: ${data.status ?? 'unknown'}`)
  if (data.sessionFile) lines.push(`sessionFile: ${data.sessionFile}`)
  if (Array.isArray(data.changedFiles) && data.changedFiles.length > 0) {
    lines.push(`changedFiles:\n${data.changedFiles.map((file) => `- ${file}`).join('\n')}`)
  }
  if (data.error) {
    lines.push(`error: ${data.error}`)
  }
  if (data.reply) {
    lines.push(`\n--- reply ---\n${data.reply}`)
  }
  return lines.join('\n')
}

export default function crossSessionExtension(pi) {
  const baseUrl = readEnv(URL_ENV).replace(/\/+$/, '')
  const token = readEnv(TOKEN_ENV)
  const sourceTabId = readEnv(SOURCE_TAB_ENV)
  const depth = parseIntEnv(DEPTH_ENV, 0)
  const maxDepth = parseIntEnv(MAX_DEPTH_ENV, 1)

  if (!baseUrl || !token || depth >= maxDepth) return
  const z = pi && pi.zod
  if (!z || typeof pi.registerTool !== 'function') return

  pi.registerTool({
    name: 'cross_session_list_projects',
    label: 'List Registered Projects & Cross Sessions',
    description:
      'List all local projects registered in ompDesktop and any currently active cross-project sessions started by this desktop instance. Call this first when you need to find the exact path of another project (project B) before starting a cross-project session.',
    parameters: z.object({}),
    approval: 'read',
    async execute(_toolCallId, _params, signal) {
      const data = await callBridge(baseUrl, token, '/projects', 'GET', undefined, signal)
      const projects = Array.isArray(data.projects) ? data.projects : []
      const sessions = Array.isArray(data.sessions) ? data.sessions : []
      const parts = []
      parts.push(
        projects.length
          ? `Registered projects (${projects.length}):\n` +
              projects.map((p) => `- ${p.name || p.path}: ${p.path}`).join('\n')
          : 'No registered projects found in ompDesktop.',
      )
      if (sessions.length) {
        parts.push(
          `\nActive cross-project sessions (${sessions.length}):\n` +
            sessions
              .map(
                (s) =>
                  `- ${s.sessionId} [${s.busy ? 'running' : s.exited ? 'exited' : 'idle'}] ${s.title || ''} (${s.projectPath})`,
              )
              .join('\n'),
        )
      }
      return {
        content: [{ type: 'text', text: parts.join('\n') }],
        details: data,
      }
    },
  })

  pi.registerTool({
    name: 'cross_session_start',
    label: 'Start Cross-Project Session',
    description:
      'Start a new visible ompDesktop session in another registered local project directory and optionally send the first task prompt, waiting until that turn finishes and returning the reply and modified files. The target session always inherits the current session model and thinking level. Keep the returned sessionId so you can continue fixing issues in the same target session via cross_session_send after verifying in the current project.',
    parameters: z.object({
      projectPath: z.string().min(1).describe('Exact absolute path of a registered local project (from cross_session_list_projects).'),
      message: z.string().optional().describe('Initial task instruction to send to the target project session.'),
      title: z.string().optional().describe('Short descriptive title for the spawned session.'),
      timeoutSec: z.number().int().min(10).max(1800).optional().describe('Turn wait timeout in seconds (default 600).'),
    }),
    approval: 'exec',
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const data = await callBridge(
        baseUrl,
        token,
        '/sessions/start',
        'POST',
        {
          projectPath: params.projectPath,
          message: params.message ?? '',
          title: params.title ?? '',
          model: sessionModelSelector(ctx),
          thinkingLevel: sessionThinkingLevel(pi, ctx),
          timeoutSec: params.timeoutSec,
          sourceTabId,
          depth,
        },
        signal,
      )
      return {
        content: [{ type: 'text', text: formatTurnSummary(data) }],
        details: data,
      }
    },
  })

  pi.registerTool({
    name: 'cross_session_send',
    label: 'Send Follow-up to Cross-Project Session',
    description:
      'Send a follow-up message (for example, verification failures, error logs, or extra requirements) to an existing cross-project session started earlier, preserving its full conversation context, and wait for its reply.',
    parameters: z.object({
      sessionId: z.string().min(1).describe('The sessionId returned by cross_session_start.'),
      message: z.string().min(1).describe('Follow-up instruction or verification feedback to send.'),
      timeoutSec: z.number().int().min(10).max(1800).optional().describe('Turn wait timeout in seconds (default 600).'),
    }),
    approval: 'exec',
    async execute(_toolCallId, params, signal) {
      const data = await callBridge(
        baseUrl,
        token,
        '/sessions/send',
        'POST',
        {
          sessionId: params.sessionId,
          message: params.message,
          timeoutSec: params.timeoutSec,
          sourceTabId,
          depth,
        },
        signal,
      )
      return {
        content: [{ type: 'text', text: formatTurnSummary(data) }],
        details: data,
      }
    },
  })

  pi.registerTool({
    name: 'cross_session_close',
    label: 'Close Cross-Project Session',
    description:
      'Gracefully stop and release a cross-project session process after the collaboration and verification are complete (its transcript remains saved in ompDesktop history).',
    parameters: z.object({
      sessionId: z.string().min(1).describe('The sessionId to close.'),
    }),
    // 关闭会停止另一项目的会话进程，属写操作：只读档位（plan/always-ask 的
    // read 自动放行）下静默放行是越权，必须与 start/send 同档。
    approval: 'write',
    async execute(_toolCallId, params, signal) {
      const data = await callBridge(
        baseUrl,
        token,
        '/sessions/close',
        'POST',
        { sessionId: params.sessionId },
        signal,
      )
      return {
        content: [
          {
            type: 'text',
            text: data.closed
              ? `Closed cross-project session ${params.sessionId}.`
              : `Cross-project session ${params.sessionId} was already closed.`,
          },
        ],
        details: data,
      }
    },
  })
}
