import { describe, expect, it } from 'vitest'
import { extractJsonArray, unwrapJson, toSuggestion } from '@/services/omp/evolution'
import type { EvolutionCandidate } from '@/api/omp/types'

const candidate: EvolutionCandidate = {
  fp: '|head::1j6uu0d',
  occurrences: 5,
  sessions: 3,
  days: 2,
  firstSeen: 1,
  lastSeen: 2,
  samples: [{ cmd: 'dir | head', err: "'head' 不是内部或外部命令", ts: 1, cwd: 'F:/p', ompVersion: '18.12.2', appBuild: 'build-1' }],
  unknownVersionIncluded: false,
}

describe('演化蒸馏输出的读侧解析', () => {
  it('剥掉代码围栏后取出数组', () => {
    const wrapped = '```json\n[{"fp":"x","text":"t"}]\n```'
    expect(unwrapJson(wrapped)).toBe('[{"fp":"x","text":"t"}]')
  })

  it('从前后夹带解释文字的输出里提取第一个完整数组', () => {
    const noisy = '好的，规则如下：\n[{"fp":"a","text":"t"}]\n希望有用。'
    expect(extractJsonArray(noisy)).toEqual([{ fp: 'a', text: 't' }])
  })

  it('数组内的字符串含括号时不被截断', () => {
    const nested = '[{"text":"用 findstr 或 powershell -NoProfile"}]'
    expect(extractJsonArray(nested)).toEqual([{ text: '用 findstr 或 powershell -NoProfile' }])
  })

  it('没有数组时返回 null（调用方按失败处理，不做任何写盘）', () => {
    expect(extractJsonArray('我建议直接改提示词')).toBeNull()
    expect(extractJsonArray('[{"text":"未闭合')).toBeNull()
  })

  it('缺失字段按默认值补齐，目标文件固定为自进化专属文件', () => {
    const suggestion = toSuggestion({ fp: candidate.fp, text: '  Windows 无 head  ' }, candidate)
    expect(suggestion).not.toBeNull()
    expect(suggestion!.scope).toBe('user')
    // 无论模型说什么，写入目标都收敛到 evolved —— 写手写 AGENTS.md 会覆盖用户正文
    expect(suggestion!.kind).toBe('evolved')
    expect(suggestion!.text).toBe('Windows 无 head')
    expect(suggestion!.id).toBe(`evo-user-evolved-${candidate.fp.replace(/[^\w-]/g, '-')}`)
    expect(suggestion!.lineNo).toBe(0)
    expect(suggestion!.evidence).toEqual(candidate.samples)
    expect(suggestion!.appliedAppBuild).toBe('')
    expect(suggestion!.appliedOmpVersion).toBe('')
  })

  it('手动证据只取当前候选最多 3 条，不采信模型伪造样本', () => {
    const samples = [1, 2, 3, 4].map((ts) => ({
      cmd: `cmd-${ts}`,
      err: `err-${ts}`,
      ts,
      cwd: 'F:/p',
      ompVersion: '18.12.2',
      appBuild: 'build-1',
    }))
    const suggestion = toSuggestion(
      { text: 'Windows 无 head', evidence: [{ cmd: 'forged', err: 'forged' }] },
      { ...candidate, samples },
    )
    expect(suggestion!.evidence).toEqual(samples.slice(0, 3))
    expect(suggestion!.evidence).not.toContainEqual({ cmd: 'forged', err: 'forged' })
  })

  it('正文为空或非对象时返回 null', () => {
    expect(toSuggestion({ fp: candidate.fp, text: '   ' }, candidate)).toBeNull()
    expect(toSuggestion('not an object', candidate)).toBeNull()
  })

  it('指纹以候选为准，不采信模型自己编的 fp', () => {
    // 调用方已按 fp 找到 candidate；模型再写一个别的指纹只会让 Rust 侧
    // 「指纹必须在候选集内」整条丢弃。这里必须收敛回候选的指纹。
    const suggestion = toSuggestion(
      { fp: 'hallucinated-fp', text: 'Windows 无 head' },
      candidate,
    )
    expect(suggestion!.fp).toBe(candidate.fp)
    expect(suggestion!.id).toContain(candidate.fp.replace(/[^\w-]/g, '-'))
  })
})
