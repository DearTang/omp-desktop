import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import EvolutionPanel from '@/views/settings/components/EvolutionPanel.vue'
import { i18n } from '@/languages'
import {
  evolutionApply,
  evolutionAutoState,
  evolutionBlocklist,
  evolutionDisable,
  evolutionListSuggestions,
  evolutionReject,
  evolutionScan,
  evolutionSetEnabled,
  evolutionStatus,
} from '@/api/omp/commands'
import { distillCandidates } from '@/services/omp/evolution'
import type { EvolutionSuggestion } from '@/api/omp/types'

vi.mock('@/api/omp/bridge', () => ({
  isTauriRuntime: () => true,
  canInvokeCommands: () => true,
}))

vi.mock('@/api/omp/commands', () => ({
  evolutionStatus: vi.fn(),
  evolutionScan: vi.fn(),
  evolutionSetEnabled: vi.fn(),
  evolutionListSuggestions: vi.fn(),
  evolutionSaveSuggestions: vi.fn(),
  evolutionApply: vi.fn(),
  evolutionReject: vi.fn(),
  evolutionDisable: vi.fn(),
  evolutionAutoState: vi.fn(),
  evolutionBlocklist: vi.fn(),
}))

// 蒸馏会拉起一次性 omp 会话（真实子进程）：面板测试只关心「草案怎么呈现」，
// 这里直接给固定输出，避免测试依赖本机 omp 安装。
vi.mock('@/services/omp/evolution', () => ({
  distillCandidates: vi.fn(),
}))

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

const status = {
  enabled: true,
  lastScanAt: 0,
  scannedFiles: 12,
  totalRecords: 34,
  suggestionCount: 1,
  sessionsDir: 'C:\\Users\\me\\.omp\\agent\\sessions',
}

function suggestion(overrides: Partial<EvolutionSuggestion> = {}): EvolutionSuggestion {
  return {
    id: 'evo-user-evolved-bash',
    fp: '|head::abc',
    scope: 'user',
    kind: 'evolved',
    anchor: '## Shell 与命令执行',
    text: 'Windows CMD 无 head/tail/grep/sed；文本检索用 findstr。',
    rationale: '3 个会话 5 次命中',
    status: 'proposed',
    createdAt: 0,
    appliedAt: 0,
    targetPath: '',
    lineNo: 0,
    evidence: [],
    ...overrides,
  }
}

function mountPanel() {
  return mount(EvolutionPanel, { global: { plugins: [i18n, ElementPlus] } })
}

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  vi.mocked(evolutionStatus).mockReset().mockResolvedValue(status)
  vi.mocked(evolutionListSuggestions)
    .mockReset()
    .mockResolvedValue({ items: [suggestion()], rejectedFps: [] })
  vi.mocked(evolutionScan).mockReset()
  vi.mocked(distillCandidates).mockReset()
  vi.mocked(evolutionApply).mockReset()
  vi.mocked(evolutionReject).mockReset().mockResolvedValue(undefined)
  vi.mocked(evolutionSetEnabled).mockReset().mockResolvedValue(undefined)
  vi.mocked(evolutionDisable).mockReset().mockResolvedValue(undefined)
  vi.mocked(evolutionAutoState).mockReset().mockResolvedValue({
    enabled: false,
    lastRunDate: '',
    lastSummary: '',
    lastError: '',
    due: false,
  })
  vi.mocked(evolutionBlocklist).mockReset().mockResolvedValue([])
})

