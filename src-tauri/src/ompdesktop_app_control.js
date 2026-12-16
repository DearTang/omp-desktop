/**
 * ompDesktop 应用控制扩展（由桌面端经 --extension=<绝对路径> 挂载）。
 *
 * 能力：让当前桌面会话通过桌面端统一动作层操作应用：定时任务、项目、会话、
 * 流程库技能、供应商与模型，以及用 app_capabilities 发现更多动作。
 *
 * 安全边界（宿主 Rust 侧 app_actions 强校验）：
 * - 仅通过本机 loopback（127.0.0.1）+ 进程级随机 Bearer Token 通信；
 * - 所有动作的参数校验、风险与敏感分级、桌面确认、密钥输入、审计都在宿主；
 * - 密钥不经过工具参数与返回值；
 * - 定时任务、工作流内部、远程与跨项目派生会话不挂载本扩展。
 */

const URL_ENV = 'OMP_DESKTOP_APP_URL'
const TOKEN_ENV = 'OMP_DESKTOP_APP_TOKEN'
const TAB_ENV = 'OMP_DESKTOP_APP_TAB'

function readEnv(key) {
  try {
    return String(globalThis.process?.env?.[key] ?? '').trim()
  } catch {
    return ''
  }
}

export default function appControlExtension(pi) {
  const baseUrl = readEnv(URL_ENV).replace(/\/+$/, '')
  const token = readEnv(TOKEN_ENV)
  const tabId = readEnv(TAB_ENV)
  if (!baseUrl || !token || !tabId) return
  const z = pi && pi.zod
  if (!z || typeof pi.registerTool !== 'function') return

  async function bridgeCall(path, body, signal) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ...body, tabId }),
      signal,
    })
    const text = await res.text()
    let parsed = null
    try {
      parsed = text ? JSON.parse(text) : {}
    } catch {
      parsed = { ok: false, error: text || `HTTP ${res.status}` }
    }
    if (!res.ok) {
      const reason = (parsed && typeof parsed.error === 'string' && parsed.error) || `HTTP ${res.status}`
      throw new Error(reason)
    }
    if (parsed && parsed.ok === false) {
      throw new Error(typeof parsed.error === 'string' ? parsed.error : '动作执行失败')
    }
    return parsed
  }

  function compact(obj) {
    const out = {}
    for (const [key, value] of Object.entries(obj)) {
      if (value !== undefined) out[key] = value
    }
    return out
  }

  function textResult(data) {
    const payload = data && data.data !== undefined ? data.data : data
    return {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      details: data,
    }
  }

  async function invokeAction(action, args, signal) {
    return bridgeCall('/call', { action, args: compact(args || {}) }, signal)
  }

  function registerTyped(name, label, description, shape, toCall) {
    pi.registerTool({
      name,
      label,
      description,
      parameters: z.object(shape),
      approval: 'read',
      async execute(_toolCallId, params, signal) {
        const [action, args] = toCall(params || {})
        return textResult(await invokeAction(action, args, signal))
      },
    })
  }

  pi.registerTool({
    name: 'app_capabilities',
    label: 'List ompDesktop App Actions',
    description:
      'List the application actions the current desktop session can invoke (timed tasks, projects, sessions, flow-library skills, providers, models and more). Use this first when looking for an app capability; pass domain or keyword to narrow the result. Each action lists its parameter schema, risk level and whether a desktop confirmation is required.',
    parameters: z.object({
      domain: z.string().optional().describe('Filter by action domain, e.g. schedules / projects / sessions / flows / providers / models.'),
      keyword: z.string().optional().describe('Case-insensitive keyword over action id, title and description.'),
    }),
    approval: 'read',
    async execute(_toolCallId, params, signal) {
      const data = await bridgeCall(
        '/capabilities',
        compact({ domain: params?.domain, keyword: params?.keyword }),
        signal,
      )
      const list = Array.isArray(data.actions) ? data.actions : []
      const lines = list.map(
        (a) =>
          `- ${a.id} [${a.risk}${a.confirmRequired ? ', confirm' : ''}] (${a.effect}) ${a.title}: ${a.description}`,
      )
      return {
        content: [
          {
            type: 'text',
            text: lines.length ? `${list.length} actions:\n${lines.join('\n')}` : 'No available actions.',
          },
        ],
        details: data,
      }
    },
  })

  pi.registerTool({
    name: 'app_call',
    label: 'Invoke ompDesktop App Action',
    description:
      'Invoke one application action registered in ompDesktop. Call app_capabilities first to read the action id and its argument schema. Writes may require a desktop confirmation; destructive actions always require one. The result carries an effect field (immediate / new_session / requires_restart).',
    parameters: z.object({
      action: z.string().min(1).describe('Action id, e.g. schedules.save'),
      args: z.any().optional().describe('Argument object matching the action parameter schema.'),
    }),
    approval: 'read',
    async execute(_toolCallId, params, signal) {
      const args = params?.args && typeof params.args === 'object' && !Array.isArray(params.args) ? params.args : {}
      return textResult(await invokeAction(params.action, args, signal))
    },
  })

  pi.registerTool({
    name: 'app_job',
    label: 'Check ompDesktop App Long-Running Job',
    description: 'Query the status and result of a long-running action that returned a jobId.',
    parameters: z.object({
      jobId: z.string().min(1).describe('jobId returned by app_call for a long-running action'),
    }),
    approval: 'read',
    async execute(_toolCallId, params, signal) {
      return textResult(await bridgeCall('/job', { jobId: params.jobId }, signal))
    },
  })

  /* ---------- 高频类型化封装（同一动作层的薄封装） ---------- */

  registerTyped(
    'app_schedules_list',
    'List Scheduled Tasks',
    'List ompDesktop scheduled tasks and recent run records.',
    { scheduleId: z.string().optional() },
    (p) => ['schedules.list', { scheduleId: p.scheduleId }],
  )

  registerTyped(
    'app_schedules_manage',
    'Manage Scheduled Task',
    'Create/update (save), delete, or manually run an ompDesktop scheduled task. save requires name, cwd, cron (5-field) and prompt; delete/run require id.',
    {
      action: z.enum(['save', 'delete', 'run']),
      id: z.string().optional(),
      name: z.string().optional(),
      cwd: z.string().optional(),
      cron: z.string().optional(),
      prompt: z.string().optional(),
      model: z.string().optional(),
      thinking: z.string().optional(),
      mode: z.enum(['plan', 'confirm', 'edit', 'full']).optional(),
      attachments: z.array(z.string()).optional(),
      enabled: z.boolean().optional(),
    },
    (p) => {
      if (p.action === 'save') {
        return ['schedules.save', {
          id: p.id, name: p.name, cwd: p.cwd, cron: p.cron, prompt: p.prompt,
          model: p.model, thinking: p.thinking, mode: p.mode,
          attachments: p.attachments, enabled: p.enabled,
        }]
      }
      return [`schedules.${p.action}`, { id: p.id }]
    },
  )

  registerTyped(
    'app_projects_list',
    'List ompDesktop Projects',
    'List registered ompDesktop projects with archive state and recycle-bin sessions.',
    {},
    () => ['projects.list', {}],
  )

  registerTyped(
    'app_projects_manage',
    'Manage ompDesktop Project',
    'register/update/archive/restore/delete a registered project. delete is irreversible, only for archived projects, and requires desktop confirmation.',
    {
      action: z.enum(['register', 'update', 'archive', 'restore', 'delete']),
      path: z.string().min(1),
      name: z.string().optional(),
      type: z.string().optional(),
      tags: z.array(z.string()).optional(),
      excludeIds: z.array(z.string()).optional(),
    },
    (p) => [
      `projects.${p.action}`,
      { path: p.path, name: p.name, type: p.type, tags: p.tags, excludeIds: p.excludeIds },
    ],
  )

  registerTyped(
    'app_sessions_list',
    'List ompDesktop Sessions',
    'List sessions across projects, optionally filtered by project cwd, keyword, or including recycle-bin entries.',
    {
      cwd: z.string().optional(),
      query: z.string().optional(),
      includeArchived: z.boolean().optional(),
      limit: z.number().int().min(1).max(1000).optional(),
    },
    (p) => ['sessions.list', { cwd: p.cwd, query: p.query, includeArchived: p.includeArchived, limit: p.limit }],
  )

  registerTyped(
    'app_sessions_manage',
    'Manage ompDesktop Sessions',
    'archive (move to recycle bin), restore, or permanently delete sessions by explicit id list. delete is irreversible, rejects running sessions, and requires desktop confirmation.',
    {
      action: z.enum(['archive', 'restore', 'delete']),
      ids: z.array(z.string()).min(1),
    },
    (p) => [`sessions.${p.action}`, { ids: p.ids }],
  )

  registerTyped(
    'app_flows_list',
    'List Flow Library Entries',
    'List ompDesktop flow-library entries (skills, commands, workflows, schedules) with optional kind/keyword filter.',
    { kind: z.string().optional(), keyword: z.string().optional() },
    (p) => ['flows.list', { kind: p.kind, keyword: p.keyword }],
  )

  registerTyped(
    'app_flows_manage',
    'Save Skill to Flow Library',
    'Save a skill (SKILL.md) into the ompDesktop flow library. Reuses save_skill validation and backup; visible to new sessions.',
    {
      action: z.literal('save'),
      name: z.string().min(1),
      description: z.string().optional(),
      content: z.string().min(1),
      hidden: z.boolean().optional(),
      scope: z.enum(['user', 'project']).optional(),
      cwd: z.string().optional(),
    },
    (p) => ['flows.save', {
      name: p.name, description: p.description, content: p.content,
      hidden: p.hidden, scope: p.scope, cwd: p.cwd,
    }],
  )

  registerTyped(
    'app_providers_list',
    'List Providers',
    'List custom providers and their models from models.yml. Never returns API keys; only whether a key is configured.',
    {},
    () => ['providers.list', {}],
  )

  registerTyped(
    'app_providers_manage',
    'Manage Provider',
    'Create/update (save) or delete a provider in models.yml. Do not pass API keys here: the desktop collects new keys through a native input dialog. Models take effect in new sessions.',
    {
      action: z.enum(['save', 'delete']),
      id: z.string().min(1),
      alias: z.string().optional(),
      baseUrl: z.string().optional(),
      api: z.string().optional(),
      auth: z.string().optional(),
      authHeader: z.boolean().optional(),
      headers: z.any().optional(),
      models: z.array(z.any()).optional(),
      promptKey: z.boolean().optional(),
      skipKey: z.boolean().optional(),
    },
    (p) => [
      `providers.${p.action}`,
      {
        id: p.id, alias: p.alias, baseUrl: p.baseUrl, api: p.api, auth: p.auth,
        authHeader: p.authHeader, headers: p.headers, models: p.models,
        promptKey: p.promptKey, skipKey: p.skipKey,
      },
    ],
  )

  registerTyped(
    'app_models_list',
    'List Model Catalog',
    'List available models from the omp model catalog, filtered by provider/keyword.',
    {
      provider: z.string().optional(),
      keyword: z.string().optional(),
      limit: z.number().int().min(1).max(500).optional(),
      cwd: z.string().optional(),
    },
    (p) => ['models.list', { provider: p.provider, keyword: p.keyword, limit: p.limit, cwd: p.cwd }],
  )

  registerTyped(
    'app_models_manage',
    'Set Role Models',
    'Replace omp config modelRoles (role name to provider/id selector map). Takes effect in new sessions.',
    {
      action: z.literal('set_roles'),
      roles: z.any().describe('Object mapping role name to model selector'),
    },
    (p) => ['models.set_roles', { roles: p.roles }],
  )
}
