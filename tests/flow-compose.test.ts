/**
 * 「存为流程」的纯逻辑：会话摘要、模型 JSON 提取与校验、侧问等待。
 *
 * 这几段决定生成结果能不能被可靠地变成技能/工作流草稿；模型输出不规范时
 * 必须在落进待审核列表之前失败，不能猜测补全。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  buildFlowComposePrompt,
  buildSessionDigest,
  composeSlug,
  extractFlowComposeJson,
  FlowComposeError,
  parseFlowComposeAnswer,
  startFlowCompose,
} from '@/services/omp/flow-compose'
import type { ChatMessage } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'

function message(patch: Partial<ChatMessage> & Pick<ChatMessage, 'role' | 'text'>): ChatMessage {
  return {
    id: `m-${Math.random()}`,
    thinking: '',
    tools: [],
    streaming: false,
    timestamp: 0,
    ...patch,
  }
}

const VALID_SKILL = {
  kind: 'skill',
  name: 'Review My UI',
  title: '检查 MyUI 设计',
  description: '当需要审查 MyUI 组件设计语言时使用',
  content: '# 检查 MyUI 设计\n\n## 何时使用\n\n组件设计需要统一评审时。\n\n## 步骤\n\n1. 读结构。\n2. 对照规范。\n\n## 验证\n\n- 结论有文件与行号依据。',
}

const VALID_WORKFLOW = {
  kind: 'workflow',
  name: 'ui-review',
  title: 'UI 审查工作流',
  description: '多步骤审查界面实现',
  definition: {
    schemaVersion: 1,
    name: 'ui-review',
    description: '多步骤审查界面实现',
    steps: [
      { id: 'collect', kind: 'agent', prompt: '收集界面实现与设计规范。' },
      { id: 'review', kind: 'agent', prompt: '逐项对照规范并输出问题。', dependsOn: ['collect'] },
    ],
  },
}

describe('会话摘要', () => {
  it('保留用户与助手正文，工具只留名称与成败', () => {
    const digest = buildSessionDigest([
      message({ role: 'user', text: '把部署脚本分发到三台机器' }),
      message({
        role: 'assistant',
        text: '先读配置',
        tools: [
          { id: 't1', name: 'bash', argsText: '', output: '', status: 'error' },
          { id: 't2', name: 'read', argsText: '', output: '', status: 'success' },
        ],
      }),
      message({ role: 'system', text: '系统规则不应进入摘要' }),
    ])
    expect(digest.text).toContain('【用户】把部署脚本分发到三台机器')
    expect(digest.text).toContain('【助手】先读配置')
    expect(digest.text).toContain('bash(失败)')
    expect(digest.text).toContain('read(完成)')
    expect(digest.text).not.toContain('系统规则')
    expect(digest.messages).toBe(2)
    expect(digest.truncated).toBe(false)
  })

  it('超长会话保留头尾并标注省略条数', () => {
    const messages = Array.from({ length: 60 }, (_, i) =>
      message({ role: 'user', text: `第 ${i} 步：${'细节'.repeat(80)}` }))
    const digest = buildSessionDigest(messages, 1_200)
    expect(digest.truncated).toBe(true)
    expect(digest.text).toContain('第 0 步')
    expect(digest.text).toContain('第 59 步')
    expect(digest.text).toMatch(/中间省略 \d+ 条消息/)
    expect(Array.from(digest.text).length).toBeLessThanOrEqual(1_200 + 40)
  })

  it('没有内容时返回空摘要', () => {
    expect(buildSessionDigest([message({ role: 'system', text: '规则' })])).toEqual({
      text: '',
      messages: 0,
      truncated: false,
    })
  })

  it('提示词同时包含摘要与用户说明', () => {
    const prompt = buildFlowComposePrompt({ text: '摘要正文', messages: 1, truncated: false }, '以后部署时复用')
    expect(prompt).toContain('摘要正文')
    expect(prompt).toContain('以后部署时复用')
    expect(prompt).toContain('只输出一个 JSON 对象')
  })
})

describe('模型输出解析', () => {
  it('解析代码块里的技能 JSON，并把名称转成 ASCII slug', () => {
    const draft = parseFlowComposeAnswer(`好的结果如下：\n\`\`\`json\n${JSON.stringify(VALID_SKILL)}\n\`\`\``)
    expect(draft.kind).toBe('skill')
    expect(draft.name).toBe('review-my-ui')
    expect(draft.description).toContain('MyUI')
    expect(draft.content).toContain('## 验证')
  })

  it('解析裸工作流 JSON 并通过定义校验', () => {
    const draft = parseFlowComposeAnswer(`说明文字 ${JSON.stringify(VALID_WORKFLOW)} 结束`)
    expect(draft.kind).toBe('workflow')
    expect(draft.definition?.steps.map((step) => step.id)).toEqual(['collect', 'review'])
    expect(draft.definition?.steps[1].dependsOn).toEqual(['collect'])
  })

  it('字符串里的花括号不会截断 JSON', () => {
    const payload = { ...VALID_SKILL, content: '示例：{"a":1} 与 } 字样\n' + VALID_SKILL.content }
    expect(extractFlowComposeJson(`前缀 ${JSON.stringify(payload)} 后缀`)).toMatchObject({ kind: 'skill' })
  })

  it('技能正文过短时拒绝', () => {
    expect(() => parseFlowComposeAnswer(JSON.stringify({ ...VALID_SKILL, content: '太短' })))
      .toThrow(FlowComposeError)
  })

  it('工作流没有可用步骤时拒绝', () => {
    const answer = JSON.stringify({ ...VALID_WORKFLOW, definition: { ...VALID_WORKFLOW.definition, steps: [] } })
    expect(() => parseFlowComposeAnswer(answer)).toThrow(FlowComposeError)
  })

  it('未知类型与非 JSON 回答都拒绝', () => {
    expect(() => parseFlowComposeAnswer(JSON.stringify({ kind: 'command' }))).toThrow(FlowComposeError)
    expect(() => parseFlowComposeAnswer('抱歉，我无法完成')).toThrow(FlowComposeError)
  })

  it('中文名称无法转写时退回可用 slug', () => {
    expect(composeSlug('界面审查')).toMatch(/^flow-[a-z0-9]+$/)
    expect(composeSlug('--Bad Name!--')).toBe('bad-name')
  })
})

describe('侧问生成', () => {
  function fakeSession(record: Record<string, unknown>) {
    const state = { btw: [] as Array<Record<string, unknown>> }
    return {
      state,
      btw: vi.fn(async (question: string) => {
        state.btw.push({ id: 'r1', question, answer: '', status: 'running', followUps: [], createdAt: 0, updatedAt: 0 })
        state.btw[0] = { ...state.btw[0], ...record }
      }),
      btwCancel: vi.fn(async () => true),
    } as unknown as OmpSession
  }

  it('等侧问完成后返回解析结果', async () => {
    vi.useFakeTimers()
    try {
      const session = fakeSession({ answer: JSON.stringify(VALID_SKILL), status: 'complete' })
      const job = startFlowCompose(session, '复用这套检查', { text: '会话摘要', messages: 2, truncated: false })
      await vi.advanceTimersByTimeAsync(300)
      const draft = await job.promise
      expect(draft.kind).toBe('skill')
      expect(session.btw).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  }, 10_000)

  it('重复生成只等本次新记录，不读历史同名回答', async () => {
    vi.useFakeTimers()
    try {
      const prompt = buildFlowComposePrompt({ text: '会话摘要', messages: 2, truncated: false }, '复用这套检查')
      const stale = {
        id: 'old',
        question: prompt,
        answer: JSON.stringify(VALID_SKILL),
        status: 'complete',
        followUps: [],
        createdAt: 0,
        updatedAt: 0,
      }
      const state = { btw: [stale] as Array<Record<string, unknown>> }
      const session = {
        state,
        btw: vi.fn(async (question: string) => {
          const record: Record<string, unknown> = {
            id: 'fresh',
            question,
            answer: '',
            status: 'running',
            followUps: [],
            createdAt: 0,
            updatedAt: 0,
          }
          state.btw.push(record)
          setTimeout(() => {
            Object.assign(record, {
              answer: JSON.stringify({ ...VALID_SKILL, title: '第二次生成' }),
              status: 'complete',
            })
          }, 100)
        }),
        btwCancel: vi.fn(async () => true),
      } as unknown as OmpSession
      const job = startFlowCompose(session, '复用这套检查', { text: '会话摘要', messages: 2, truncated: false })
      await vi.advanceTimersByTimeAsync(400)
      const draft = await job.promise
      expect(draft.title).toBe('第二次生成')
    } finally {
      vi.useRealTimers()
    }
  }, 10_000)

  it('取消时结束等待并请求取消侧问', async () => {
    vi.useFakeTimers()
    try {
      const session = fakeSession({ answer: '', status: 'running' })
      const job = startFlowCompose(session, '复用这套检查', { text: '会话摘要', messages: 2, truncated: false })
      const settled = job.promise.catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(0)
      job.cancel()
      const result = await settled
      expect(result).toBeInstanceOf(Error)
      expect((result as Error).message).toBe('已取消')
      expect(session.btwCancel).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  }, 10_000)
})
