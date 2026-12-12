/**
 * 批 2 新能力单测：ask 批量问答解析、btw 侧问帧归并、fork 契约。
 *
 * 这三项的共同点是「协议形状来自 omp 源码 + 真实探针取证」，本测试把取证结论固化下来：
 * 形状一变（字段改名、嵌套层级变化）测试立刻失败，而不是等界面上表现为「没反应」。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  applyBtwDelta,
  applyFrame,
  createTranscriptState,
  parseBtwRecord,
  upsertBtwRecord,
} from '@/services/omp/transcript'
import { OmpSession } from '@/services/omp/rpc-client'
import type { RawFrame } from '@/api/omp/types'

function frame(type: string, payload: Record<string, unknown> = {}): RawFrame {
  return { type, ...payload }
}

describe('ask 批量问答解析', () => {
  function askRequest(questions: unknown[]): RawFrame {
    return frame('extension_ui_request', {
      id: 'ui-ask-1',
      method: 'ask',
      questions,
    })
  }

  function lastRequest(state: ReturnType<typeof createTranscriptState>) {
    return state.uiRequests[state.uiRequests.length - 1]
  }

  it('method:ask 被识别为 ask 类型并解析问题清单', () => {
    const state = createTranscriptState()
    applyFrame(
      state,
      askRequest([
        {
          id: 'q1',
          question: '用哪个数据库？',
          header: '存储',
          options: [
            { label: 'PostgreSQL', description: '关系型，事务强' },
            { label: 'SQLite' },
          ],
          multi: false,
          recommended: 0,
        },
      ]),
    )
    const request = lastRequest(state)
    expect(request.kind).toBe('ask')
    expect(request.questions).toHaveLength(1)
    expect(request.questions?.[0].id).toBe('q1')
    expect(request.questions?.[0].question).toBe('用哪个数据库？')
    expect(request.questions?.[0].header).toBe('存储')
    expect(request.questions?.[0].options.map((option) => option.label)).toEqual(['PostgreSQL', 'SQLite'])
    expect(request.questions?.[0].options[0].description).toBe('关系型，事务强')
    expect(request.questions?.[0].multi).toBe(false)
    expect(request.questions?.[0].recommended).toBe(0)
  })

  it('多选与无选项问题都能解析', () => {
    const state = createTranscriptState()
    applyFrame(
      state,
      askRequest([
        { id: 'q1', question: '选哪些？', options: [{ label: 'A' }, { label: 'B' }], multi: true },
        { id: 'q2', question: '补充说明？', options: [] },
      ]),
    )
    const questions = lastRequest(state).questions ?? []
    expect(questions[0].multi).toBe(true)
    expect(questions[0].recommended).toBeUndefined()
    expect(questions[1].options).toEqual([])
    expect(questions[1].multi).toBe(false)
  })

  it('缺 id 的问题被丢弃（无法作为应答身份）', () => {
    const state = createTranscriptState()
    applyFrame(
      state,
      askRequest([{ question: '没有 id' }, { id: 'q2', question: '有 id' }]),
    )
    const questions = lastRequest(state).questions ?? []
    expect(questions).toHaveLength(1)
    expect(questions[0].id).toBe('q2')
  })

  it('非 ask 请求不带 questions 字段（UI 据此分支渲染）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('extension_ui_request', { id: 'ui-2', method: 'select', options: ['a', 'b'] }))
    const request = lastRequest(state)
    expect(request.kind).toBe('select')
    expect(request.questions).toBeUndefined()
  })
})

describe('btw 侧问帧归并', () => {
  it('btw_record 建立记录，同 id 覆盖（末帧胜出）', () => {
    const state = createTranscriptState()
    applyFrame(
      state,
      frame('btw_record', {
        record: { id: 'r1', question: '问题一', answer: '', status: 'running', createdAt: 1, updatedAt: 1 },
      }),
    )
    expect(state.btw).toHaveLength(1)
    expect(state.btw[0].status).toBe('running')

    // 生命周期变化推全量：直接覆盖
    applyFrame(
      state,
      frame('btw_record', {
        record: { id: 'r1', question: '问题一', answer: '完整回答', status: 'complete', createdAt: 1, updatedAt: 9 },
      }),
    )
    expect(state.btw).toHaveLength(1)
    expect(state.btw[0].status).toBe('complete')
    expect(state.btw[0].answer).toBe('完整回答')
  })

  it('btw_delta 追加到最新一轮回答', () => {
    const state = createTranscriptState()
    upsertBtwRecord(state, {
      id: 'r1',
      question: '问',
      answer: '前半',
      status: 'running',
      createdAt: 1,
      updatedAt: 1,
      followUps: [],
    })
    applyFrame(state, frame('btw_delta', { recordId: 'r1', delta: '后半' }))
    expect(state.btw[0].answer).toBe('前半后半')
  })

  it('btw_delta 在有追问时追加到追问轮，而非首轮', () => {
    const state = createTranscriptState()
    upsertBtwRecord(state, {
      id: 'r1',
      question: '首问',
      answer: '首答',
      status: 'complete',
      createdAt: 1,
      updatedAt: 1,
      followUps: [{ question: '追问', answer: '追答', status: 'running' }],
    })
    applyFrame(state, frame('btw_delta', { recordId: 'r1', delta: '续' }))
    expect(state.btw[0].followUps[0].answer).toBe('追答续')
    expect(state.btw[0].answer).toBe('首答')
  })

  it('未知 recordId 的增量被静默丢弃（首帧竞态），不建占位记录', () => {
    const state = createTranscriptState()
    applyBtwDelta(state, 'no-such-record', '内容')
    expect(state.btw).toHaveLength(0)
  })

  it('缺 id 的 record 被丢弃，且 error 字段透传', () => {
    expect(parseBtwRecord({ question: '无 id' })).toBeNull()
    const parsed = parseBtwRecord({
      id: 'r2',
      question: 'q',
      answer: '',
      status: 'error',
      error: '429 配额不足',
      createdAt: 1,
      updatedAt: 2,
    })
    expect(parsed?.status).toBe('error')
    expect(parsed?.error).toBe('429 配额不足')
  })

  it('未知 status 收敛为 unknown（omp 新增状态时不崩）', () => {
    const parsed = parseBtwRecord({ id: 'r3', status: 'brand-new-status' })
    expect(parsed?.status).toBe('unknown')
  })

  it('btw_record 帧顶层 inject 字段落到记录（omp 19.4.3+ 真实协议位置）', () => {
    const state = createTranscriptState()
    applyFrame(
      state,
      frame('btw_record', {
        record: {
          id: 'r-top',
          question: '帮我起草指令',
          answer: '说明文字\n\n<inject>暂停重构，先修单测</inject>',
          status: 'complete',
          createdAt: 1,
          updatedAt: 2,
        },
        inject: '暂停重构，先修单测',
      }),
    )
    expect(state.btw).toHaveLength(1)
    expect(state.btw[0].inject).toBe('暂停重构，先修单测')
  })

  it('无顶层 inject 时（如 get_btw_history 恢复），从最新已完结轮次的 <inject> 块兜底提取', () => {
    // 首轮已完结
    const single = parseBtwRecord({
      id: 'r5',
      status: 'complete',
      answer: '解释里提了 <inject> 语法，真正草稿如下：\n<inject>继续把测试跑完</inject>',
    })
    expect(single?.inject).toBe('继续把测试跑完')

    // 追问轮覆盖首轮：取最新轮（末条 followUp）
    const withFollowUp = parseBtwRecord({
      id: 'r5b',
      status: 'complete',
      answer: '首轮\n<inject>旧指令</inject>',
      followUps: [{ question: '改一下', answer: '更新后\n<inject>新指令</inject>', status: 'complete' }],
    })
    expect(withFollowUp?.inject).toBe('新指令')

    // 未闭合 / 空白 / 运行中不提取
    expect(parseBtwRecord({ id: 'r6', status: 'complete', answer: '<inject>未闭合' })?.inject).toBeUndefined()
    expect(parseBtwRecord({ id: 'r7', status: 'complete', answer: '<inject>   </inject>' })?.inject).toBeUndefined()
    expect(parseBtwRecord({ id: 'r8', status: 'running', answer: '<inject>运行中</inject>' })?.inject).toBeUndefined()
    expect(parseBtwRecord({ id: 'r9', status: 'complete' })?.inject).toBeUndefined()
  })


  it('followUps 被解析为追问轮次', () => {
    const parsed = parseBtwRecord({
      id: 'r4',
      question: '首问',
      answer: '首答',
      status: 'complete',
      followUps: [
        { question: '追问1', answer: '答1', status: 'complete' },
        { question: '追问2', answer: '', status: 'running' },
      ],
    })
    expect(parsed?.followUps).toHaveLength(2)
    expect(parsed?.followUps[1].status).toBe('running')
  })
})

describe('fork 契约', () => {
  it('forkAt 无 entryId 时发空载荷，返回 cancelled 语义与 branch 同形', async () => {
    const session = new OmpSession('tab-fork')
    const send = vi.fn().mockResolvedValue({ cancelled: false })
    ;(session as unknown as { send: unknown }).send = send
    const result = await session.forkAt()
    expect(send).toHaveBeenCalledWith('fork', {})
    // 实测成功返回 {cancelled:false} 且不带 text
    expect(result.cancelled).toBe(false)
    expect(result.text).toBe('')
  })

  it('forkAt 带 entryId 时透传该字段', async () => {
    const session = new OmpSession('tab-fork2')
    const send = vi.fn().mockResolvedValue({ cancelled: true })
    ;(session as unknown as { send: unknown }).send = send
    const result = await session.forkAt('entry-42')
    expect(send).toHaveBeenCalledWith('fork', { entryId: 'entry-42' })
    expect(result.cancelled).toBe(true)
  })
})

describe('ask / btw / fork 的 RPC 载荷', () => {
  it('set_ask_dialog 发 enabled 布尔', async () => {
    const session = new OmpSession('tab-ask')
    const send = vi.fn().mockResolvedValue({ enabled: true })
    ;(session as unknown as { send: unknown }).send = send
    await (session as unknown as { setAskDialog: (enabled: boolean) => Promise<void> }).setAskDialog(true)
    expect(send).toHaveBeenCalledWith('set_ask_dialog', { enabled: true })
  })

  it('btw 省略 recordId 时不带该字段（新话题），给出时透传（追问）', async () => {
    const session = new OmpSession('tab-btw')
    const send = vi.fn().mockResolvedValue({})
    ;(session as unknown as { send: unknown }).send = send
    await session.btw('新问题')
    expect(send).toHaveBeenCalledWith('btw', { question: '新问题' })
    await session.btw('追问', 'r1')
    expect(send).toHaveBeenCalledWith('btw', { question: '追问', recordId: 'r1' })
  })

  it('btwCancel 返回是否真的取消', async () => {
    const session = new OmpSession('tab-btw2')
    const send = vi.fn().mockResolvedValueOnce({ cancelled: true }).mockResolvedValueOnce({ cancelled: false })
    ;(session as unknown as { send: unknown }).send = send
    await expect(session.btwCancel()).resolves.toBe(true)
    await expect(session.btwCancel('r1')).resolves.toBe(false)
    expect(send).toHaveBeenNthCalledWith(1, 'btw_cancel', {})
    expect(send).toHaveBeenNthCalledWith(2, 'btw_cancel', { recordId: 'r1' })
  })

  it('btwHistory 把服务端的新→旧顺序翻转为正序，并丢弃无 id 记录', async () => {
    const session = new OmpSession('tab-btw3')
    const send = vi.fn().mockResolvedValue({
      records: [
        { id: 'newer', question: '新', answer: 'a', status: 'complete', createdAt: 2, updatedAt: 2 },
        { question: '无 id 记录' },
        { id: 'older', question: '旧', answer: 'b', status: 'complete', createdAt: 1, updatedAt: 1 },
      ],
    })
    ;(session as unknown as { send: unknown }).send = send
    await session.btwHistory()
    expect(session.state.btw.map((record) => record.id)).toEqual(['older', 'newer'])
  })

  it('setAskDialog 以 omp 回执为准（而非我们请求的值）', async () => {
    const session = new OmpSession('tab-ask2')
    const send = vi.fn().mockResolvedValueOnce({ enabled: true }).mockResolvedValueOnce({ enabled: false })
    ;(session as unknown as { send: unknown }).send = send
    await expect(session.setAskDialog(true)).resolves.toBe(true)
    // 请求 true 但 omp 回 false：必须以回执为准，否则界面谎称已开启
    await expect(session.setAskDialog(true)).resolves.toBe(false)
    expect(send).toHaveBeenNthCalledWith(1, 'set_ask_dialog', { enabled: true })
  })
})

describe('登出与子智能体控制的 RPC 载荷', () => {
  it('logoutAccounts 用 providerId 取清单，active 优先', async () => {
    const session = new OmpSession('tab-logout')
    const send = vi.fn().mockResolvedValue({
      accounts: [
        { credentialId: 2, provider: 'anthropic', label: 'API key', detail: 'sk-…', type: 'api_key', active: false },
        { credentialId: 1, provider: 'anthropic', label: 'Claude Pro', detail: 'me@x.com', type: 'oauth', active: true },
      ],
    })
    ;(session as unknown as { send: unknown }).send = send
    const accounts = await session.logoutAccounts('anthropic')
    expect(send).toHaveBeenCalledWith('get_logout_accounts', { providerId: 'anthropic' })
    expect(accounts.map((account) => account.credentialId)).toEqual([1, 2])
  })

  it('parseLogoutAccounts 丢弃无效 credentialId 条目，缺 label 时回落 provider', async () => {
    const { parseLogoutAccounts } = await import('@/services/omp/rpc-client')
    const parsed = parseLogoutAccounts([
      { provider: 'x', label: '无 id' },
      { credentialId: 1.5, provider: 'x' },
      { credentialId: 7, provider: 'zai' },
    ] as unknown[])
    expect(parsed).toHaveLength(1)
    expect(parsed[0].credentialId).toBe(7)
    // 缺 label 时回落 provider，避免界面出现空标题行
    expect(parsed[0].label).toBe('zai')
    // type 缺省按 api_key（而不是 undefined）
    expect(parsed[0].type).toBe('api_key')
  })

  it('logoutProvider 透传 providerId + credentialId 并返回 remainingSource', async () => {
    const session = new OmpSession('tab-logout2')
    const send = vi.fn().mockResolvedValue({ remainingSource: 'env' })
    ;(session as unknown as { send: unknown }).send = send
    await expect(session.logoutProvider('anthropic', 3)).resolves.toEqual({ remainingSource: 'env', signOutError: '' })
    expect(send).toHaveBeenCalledWith('logout', { providerId: 'anthropic', credentialId: 3 })
  })

  it('logoutProvider 旧版无附加字段时返回空结果（表示已彻底登出）', async () => {
    const session = new OmpSession('tab-logout3')
    ;(session as unknown as { send: unknown }).send = vi.fn().mockResolvedValue({})
    await expect(session.logoutProvider('anthropic', 1)).resolves.toEqual({ remainingSource: '', signOutError: '' })
  })

  it('cancelSubagent 用 subagentId 且返回 cancelled 布尔', async () => {
    const session = new OmpSession('tab-cancel')
    const send = vi.fn().mockResolvedValueOnce({ cancelled: true }).mockResolvedValueOnce({ cancelled: false })
    ;(session as unknown as { send: unknown }).send = send
    await expect(session.cancelSubagent('sub-1')).resolves.toBe(true)
    await expect(session.cancelSubagent('sub-2')).resolves.toBe(false)
    expect(send).toHaveBeenNthCalledWith(1, 'cancel_subagent', { subagentId: 'sub-1' })
    expect(send).toHaveBeenNthCalledWith(2, 'cancel_subagent', { subagentId: 'sub-2' })
  })

  it('steerSubagent 透传 subagentId 与 message', async () => {
    const session = new OmpSession('tab-steer')
    const send = vi.fn().mockResolvedValue({})
    ;(session as unknown as { send: unknown }).send = send
    await session.steerSubagent('sub-9', '换个思路')
    expect(send).toHaveBeenCalledWith('steer_subagent', { subagentId: 'sub-9', message: '换个思路' })
  })
})