describe('自进化面板', () => {
  it('挂载后加载状态与待审阅建议', async () => {
    const wrapper = mountPanel()
    await flushPromises()

    expect(evolutionStatus).toHaveBeenCalled()
    expect(evolutionListSuggestions).toHaveBeenCalled()
    // 建议正文在 textarea 的 value 里（不是文本节点）
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toContain(
      'Windows CMD 无 head',
    )
    expect(wrapper.text()).toContain('C:\\Users\\me\\.omp\\agent\\sessions')
    expect(wrapper.text()).toContain('待审阅（1）')
  })

  it('扫描结果同时给出候选证据与命中分布', async () => {
    vi.mocked(evolutionScan).mockResolvedValue({
      candidates: [
        {
          fp: '|head::abc',
          occurrences: 5,
          sessions: 3,
          days: 2,
          firstSeen: 0,
          lastSeen: 0,
          samples: [{ cmd: 'dir | head', err: "'head' 不是内部或外部命令", ts: 0, cwd: 'F:/p' }],
        },
      ],
      scannedFiles: 12,
      skippedFiles: 0,
      totalRecords: 34,
      currentOmpVersion: '19.4.1',
      versionFilterComplete: true,
    })

    const wrapper = mountPanel()
    await flushPromises()
    const scanButton = wrapper.findAll('button').find((button) => button.text().includes('扫描会话'))
    expect(scanButton).toBeTruthy()
    await scanButton!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('dir | head')
    expect(wrapper.text()).toContain("'head' 不是内部或外部命令")
  })

  it('拒绝后重新拉取列表（拒绝项不再出现）', async () => {
    const wrapper = mountPanel()
    await flushPromises()
    vi.mocked(evolutionListSuggestions).mockResolvedValue({
      items: [suggestion({ status: 'rejected' })],
      rejectedFps: ['|head::abc'],
    })

    const rejectButton = wrapper.findAll('button').find((button) => button.text().includes('拒绝'))
    await rejectButton!.trigger('click')
    await flushPromises()

    expect(evolutionReject).toHaveBeenCalledWith('evo-user-evolved-bash')
    // rejected 状态不进入「待审阅」区块
    expect(wrapper.text()).not.toContain('待审阅（1）')
  })

  it('同一指纹的两条草案各自独立渲染与改写（不能因 fp 相同被合并）', async () => {
    // 同一证据可能同时产出 user/project 两条建议：id 不同、fp 相同。
    // v-for 若按 fp 做 key，两条会共用同一个 DOM 节点，改写会串到对方身上。
    vi.mocked(evolutionScan).mockResolvedValue({
      candidates: [
        {
          fp: '|head::abc',
          occurrences: 5,
          sessions: 3,
          days: 2,
          firstSeen: 0,
          lastSeen: 0,
          samples: [],
        },
      ],
      scannedFiles: 1,
      skippedFiles: 0,
      totalRecords: 1,
      currentOmpVersion: '19.4.1',
      versionFilterComplete: true,
    })
    vi.mocked(distillCandidates).mockResolvedValue([
      { ...suggestion(), id: 'evo-user-evolved-same', scope: 'user' },
      { ...suggestion(), id: 'evo-project-evolved-same', scope: 'project' },
    ])
    const wrapper = mountPanel()
    await flushPromises()

    const generateButton = wrapper.findAll('button').find((button) => button.text().includes('生成建议'))
    await generateButton!.trigger('click')
    await flushPromises()

    // 只看「规则草案」区块：待审阅区还有一条既有建议，同样带 .evo-editor
    const draftSection = wrapper
      .findAll('.evo-section')
      .find((section) => section.text().includes('规则草案'))
    const editors = draftSection!.findAll('.evo-editor textarea')
    expect(editors).toHaveLength(2)

    await editors[0].setValue('用户级改写')
    await flushPromises()

    expect((editors[0].element as HTMLTextAreaElement).value).toBe('用户级改写')
    expect((editors[1].element as HTMLTextAreaElement).value).toBe(suggestion().text)
  })

  it('未加载到状态时切换开关会重新拉取，而不是拼一个残缺状态对象', async () => {
    vi.mocked(evolutionStatus).mockRejectedValueOnce(new Error('首次读取失败'))
    const wrapper = mountPanel()
    await flushPromises()

    await wrapper.get('.my-toggle__track').trigger('click')
    await flushPromises()

    expect(evolutionSetEnabled).toHaveBeenCalledWith(true)
    // enabled 之外还要拿回会话目录/统计，否则面板一直显示空白
    expect(evolutionStatus).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('C:\\Users\\me\\.omp\\agent\\sessions')
  })

  it('丢弃草案会同时清掉改写缓存（同一 id 的下一批草案不该继承旧改写）', async () => {
    vi.mocked(evolutionScan).mockResolvedValue({
      candidates: [
        {
          fp: '|head::abc',
          occurrences: 5,
          sessions: 3,
          days: 2,
          firstSeen: 0,
          lastSeen: 0,
          samples: [],
        },
      ],
      scannedFiles: 1,
      skippedFiles: 0,
      totalRecords: 1,
      currentOmpVersion: '19.4.1',
      versionFilterComplete: true,
    })
    vi.mocked(distillCandidates).mockResolvedValue([suggestion()])
    const wrapper = mountPanel()
    await flushPromises()

    const generateButton = wrapper.findAll('button').find((button) => button.text().includes('生成建议'))
    await generateButton!.trigger('click')
    await flushPromises()
    await wrapper.get('.evo-editor textarea').setValue('改写后的规则')

    const discardButton = wrapper.findAll('button').find((button) => button.text().includes('丢弃'))
    await discardButton!.trigger('click')
    await flushPromises()

    await generateButton!.trigger('click')
    await flushPromises()
    expect((wrapper.get('.evo-editor textarea').element as HTMLTextAreaElement).value).toBe(
      suggestion().text,
    )
  })

  it('接受时把用户改写后的正文一并传给写入命令', async () => {
    vi.mocked(evolutionApply).mockResolvedValue({
      kind: 'evolved',
      scope: 'user',
      exists: true,
      readable: true,
      path: 'C:\\Users\\me\\.omp\\agent\\AGENTS.evolved.md',
      revision: 'rev1',
      content: 'x',
    })
    const wrapper = mountPanel()
    await flushPromises()

    const textarea = wrapper.get('textarea').element as HTMLTextAreaElement
    await wrapper.get('textarea').setValue('改写后的规则')
    expect(textarea.value).toBe('改写后的规则')

    const acceptButton = wrapper.findAll('button').find((button) => button.text().includes('接受'))
    await acceptButton!.trigger('click')
    await flushPromises()

    expect(evolutionApply).toHaveBeenCalledWith(
      'evo-user-evolved-bash',
      undefined,
      '改写后的规则',
    )
  })

  it('重复接受已被 Rust 拒绝时提示「已写入」而不是报错', async () => {
    vi.mocked(evolutionApply).mockRejectedValue(new Error('该建议已写入，无需重复操作'))
    const wrapper = mountPanel()
    await flushPromises()

    const acceptButton = wrapper.findAll('button').find((button) => button.text().includes('接受'))
    await acceptButton!.trigger('click')
    await flushPromises()

    // 关键区别：走 info 文案而不是 actionFailed
    expect(wrapper.text()).not.toContain('动作失败')
  })

  it('已生效规则展示版本与应用前后统计', async () => {
    vi.mocked(evolutionListSuggestions).mockResolvedValue({
      items: [suggestion({
        status: 'applied', appliedAt: Date.now(), appliedAppBuild: '2.2.1-123', appliedOmpVersion: '19.4.1',
        impact: { beforeCount: 8, afterCount: 2, beforePerDay: 8 / 7, afterPerDay: 2 / 7, changePercent: 75, beforeDays: 7, afterDays: 7 },
      })],
      rejectedFps: [],
    })
    const wrapper = mountPanel()
    await flushPromises()
    expect(wrapper.text()).toContain('2.2.1-123')
    expect(wrapper.text()).toContain('19.4.1')
    expect(wrapper.text()).toContain('应用前后统计')
    expect(wrapper.text()).toContain('日均下降 75%')
  })

  it('关闭开关时调用启停命令', async () => {
    const wrapper = mountPanel()
    await flushPromises()
    const toggle = wrapper.get('.my-toggle__track')
    await toggle.trigger('click')
    await flushPromises()

    expect(evolutionSetEnabled).toHaveBeenCalledWith(false)
  })

  it('建议库读取失败时把错误显示出来，而不是伪装成「没有已生效规则」', async () => {
    // suggestions.json 损坏时规则其实还在 AGENTS.evolved.md 里生效：
    // 静默空表会让用户以为规则没了，而真正的问题是读不到状态
    vi.mocked(evolutionListSuggestions).mockRejectedValue(
      new Error('演化建议文件已损坏（suggestions.json）：expected value'),
    )
    const wrapper = mountPanel()
    await flushPromises()

    expect(wrapper.text()).toContain('演化建议文件已损坏')
    // 不能把「读不到」渲染成「一条都没有」：已生效区块不出现，但错误必须可见
    expect(wrapper.text()).not.toContain('已生效规则（0）')
  })

  it('已生效规则缺失原文时停用报错并保持原状', async () => {
    vi.mocked(evolutionListSuggestions).mockResolvedValue({
      items: [suggestion({ status: 'applied', lineNo: 3, targetPath: 'C:\\x\\AGENTS.evolved.md' })],
      rejectedFps: [],
    })
    vi.mocked(evolutionDisable).mockRejectedValue(
      new Error('C:\\x\\AGENTS.evolved.md 里找不到这条规则的原文，可能被手工改过；文件里残留的那一行请手动清理'),
    )
    const wrapper = mountPanel()
    await flushPromises()
    expect(wrapper.text()).toContain('已生效规则（1）')

    const disableButton = wrapper.findAll('button').find((button) => button.text().includes('停用'))
    await disableButton!.trigger('click')
    await flushPromises()

    // 后端报错时必须把原因带回命令调用现场（toast 走 ElMessage 挂到 body，
    // wrapper.text() 拿不到；真实断言点是「失败了并且重新拉了服务端真值」）
    expect(evolutionDisable).toHaveBeenCalledWith('evo-user-evolved-bash', undefined)
    // 失败后回到服务端真值，不停在一个没发生过的状态上
    expect(evolutionListSuggestions).toHaveBeenCalledTimes(2)
    // 面板仍显示这条已生效规则（mock 一直是 applied）
    expect(wrapper.text()).toContain('已生效规则（1）')
  })
})
