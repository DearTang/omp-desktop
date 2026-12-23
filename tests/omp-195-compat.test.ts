import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import { OMP_RECOMMENDED_VERSION } from '@/config/ompInstall'
import { BUILTIN_SLASH_COMMANDS } from '@/config/ompCommands'
import { OMP_SUBCOMMAND_GROUPS } from '@/config/ompSubcommands'
import {
  collectSessionChanges,
  countSloppyAddedLines,
  extractEditInputPaths,
} from '@/services/omp/session-changes'
import { applyFrame, applySnapshot, createTranscriptState, type ToolCallView } from '@/services/omp/transcript'
import {
  diagnoseTurnStall,
  FIRST_RESPONSE_TIMEOUT_MS,
  noteTurnProgress,
  TURN_STALL_TIMEOUT_MS,
} from '@/services/omp/session-recovery'
import { hasLiveWork, isSessionBusy, STALE_BUSY_MS, STALE_TOOL_MS } from '@/services/omp/session-registry'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { RawFrame } from '@/api/omp/types'
import ToolCard from '@/views/workbench/components/ToolCard.vue'
import UiRequestDialog from '@/views/workbench/components/UiRequestDialog.vue'

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

const roots = [{ path: 'F:/demo' }]

function editTool(input: string, id = 't-sloppy'): ToolCallView {
  return {
    id,
    name: 'edit',
    argsText: JSON.stringify({ input }),
    output: '',
    status: 'success',
    endedAt: 1000,
  }
}

