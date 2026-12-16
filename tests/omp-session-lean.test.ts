import { describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import {
  LEAN_ALLOWED_TOOLS,
  LEAN_CLI_FLAGS,
  isLeanSkippedInjection,
  resolveLeanSessionArgs,
} from '@/services/omp/session-lean'
import {
  carryThinkingLevelAfterSwitch,
  carryThinkingLevelToModel,
  isLeanThinkingManuallyOverridden,
  leanDefaultThinkingOf,
  leanThinkingSwitchOf,
} from '@/services/omp/thinking-levels'
import { parseThinkingSpec } from '@/services/omp/transcript'
import type { OmpModelInfo, OmpThinkingSpec } from '@/api/omp/types'
import type { OmpSession } from '@/services/omp/rpc-client'
import { useOmpSessionFlagsStore } from '@/stores/modules/omp-session-flags'

function model(id: string, reasoning: boolean, thinking?: unknown): OmpModelInfo {
  return {
    id,
    provider: 'p',
    reasoning,
    thinking: parseThinkingSpec(thinking) ?? (thinking as OmpThinkingSpec | undefined),
  }
}

const LEAN_MODEL = model('m', true, {
  mode: 'effort',
  efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
})
const NO_MEDIUM_MODEL = model('glm', true, {
  mode: 'effort',
  efforts: ['high', 'max'],
  defaultLevel: 'max',
})

function fakeSession(thinkingLevel: string, modelSelector = 'p/m') {
  const setThinkingLevel = vi.fn(async () => undefined)
  const session = {
    setThinkingLevel,
    state: { status: { thinkingLevel, model: modelSelector } },
  } as unknown as Pick<OmpSession, 'setThinkingLevel' | 'state'>
  return { session, setThinkingLevel }
}

describe('resolveLeanSessionArgs：精简模式启动参数', () => {
  it('固定使用 6 个基础工具白名单 + 关技能/扩展/LSP + MCP 全禁', () => {
    const args = resolveLeanSessionArgs(LEAN_MODEL)
    expect(args.cliFlags).toEqual([...LEAN_CLI_FLAGS])
    expect(args.allowedTools).toEqual([...LEAN_ALLOWED_TOOLS])
    expect(args.allowedTools).toEqual(['read', 'edit', 'write', 'bash', 'grep', 'glob'])
    expect(args.mcpAllowed).toEqual([])
    expect(args.thinking).toBe('medium')
  })

  it('思考档按模型支持清单就近归一化；模型信息缺失时回落 medium', () => {
    expect(resolveLeanSessionArgs(NO_MEDIUM_MODEL).thinking).toBe('high')
    expect(resolveLeanSessionArgs(null).thinking).toBe('medium')
    expect(resolveLeanSessionArgs(undefined).thinking).toBe('medium')
  })

  it('明确不支持思考的模型不下发 thinking', () => {
    const plain = model('plain', false)
    const args = resolveLeanSessionArgs(plain)
    expect(args.thinking).toBeUndefined()
    expect(leanDefaultThinkingOf(plain)).toBeNull()
    expect(leanDefaultThinkingOf(LEAN_MODEL)).toBe('medium')
  })

  it('只跳过引用 ask 工具的注入段', () => {
    expect(isLeanSkippedInjection('askTool')).toBe(true)
    expect(isLeanSkippedInjection('challengeGate')).toBe(true)
    expect(isLeanSkippedInjection('outputLanguage')).toBe(false)
  })
})

describe('精简会话的思考档判定', () => {
  it('手动覆盖以模型精简默认档为基准', () => {
    expect(isLeanThinkingManuallyOverridden('medium', [LEAN_MODEL], 'p/m')).toBe(false)
    expect(isLeanThinkingManuallyOverridden('high', [LEAN_MODEL], 'p/m')).toBe(true)
    expect(isLeanThinkingManuallyOverridden('high', [NO_MEDIUM_MODEL], 'p/glm')).toBe(false)
    expect(isLeanThinkingManuallyOverridden('max', [NO_MEDIUM_MODEL], 'p/glm')).toBe(true)
    expect(isLeanThinkingManuallyOverridden('', [LEAN_MODEL], 'p/m')).toBe(false)
  })

  it('切模型时精简会话忽略模型档案，未手调保持归一化 medium', async () => {
    const { session, setThinkingLevel } = fakeSession('low')
    await carryThinkingLevelToModel(session, 'p/m', {
      available: [LEAN_MODEL],
      touched: true,
      defaultThinking: 'max',
      profiles: { 'p/m': { thinkingLevel: 'max' } },
      lean: true,
      leanManualOverride: false,
    })
    expect(setThinkingLevel).toHaveBeenCalledWith('medium')
  })

  it('切模型时精简会话手调过则就近迁移保留', async () => {
    // 新模型只支持 minimal/low/medium/high/max：xhigh 手调档降级到不超过它的最高档 high
    const capped = model('capped', true, {
      mode: 'effort',
      efforts: ['minimal', 'low', 'medium', 'high', 'max'],
    })
    const { session, setThinkingLevel } = fakeSession('xhigh')
    await carryThinkingLevelToModel(session, 'p/capped', {
      available: [capped],
      touched: true,
      defaultThinking: 'medium',
      profiles: null,
      lean: true,
      leanManualOverride: true,
    })
    expect(setThinkingLevel).toHaveBeenCalledWith('high')
  })

  it('精简标记 store copy 同步派生会话且不复制未标记源会话', async () => {
    setActivePinia(createPinia())
    const store = useOmpSessionFlagsStore()
    store.ids = ['source']
    store.loaded = true
    await store.copy('source', 'derived')
    expect(store.has('derived')).toBe(true)
    await store.copy('unmarked', 'other')
    expect(store.has('other')).toBe(false)
  })

  it('精简标记 store move 迁移旧 id 而不留下悬空条目', async () => {
    setActivePinia(createPinia())
    const store = useOmpSessionFlagsStore()
    store.ids = ['old', 'keep']
    store.loaded = true
    await store.move('old', 'new')
    expect(store.has('old')).toBe(false)
    expect(store.has('new')).toBe(true)
    expect(store.has('keep')).toBe(true)
    // 源未标记：不凭空造一条
    await store.move('missing', 'other')
    expect(store.has('other')).toBe(false)
  })

  it('快照必须在 setModel 之前取：切换后补拉状态不能改变手调判定', async () => {
    // 复现真实时序：setModel 成功后 omp 补拉 get_state，status 变成新模型与其档位。
    // 若实现先切换再判定，xhigh 手调档会被误判成「未手调」并被压回 medium。
    const capped = model('capped', true, {
      mode: 'effort',
      efforts: ['minimal', 'low', 'medium', 'high', 'max'],
    })
    const session = {
      lean: true,
      state: { status: { thinkingLevel: 'xhigh', model: 'p/m' }, models: [LEAN_MODEL] },
      setThinkingLevel: vi.fn(async () => undefined),
    }
    const snapshot = leanThinkingSwitchOf(session, [LEAN_MODEL])
    expect(snapshot).toEqual({ lean: true, manualOverride: true, thinking: 'xhigh' })
    // 模拟切换后的状态补拉：模型与档位都变成新模型上报的值
    session.state = { status: { thinkingLevel: 'medium', model: 'p/capped' }, models: [capped] }
    await carryThinkingLevelAfterSwitch(session, 'p/capped', snapshot, {
      available: [capped],
      touched: true,
      defaultThinking: 'medium',
      profiles: null,
    })
    // 手调档保留（就近迁移到新模型支持的 high），而不是被当成默认 medium
    expect(session.setThinkingLevel).toHaveBeenCalledWith('high')
  })

  it('非精简会话快照不启用精简规则', () => {
    const session = {
      lean: false,
      state: { status: { thinkingLevel: 'xhigh', model: 'p/m' } },
    }
    expect(leanThinkingSwitchOf(session, [LEAN_MODEL])).toEqual({
      lean: false,
      manualOverride: false,
      thinking: 'xhigh',
    })
  })

  it('切模型时精简会话不支持思考则不改', async () => {
    const { session, setThinkingLevel } = fakeSession('medium')
    await carryThinkingLevelToModel(session, 'p/plain', {
      available: [model('plain', false)],
      touched: true,
      defaultThinking: 'medium',
      profiles: null,
      lean: true,
      leanManualOverride: false,
    })
    expect(setThinkingLevel).not.toHaveBeenCalled()
  })
})
