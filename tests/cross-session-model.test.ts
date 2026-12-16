import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi, type Mock } from 'vitest'

interface RegisteredTool {
  name: string
  parameters: unknown
  execute: (...args: unknown[]) => Promise<unknown>
}

function registerStartTool(options: { getThinkingLevel?: () => string | undefined } = {}) {
  const source = readFileSync(
    resolve(process.cwd(), 'src-tauri/src/ompdesktop_cross_session.js'),
    'utf8',
  ).replace('export default function crossSessionExtension', 'function crossSessionExtension')
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ sessionId: 'cross-1', status: 'ready' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  }))
  const registeredTools = runInNewContext(`${source}\n(() => {
    const tools = new Map()
    const schema = Object.assign(() => schema, {
      min: () => schema,
      max: () => schema,
      int: () => schema,
      optional: () => schema,
      describe: () => schema,
    })
    crossSessionExtension({
      zod: {
        object: (shape) => ({ shape }),
        string: () => schema,
        number: () => schema,
      },
      registerTool: (tool) => tools.set(tool.name, tool),
      ...(typeof __getThinkingLevel === 'function' ? { getThinkingLevel: __getThinkingLevel } : {}),
    })
    return [...tools.values()]
  })()`, {
    fetch: fetchMock,
    __getThinkingLevel: options.getThinkingLevel,
    process: {
      env: {
        OMP_DESKTOP_CROSS_SESSION_URL: 'http://127.0.0.1:1234/',
        OMP_DESKTOP_CROSS_SESSION_TOKEN: 'test-token',
        OMP_DESKTOP_CROSS_SESSION_TAB: 'source-tab',
        OMP_DESKTOP_CROSS_SESSION_DEPTH: '0',
        OMP_DESKTOP_CROSS_SESSION_MAX_DEPTH: '1',
      },
    },
  }) as RegisteredTool[]
  const tools = new Map(registeredTools.map((tool) => [tool.name, tool]))
  const start = tools.get('cross_session_start')
  if (!start) throw new Error('未注册 cross_session_start')
  return { start, fetchMock }
}

function requestBody(fetchMock: Mock<() => Promise<Response>>, index = 0) {
  const call = fetchMock.mock.calls[index] as unknown as [string, RequestInit]
  return JSON.parse(String(call[1].body)) as Record<string, unknown>
}

describe('跨项目新会话模型继承', () => {
  it('携带发起会话的 provider/model 与 ExtensionAPI 实时思考等级，不暴露目标模型参数', async () => {
    const { start, fetchMock } = registerStartTool({ getThinkingLevel: () => ' high ' })
    await start.execute('call-1', { projectPath: 'F:/project-b' }, undefined, undefined, {
      model: { provider: ' stepfun ', id: ' step-5-preview ' },
    })

    expect(requestBody(fetchMock)).toMatchObject({
      model: 'stepfun/step-5-preview',
      thinkingLevel: 'high',
      sourceTabId: 'source-tab',
    })
    expect(start.parameters).not.toHaveProperty('shape.model')
  })

  it('源会话切换模型与思考等级后，下一次启动读取新值', async () => {
    let thinkingLevel: string | undefined = 'max'
    const { start, fetchMock } = registerStartTool({ getThinkingLevel: () => thinkingLevel })
    const ctx = { model: { provider: 'anthropic', id: 'claude-sonnet-4' } }
    await start.execute('call-1', { projectPath: 'F:/project-b' }, undefined, undefined, ctx)
    ctx.model = { provider: 'stepfun', id: 'step-5-preview' }
    thinkingLevel = 'low'
    await start.execute('call-2', { projectPath: 'F:/project-b' }, undefined, undefined, ctx)

    expect(requestBody(fetchMock, 0)).toMatchObject({ model: 'anthropic/claude-sonnet-4', thinkingLevel: 'max' })
    expect(requestBody(fetchMock, 1)).toMatchObject({ model: 'stepfun/step-5-preview', thinkingLevel: 'low' })
  })

  it('思考等级实时值不可用时回退旧上下文字段，仍为空则提交空值', async () => {
    const none = registerStartTool({ getThinkingLevel: () => undefined })
    const ctx = { model: { provider: 'stepfun', id: 'step-5-preview' }, thinkingLevel: ' high ' }
    await none.start.execute('call-1', { projectPath: 'F:/project-b' }, undefined, undefined, ctx)
    expect(requestBody(none.fetchMock, 0)).toMatchObject({ thinkingLevel: 'high' })

    const empty = registerStartTool({ getThinkingLevel: () => undefined })
    await empty.start.execute('call-2', { projectPath: 'F:/project-b' }, undefined, undefined, {
      model: { provider: 'stepfun', id: 'step-5-preview' },
    })
    expect(requestBody(empty.fetchMock, 0)).toMatchObject({ thinkingLevel: '' })
  })

  it('上下文缺少模型时拒绝启动，不请求桥接服务', async () => {
    const { start, fetchMock } = registerStartTool()
    await expect(start.execute('call-1', { projectPath: 'F:/project-b' }, undefined, undefined, {})).rejects.toThrow(
      'current session model is unavailable',
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