describe('omp 19.5.1 桌面适配', () => {
  it('建议版本同步为 19.8.11 且与远端 JSON 一致', () => {
    const remote = JSON.parse(readFileSync(resolve(process.cwd(), 'omp-recommended.json'), 'utf8')) as {
      recommendedOmpVersion: string
    }
    expect(OMP_RECOMMENDED_VERSION).toBe('19.8.11')
    expect(remote.recommendedOmpVersion).toBe('19.8.11')
  })

  it('sloppy 编辑载荷：解析多文件与引号路径，忽略转义行与 @@:end 之后内容', () => {
    const payload = [
      '@@:open src/queue.ts',
      '@@:find',
      '  flush(1)',
      '@@:rep',
      '  // 字面量示例（已转义，不能被当成目标路径）',
      '\\@@:open fake/ignored.ts',
      '  flush(2)',
      '@@:open "src/with space/item.ts"',
      '@@:find',
      'oldLine',
      '@@:rep',
      '@@:open src/append.ts',
      '@@:find',
      'anchor',
      '@@:after',
      'addedLine',
      '@@:end',
      '@@:open after/end.ts',
    ].join('\n')

    expect(extractEditInputPaths(payload)).toEqual([
      'src/queue.ts',
      'src/with space/item.ts',
      'src/append.ts',
    ])
    // queue.ts 替换 3 行 + item.ts 删除 0 行 + append.ts 插入 1 行 = 4 行
    expect(countSloppyAddedLines(payload)).toBe(4)

    const result = collectSessionChanges(
      [{ id: 'm1', role: 'assistant', text: '', thinking: '', tools: [editTool(payload)], streaming: false }],
      roots,
    )
    expect(result.unmatched).toBe(0)
    expect(result.changes.map((item) => item.path).sort()).toEqual([
      'src/append.ts',
      'src/queue.ts',
      'src/with space/item.ts',
    ])
  })

  it('sloppy 单空行替换计 1 行，末尾空替换删除计 0 行', () => {
    const blankReplace = '@@:open a.ts\n@@:find\nx\n@@:rep\n\n@@:find\ny\n@@:rep\n'
    expect(countSloppyAddedLines(blankReplace)).toBe(1)

    const pureDelete = '@@:open a.ts\n@@:find\nx\n@@:rep\n'
    expect(countSloppyAddedLines(pureDelete)).toBe(0)
  })

  it('omp 19.7.0：sloppy 补丁可用 *** End Patch 收尾，收尾行不计新增行', () => {
    const ended = '@@:open a.ts\n@@:find\nx\n@@:rep\nnew1\nnew2\n*** End Patch\n@@:open after/end.ts'
    expect(countSloppyAddedLines(ended)).toBe(2)
    expect(extractEditInputPaths(ended)).toEqual(['a.ts'])
  })

  it('sloppy 正文出现 Object.prototype 同名行时不会被误当终止行', () => {
    const payload = [
      '@@:open a.ts',
      '@@:find',
      'x',
      '@@:rep',
      'constructor',
      'added',
      '@@:open b.ts',
      '@@:find',
      'y',
      '@@:rep',
      'z',
      '*** End Patch',
      '@@:open after/end.ts',
    ].join('\n')
    expect(extractEditInputPaths(payload)).toEqual(['a.ts', 'b.ts'])
    expect(countSloppyAddedLines(payload)).toBe(3)
  })

  it('兼容 historical_sloppy 与 hashline，拒绝普通 INI/HTTP 误判且显式 path 优先', () => {
    const historical = '*** Edit File: src/legacy.ts\n@@\n-a\n+b'
    expect(extractEditInputPaths(historical)).toEqual(['src/legacy.ts'])

    // apply_patch 大小写与多空白头须与方言检测保持一致
    const applyPatch = [
      '*** Begin Patch',
      '***  update  file:  src/lower.ts',
      '***  Move  To:  "src/with space/moved.ts"',
      '*** End Patch',
    ].join('\n')
    expect(extractEditInputPaths(applyPatch)).toEqual(['src/lower.ts', 'src/with space/moved.ts'])

    const hashline = '[src/a.ts#AB12]\nPUT 1:1\n+line\nMV src/b.ts'
    expect(extractEditInputPaths(hashline)).toEqual(['src/a.ts', 'src/b.ts'])

    // 普通 INI/HTTP 文本不含 4 位十六进制 #TAG 与行号操作，不能误判成 hashline 文件名
    expect(extractEditInputPaths('[api]\nPUT /users HTTP/1.1')).toEqual([])

    // 显式 path 优先于正文 input，防止自由文本标记覆盖结构化目标路径
    const explicit = collectSessionChanges(
      [
        {
          id: 'm1',
          role: 'assistant',
          text: '',
          thinking: '',
          tools: [
            {
              id: 't-explicit',
              name: 'edit',
              argsText: JSON.stringify({ path: 'docs/real.md', input: '@@:open fake/body.md\n@@:find\na\n@@:rep\nb' }),
              output: '',
              status: 'success',
              endedAt: 1000,
            },
          ],
          streaming: false,
        },
      ],
      roots,
    )
    expect(explicit.changes.map((item) => item.path)).toEqual(['docs/real.md'])
  })

  it('ToolCard 正确展示 sloppy 编辑摘要、打开文件按钮与 +N 行数', async () => {
    const payload = [
      '@@:open src/views/App.vue',
      '@@:find',
      'old()',
      '@@:rep',
      'newA()',
      'newB()',
      '@@:open src/views/Other.vue',
      '@@:find',
      'x()',
      '@@:rep',
      'y()',
    ].join('\n')

    const wrapper = mount(ToolCard, {
      props: { tool: editTool(payload) },
      global: { plugins: [i18n, ElementPlus] },
    })

    expect(wrapper.find('.tool-headline').text()).toBe('App.vue (+1)')
    expect(wrapper.find('.tool-lines').text()).toBe('+3')

    const openBtn = wrapper.find('.tool-open')
    expect(openBtn.exists()).toBe(true)
    await openBtn.trigger('click')
    expect(wrapper.emitted('open-file')).toEqual([['src/views/App.vue']])
  })

  it('19.5.1 approval: true 标志即使无 Allow tool 模板也按权限审批呈现', async () => {
    const state = createTranscriptState()
    applyFrame(
      state,
      {
        type: 'extension_ui_request',
        id: 'ui-perm-1',
        method: 'select',
        title: 'OMP',
        message: 'Grant network access to example.com?',
        options: ['Approve', 'Approve fetch for this session', 'Deny'],
        approval: true,
      } as never as RawFrame,
    )

    expect(state.uiRequests[0]?.approval).toBe(true)

    const respondUi = vi.fn()
    mount(UiRequestDialog, {
      props: { session: { state, respondUi } as never },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()

    expect(document.body.textContent).toContain(i18n.global.t('omp.approvalTitleGeneric'))
    const descs = [...document.querySelectorAll('.ui-request-option .option-desc')].map(
      (node) => node.textContent ?? '',
    )
    expect(descs).toEqual([
      i18n.global.t('omp.approvalHintOnce'),
      i18n.global.t('omp.approvalHintSession', { tool: 'fetch' }),
      i18n.global.t('omp.approvalHintDeny'),
    ])
  })

  it('19.4.10 advisor_catchup_* 驱动等待态、忙态与防卡死豁免，agent_end 兜底复位', () => {
    const state = createTranscriptState()
    const fakeSession = { state, isDisposed: false, mirrored: false } as unknown as OmpSession
    const now = Date.now()

    applyFrame(state, { type: 'agent_start' })
    applyFrame(state, { type: 'advisor_catchup_start', advisors: ['reviewer', 'security'] })

    expect(state.status.advisorCatchup).toBe(true)
    expect(state.status.advisorCatchupNames).toEqual(['reviewer', 'security'])
    expect(hasLiveWork(fakeSession)).toBe(true)
    expect(isSessionBusy(fakeSession)).toBe(true)
    expect(
      diagnoseTurnStall(
        fakeSession,
        {
          generation: 1,
          startedAt: now - FIRST_RESPONSE_TIMEOUT_MS - 10_000,
          lastProgressAt: now - FIRST_RESPONSE_TIMEOUT_MS - 10_000,
          responded: false,
          active: true,
        },
        now,
      ),
    ).toBeNull()
    expect(
      noteTurnProgress(
        'advisor_catchup_start',
        { generation: 1, startedAt: now - 5000, lastProgressAt: now - 5000, responded: false, active: true },
        now,
      )?.lastProgressAt,
    ).toBe(now)

    applyFrame(state, { type: 'advisor_catchup_end' })
    expect(state.status.advisorCatchup).toBe(false)
    expect(state.status.advisorCatchupNames).toEqual([])

    // 异常未收到 advisor_catchup_end 时，终态 agent_end / agent_start / session_settled / snapshot 均能复位
    applyFrame(state, { type: 'advisor_catchup_start', advisors: ['reviewer'] })
    applyFrame(state, { type: 'agent_end', isTerminal: true })
    expect(state.status.advisorCatchup).toBe(false)
    expect(state.status.advisorCatchupNames).toEqual([])

    applyFrame(state, { type: 'advisor_catchup_start', advisors: ['reviewer'] })
    applyFrame(state, { type: 'agent_start' })
    expect(state.status.advisorCatchup).toBe(false)

    applyFrame(state, { type: 'advisor_catchup_start', advisors: ['reviewer'] })
    applySnapshot(state, { isStreaming: false, isSettled: true })
    expect(state.status.advisorCatchup).toBe(false)

    // 存活上界保护：丢失结束帧超界后不再永久钉死忙态与卡死恢复
    applyFrame(state, { type: 'advisor_catchup_start', advisors: ['reviewer'] })
    const realNow = Date.now()
    state.status.advisorCatchupStartedAt = realNow - STALE_TOOL_MS - 1000
    state.lastFrameAt = realNow - STALE_TOOL_MS - 1000
    expect(hasLiveWork(fakeSession)).toBe(false)
    expect(isSessionBusy(fakeSession)).toBe(true)

    state.status.advisorCatchupStartedAt = realNow - STALE_BUSY_MS - 1000
    state.lastFrameAt = realNow - STALE_BUSY_MS - 1000
    expect(isSessionBusy(fakeSession)).toBe(false)

    state.status.streaming = true
    state.status.advisorCatchupStartedAt = now - TURN_STALL_TIMEOUT_MS - 1000
    state.lastFrameAt = now - TURN_STALL_TIMEOUT_MS - 1000
    expect(
      diagnoseTurnStall(
        fakeSession,
        {
          generation: 1,
          startedAt: now - TURN_STALL_TIMEOUT_MS - 1000,
          lastProgressAt: now - TURN_STALL_TIMEOUT_MS - 1000,
          responded: true,
          active: true,
        },
        now,
      )?.kind,
    ).toBe('streaming')
  })

  it('auto_compaction_start 区分空闲冷恢复压缩与上下文上限压缩', () => {
    const state = createTranscriptState()
    applyFrame(state, { type: 'auto_compaction_start', reason: 'idle', action: 'spotlight' })
    expect(state.messages.at(-1)?.text).toBe(i18n.global.t('omp.engineCompactIdleRunning'))

    applyFrame(state, { type: 'auto_compaction_start', reason: 'threshold', action: 'remote' })
    expect(state.messages.at(-1)?.text).toBe(i18n.global.t('omp.engineCompactRunning'))
  })

  it('欢迎态命令与子命令清单覆盖 19.5 的 compact / shake / handoff --local', () => {
    const handoff = BUILTIN_SLASH_COMMANDS.find((cmd) => cmd.name === 'handoff')
    expect(handoff?.hint).toContain('--local')

    const compactSubs = OMP_SUBCOMMAND_GROUPS.compact.subcommands.map((item) => item.name)
    expect(compactSubs).toEqual(expect.arrayContaining(['remote', 'snapcompact', 'handoff', 'spotlight', 'shake', 'smolscan', 'soft']))

    const shakeSubs = OMP_SUBCOMMAND_GROUPS.shake.subcommands.map((item) => item.name)
    expect(shakeSubs).toEqual(['elide', 'images', 'thinking'])
  })
})
