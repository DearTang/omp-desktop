/**
 * 会话规则（会话记忆 + 路径护栏）：按项目维护条目、按会话挂载，启动时合成注入文本。
 * 覆盖存储落盘、项目隔离、挂载读写、临时键迁移、护栏允许列表合并，以及注入文本的压平与自愈。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import {
  PENDING_SESSION_ID,
  claimPendingSessionMemories,
  composeSessionMemoryPrompt,
  createGuardrail,
  createMemory,
  deleteGuardrail,
  deleteMemory,
  guardAllowListFor,
  guardrailIdsOf,
  listGuardrailsOf,
  listMemoriesOf,
  memoryIdsOf,
  pruneSessionMemories,
  pruneSessionMemoriesForProject,
  rekeySessionMemories,
  resetSessionMemoriesForTest,
  sessionMemoryPromptFor,
  setSessionGuardrails,
  setSessionMemories,
  updateGuardrail,
  updateMemory,
} from '@/services/omp/session-memories'
import { guardInjectionFor } from '@/views/workbench/components/guard-injection'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import SessionMemoriesPanel from '@/views/workbench/components/SessionMemoriesPanel.vue'

const overlayMocks = vi.hoisted(() => ({
  confirmDialog: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, confirmDialog: overlayMocks.confirmDialog, toast: overlayMocks.toast }
})

setupMyUII18n(i18n)
// 顺序约束：必须先卸载组件、再清空 body（afterEach 逆序执行，后注册的先跑），
// 所以清空钩子要注册在 enableAutoUnmount 之前。myui v1.47.x 的弹层基于 Reka Portal，
// 传送内容以 Fragment 直接落在 body；先清空再卸载会让 Vue 的 removeFragment 拿到
// 已脱离 DOM 的锚点而抛错（Cannot read properties of null (reading 'nextSibling')）。
afterEach(() => {
  document.body.innerHTML = ''
})
enableAutoUnmount(afterEach)

const PROJECT = 'F:\\work\\demo'
const OTHER = 'F:\\work\\other'

beforeEach(() => {
  // 护栏注入要读 projects store（附加目录），每次换一个干净的 pinia，
  // 免得上一个用例写进的 extraDirs 漏到下一个用例里
  setActivePinia(createPinia())
  localStorage.clear()
  resetSessionMemoriesForTest()
  overlayMocks.confirmDialog.mockReset()
  overlayMocks.toast.mockReset()
})

/* ---------- 记忆条目 CRUD ---------- */

describe('会话记忆条目（按项目隔离）', () => {
  it('增删改查按项目隔离，互不串档', () => {
    const a = createMemory(PROJECT, '只改 A', '仅修改 packages/a/')
    createMemory(OTHER, '只改 B', '仅修改 packages/b/')

    expect(listMemoriesOf(PROJECT).map((item) => item.name)).toEqual(['只改 A'])
    expect(listMemoriesOf(OTHER).map((item) => item.name)).toEqual(['只改 B'])
    expect(listMemoriesOf('F:\\work\\空项目')).toEqual([])

    expect(updateMemory(PROJECT, a!.id, { name: '只改 A（改）', body: '仅修改 packages/a/ 与 docs/' })).toBe(true)
    expect(listMemoriesOf(PROJECT)[0].name).toBe('只改 A（改）')
    expect(updateMemory(OTHER, a!.id, { name: '串档', body: 'x' })).toBe(false)

    expect(deleteMemory(PROJECT, a!.id)).toBe(true)
    expect(listMemoriesOf(PROJECT)).toEqual([])
    expect(deleteMemory(PROJECT, a!.id)).toBe(false)
  })

  it('名称或正文为空视为无效输入，不落盘', () => {
    expect(createMemory(PROJECT, '  ', '正文')).toBeNull()
    expect(createMemory(PROJECT, '名称', '   ')).toBeNull()
    expect(createMemory('', '名称', '正文')).toBeNull()
    expect(listMemoriesOf(PROJECT)).toEqual([])
  })

  it('删除条目会同步摘掉所有会话上的勾选', () => {
    const shared = createMemory(PROJECT, '共享', '两条会话都用')!
    const keep = createMemory(PROJECT, '保留', '另一条')!
    setSessionMemories('s1', [shared.id, keep.id])
    setSessionMemories('s2', [shared.id])

    deleteMemory(PROJECT, shared.id)

    expect(memoryIdsOf('s1')).toEqual([keep.id])
    expect(memoryIdsOf('s2')).toEqual([])
  })
})

/* ---------- 路径护栏条目 ---------- */

describe('路径护栏条目', () => {
  it('增删改查按项目隔离，路径去空行去重', () => {
    const g = createGuardrail(PROJECT, '只改 A', ['packages/a/**', '  ', 'packages/a/**', 'docs/**'])!
    createGuardrail(OTHER, '只改 B', ['packages/b/**'])

    expect(g!.allow).toEqual(['packages/a/**', 'docs/**'])
    expect(listGuardrailsOf(PROJECT).map((item) => item.name)).toEqual(['只改 A'])
    expect(listGuardrailsOf(OTHER).map((item) => item.name)).toEqual(['只改 B'])

    expect(updateGuardrail(PROJECT, g!.id, { name: '只改 A2', allow: ['src/**'] })).toBe(true)
    expect(listGuardrailsOf(PROJECT)[0].allow).toEqual(['src/**'])
    expect(updateGuardrail(OTHER, g!.id, { name: '串档', allow: ['x'] })).toBe(false)

    expect(deleteGuardrail(PROJECT, g!.id)).toBe(true)
    expect(listGuardrailsOf(PROJECT)).toEqual([])
  })

  it('名称为空或路径为空时不落盘', () => {
    expect(createGuardrail(PROJECT, '  ', ['a'])).toBeNull()
    expect(createGuardrail(PROJECT, '名', [])).toBeNull()
    expect(createGuardrail(PROJECT, '名', ['', '   '])).toBeNull()
    expect(listGuardrailsOf(PROJECT)).toEqual([])
  })

  it('删除护栏会同步摘掉所有会话上的勾选', () => {
    const g = createGuardrail(PROJECT, '只改 A', ['packages/a/**'])!
    setSessionGuardrails('s1', [g!.id])

    deleteGuardrail(PROJECT, g!.id)

    expect(guardrailIdsOf('s1')).toEqual([])
  })

  it('合并多���护栏的允许列表，去重保序；无护栏则空数组（= 不装扩展）', () => {
    const a = createGuardrail(PROJECT, 'A', ['packages/a/**', 'docs/**'])!
    const b = createGuardrail(PROJECT, 'B', ['docs/**', 'src/**'])!
    createGuardrail(PROJECT, 'C', ['never/**'])
    createGuardrail(OTHER, '别的项目', ['other/**'])

    setSessionGuardrails('s1', [a!.id, b!.id])
    expect(guardAllowListFor('s1', PROJECT)).toEqual(['packages/a/**', 'docs/**', 'src/**'])

    setSessionGuardrails('s2', [])
    expect(guardAllowListFor('s2', PROJECT)).toEqual([])
    // 别的项目的护栏不参与本项目
    setSessionGuardrails('s1', [])
    expect(guardAllowListFor('s1', OTHER)).toEqual([])
  })

  it('护栏被删后允许列表自愈（读时按现存条目解析）', () => {
    const a = createGuardrail(PROJECT, 'A', ['packages/a/**'])!
    setSessionGuardrails('s1', [a!.id])
    expect(guardAllowListFor('s1', PROJECT)).toEqual(['packages/a/**'])

    deleteGuardrail(PROJECT, a!.id)
    expect(guardAllowListFor('s1', PROJECT)).toEqual([])
  })
})

/* ---------- 挂载关系 ---------- */

describe('挂载关系（按会话）', () => {
  it('两段独立；两段都空时键被删掉', () => {
    const m = createMemory(PROJECT, '记忆', '正文')!
    const g = createGuardrail(PROJECT, '护栏', ['packages/a/**'])!

    setSessionMemories('s1', [m!.id])
    setSessionGuardrails('s1', [g!.id])
    expect(memoryIdsOf('s1')).toEqual([m!.id])
    expect(guardrailIdsOf('s1')).toEqual([g!.id])

    setSessionMemories('s1', [])
    setSessionGuardrails('s1', [])
    const raw = JSON.parse(localStorage.getItem('ompdesktop-session-memories') ?? '{}')
    expect(raw.bySession.s1).toBeUndefined()
  })

  it('重复 id 去重，无关 id 保持原序', () => {
    const a = createMemory(PROJECT, 'A', 'a')!
    const b = createMemory(PROJECT, 'B', 'b')!
    setSessionMemories('s1', [b!.id, a!.id, b!.id])
    expect(memoryIdsOf('s1')).toEqual([b!.id, a!.id])
  })

  it('会话被彻底删除时清掉挂载关系，条目留给别的会话复用', () => {
    const m = createMemory(PROJECT, '记忆', '正文')!
    setSessionMemories('s1', [m!.id])

    pruneSessionMemories('s1')

    expect(memoryIdsOf('s1')).toEqual([])
    expect(listMemoriesOf(PROJECT).map((entry) => entry.id)).toEqual([m!.id])
  })

  it('项目被彻底删除时条目与所有挂载一并清掉', () => {
    const a = createMemory(PROJECT, 'A', 'a')!
    const b = createMemory(OTHER, 'B', 'b')!
    const ga = createGuardrail(PROJECT, 'GA', ['packages/a/**'])!
    const gb = createGuardrail(OTHER, 'GB', ['packages/b/**'])!
    setSessionMemories('s1', [a!.id, b!.id])
    setSessionGuardrails('s1', [ga!.id, gb!.id])

    pruneSessionMemoriesForProject(PROJECT)

    expect(listMemoriesOf(PROJECT)).toEqual([])
    expect(listGuardrailsOf(PROJECT)).toEqual([])
    expect(memoryIdsOf('s1')).toEqual([b!.id])
    expect(guardrailIdsOf('s1')).toEqual([gb!.id])
  })
})

/* ---------- 临时键迁移（new-<ts> → 会话文件 id） ---------- */

describe('挂载键迁移', () => {
  it('两段都随键搬家', () => {
    const m = createMemory(PROJECT, '记忆', '正文')!
    const g = createGuardrail(PROJECT, '护栏', ['packages/a/**'])!
    setSessionMemories('new-1700000000000', [m!.id])
    setSessionGuardrails('new-1700000000000', [g!.id])

    rekeySessionMemories('new-1700000000000', 'file-id-1')

    expect(memoryIdsOf('file-id-1')).toEqual([m!.id])
    expect(guardrailIdsOf('file-id-1')).toEqual([g!.id])
    expect(memoryIdsOf('new-1700000000000')).toEqual([])
  })

  it('目标键已有挂载时不覆盖（那是另一份真实数据）', () => {
    const a = createMemory(PROJECT, 'A', 'a')!
    const b = createMemory(PROJECT, 'B', 'b')!
    setSessionMemories('new-1', [a!.id])
    setSessionMemories('file-id-1', [b!.id])

    rekeySessionMemories('new-1', 'file-id-1')

    expect(memoryIdsOf('file-id-1')).toEqual([b!.id])
  })

  it('空键与同键迁移都是幂等空操作', () => {
    const item = createMemory(PROJECT, '记忆', '正文')!
    setSessionMemories('same', [item!.id])

    expect(() => rekeySessionMemories('', 'x')).not.toThrow()
    expect(() => rekeySessionMemories('same', '')).not.toThrow()
    rekeySessionMemories('same', 'same')
    expect(memoryIdsOf('same')).toEqual([item!.id])
  })
})

/* ---------- 欢迎页预选 → 新会话转移 ---------- */

describe('预选记忆转移（欢迎页 → 新会话）', () => {
  it('记忆与护栏都转到新会话，预选位清空', () => {
    const a = createMemory(PROJECT, '只改 A', '仅修改 packages/a/')!
    const g = createGuardrail(PROJECT, '只改 A 目录', ['packages/a/**'])!
    setSessionMemories(PENDING_SESSION_ID, [a!.id])
    setSessionGuardrails(PENDING_SESSION_ID, [g!.id])

    const claimed = claimPendingSessionMemories('new-1700000000000')

    expect(claimed).toEqual({ memories: [a!.id], guardrails: [g!.id] })
    expect(memoryIdsOf('new-1700000000000')).toEqual([a!.id])
    expect(guardrailIdsOf('new-1700000000000')).toEqual([g!.id])
    expect(memoryIdsOf(PENDING_SESSION_ID)).toEqual([])
    expect(guardrailIdsOf(PENDING_SESSION_ID)).toEqual([])
    // 转移当刻就能拼出注入文本与护栏列表 —— 首个进程带着它们起来，不用重开
    expect(sessionMemoryPromptFor('new-1700000000000', PROJECT, '记忆')).toBe('[记忆 1] 仅修改 packages/a/')
    expect(guardAllowListFor('new-1700000000000', PROJECT)).toEqual(['packages/a/**'])
  })

  it('转移后接 id 迁移，预选跟着落到正式会话上', () => {
    const g = createGuardrail(PROJECT, '只改 A 目录', ['packages/a/**'])!
    setSessionGuardrails(PENDING_SESSION_ID, [g!.id])
    claimPendingSessionMemories('new-1')

    rekeySessionMemories('new-1', 'file-id-1')

    expect(guardAllowListFor('file-id-1', PROJECT)).toEqual(['packages/a/**'])
  })

  it('没有预选、或目标键为空时是幂等空操作', () => {
    expect(claimPendingSessionMemories('new-1')).toEqual({ memories: [], guardrails: [] })
    const g = createGuardrail(PROJECT, '护栏', ['packages/a/**'])!
    setSessionGuardrails(PENDING_SESSION_ID, [g!.id])
    expect(claimPendingSessionMemories('')).toEqual({ memories: [], guardrails: [] })
    // 目标键为空不能吞掉预选，否则用户选的就白选了
    expect(guardrailIdsOf(PENDING_SESSION_ID)).toEqual([g!.id])
  })

  it('一次会话只吃一次预选：第二次建会话拿不到上一轮的预选', () => {
    const a = createMemory(PROJECT, 'A', 'a')!
    setSessionMemories(PENDING_SESSION_ID, [a!.id])

    claimPendingSessionMemories('new-1')
    expect(claimPendingSessionMemories('new-2')).toEqual({ memories: [], guardrails: [] })
    expect(memoryIdsOf('new-2')).toEqual([])
  })
})

/* ---------- 注入文本合成 ---------- */

describe('注入文本合成', () => {
  it('多条按挂载顺序拼接并编号', () => {
    const a = createMemory(PROJECT, 'A', '只改 a 目录')!
    const b = createMemory(PROJECT, 'B', '只改 b 目录')!
    setSessionMemories('s1', [a!.id, b!.id])

    expect(sessionMemoryPromptFor('s1', PROJECT, '记忆')).toBe('[记忆 1] 只改 a 目录 [记忆 2] 只改 b 目录')
  })

  it('换行与连续空白压成单行（Windows 侧 validate_arg 拒绝含换行的参数）', () => {
    const item = createMemory(PROJECT, '多行', '第一行\n第二行\r\n\r\n  第三行  ')!
    setSessionMemories('s1', [item!.id])

    const prompt = sessionMemoryPromptFor('s1', PROJECT)
    expect(prompt).not.toMatch(/[\r\n]/)
    expect(prompt).toBe('[Memory 1] 第一行 第二行 第三行')
  })

  it('没有挂载时返回空串（start 会据此省掉该 flag）', () => {
    expect(sessionMemoryPromptFor('s1', PROJECT)).toBe('')
    createMemory(PROJECT, '别的项目的', '正文')
    expect(sessionMemoryPromptFor('s1', OTHER)).toBe('')
  })

  it('条目被删后读时自愈，残留的勾选不会注入陈旧正文', () => {
    const gone = createMemory(PROJECT, '要删的', '旧正文')!
    const keep = createMemory(PROJECT, '留着的', '新正文')!
    setSessionMemories('s1', [gone!.id, keep!.id])

    deleteMemory(PROJECT, gone!.id)

    expect(sessionMemoryPromptFor('s1', PROJECT, '记忆')).toBe('[记忆 1] 新正文')
  })

  it('纯函数：空正文条目被跳过，编号只数真正注入的', () => {
    const prompt = composeSessionMemoryPrompt(
      [
        { id: '1', name: '空', body: '   ', updatedAt: 0 },
        { id: '2', name: '有', body: '内容', updatedAt: 0 },
      ],
      '记忆',
    )
    expect(prompt).toBe('[记忆 1] 内容')
    expect(composeSessionMemoryPrompt([])).toBe('')
  })
})

/* ---------- 护栏注入（guard-injection） ---------- */

describe('护栏注入（默认围栏 + 附加目录并入允许列表）', () => {
  /**
   * 默认围栏（2026-11-30 起）：没挂自定义护栏也要装扩展。
   *
   * 修前 `spawnArg: undefined` = 不挂扩展 = 会话可写任意绝对路径——在 a 项目
   * 里改 b 项目零提示，「项目」边界对 agent 不存在。现在默认围栏恒生效：
   * `**` 只走相对通道（cwd 内全放行），cwd 之外必须由绝对模式列出。
   */
  it('没有挂护栏时启用默认围栏：仅项目目录内可写', () => {
    expect(guardInjectionFor('s1', PROJECT, '护栏')).toEqual({
      prompt: '护栏（默认：仅本项目目录）：**',
      spawnArg: JSON.stringify(['**']),
    })
  })

  it('默认围栏把附加工作区目录并入允许列表', () => {
    const store = useOmpProjectsStore()
    store.setProjectExtraDirs(PROJECT, ['D:/libs/shared'])

    const injection = guardInjectionFor('s1', PROJECT, '护栏')
    // 顺序：默认的 `**` 在前，附加目录追加在后
    expect(injection.spawnArg).toBe(JSON.stringify(['**', 'D:/libs/shared']))
    expect(injection.prompt).toBe('护栏（默认：仅本项目目录与附加工作区目录）：**、D:/libs/shared')
  })

  it('附加目录去重：默认围栏不会重复列出同一目录', () => {
    const store = useOmpProjectsStore()
    store.setProjectExtraDirs(PROJECT, ['**', '**'])

    expect(guardInjectionFor('s1', PROJECT, '护栏').spawnArg).toBe(JSON.stringify(['**']))
  })

  it('挂了护栏时以它为准，附加目录仍并入允许列表与提示词', () => {
    const g = createGuardrail(PROJECT, '只改 A', ['packages/a/**'])!
    setSessionGuardrails('s1', [g!.id])
    const store = useOmpProjectsStore()
    store.setProjectExtraDirs(PROJECT, ['D:/libs/shared', 'D:/libs/shared/**'])

    const injection = guardInjectionFor('s1', PROJECT, '护栏')
    // 顺序：护栏模式在前，附加目录追加在后（与文档说明一致）
    expect(injection.spawnArg).toBe(JSON.stringify(['packages/a/**', 'D:/libs/shared', 'D:/libs/shared/**']))
    expect(injection.prompt).toBe('护栏：packages/a/**、D:/libs/shared、D:/libs/shared/**')
  })

  it('挂了护栏且附加目录为空数组时行为与改动前完全一致', () => {
    const g = createGuardrail(PROJECT, '只改 A', ['packages/a/**'])!
    setSessionGuardrails('s1', [g!.id])

    expect(guardInjectionFor('s1', PROJECT, '护栏')).toEqual({
      prompt: '护栏：packages/a/**',
      spawnArg: JSON.stringify(['packages/a/**']),
    })
  })

  it('附加目录不因调用而被写进 store（注入是纯读）', () => {
    const g = createGuardrail(PROJECT, '只改 A', ['packages/a/**'])!
    setSessionGuardrails('s1', [g!.id])
    const store = useOmpProjectsStore()
    store.setProjectExtraDirs(PROJECT, ['D:/libs/shared'])

    guardInjectionFor('s1', PROJECT, '护栏')

    expect(store.projectExtraDirsOf(PROJECT)).toEqual(['D:/libs/shared'])
  })
})

/* ---------- 持久化 ---------- */

describe('持久化', () => {
  it('条目与挂载关系写入 localStorage', () => {
    const m = createMemory(PROJECT, '记忆', '正文')!
    const g = createGuardrail(PROJECT, '护栏', ['packages/a/**'])!
    setSessionMemories('s1', [m!.id])
    setSessionGuardrails('s1', [g!.id])

    const raw = localStorage.getItem('ompdesktop-session-memories')
    expect(raw).toBeTruthy()
    const parsed = JSON.parse(raw ?? '{}')
    expect(parsed.byProject[PROJECT].memories[0]).toMatchObject({ id: m!.id, name: '记忆', body: '正文' })
    expect(parsed.byProject[PROJECT].guardrails[0]).toMatchObject({ id: g!.id, allow: ['packages/a/**'] })
    expect(parsed.bySession.s1).toEqual({ memories: [m!.id], guardrails: [g!.id] })
  })

  it('脏数据（缺字段 / 类型不对 / v1 旧形状）在载入时被丢弃', async () => {
    localStorage.setItem(
      'ompdesktop-session-memories',
      JSON.stringify({
        byProject: {
          [PROJECT]: {
            memories: [{ id: 'ok', name: '好的', body: '正文', updatedAt: 1 }, { name: '没有 id' }],
            guardrails: [{ id: 'g', name: '空路径', allow: [] }, { name: '没有 id' }],
          },
          坏键: 'not-an-object',
        },
        bySession: { s1: { memories: ['ok', 42, ''], guardrails: [] }, 坏键: 'nope' },
      }),
    )
    // 载入发生在模块求值时，只能重置模块缓存后重新 import 才能再走一遍解析
    vi.resetModules()
    const fresh = await import('@/services/omp/session-memories')

    expect(fresh.listMemoriesOf(PROJECT).map((item) => item.name)).toEqual(['好的'])
    // allow 为空的护栏没有可执行范围，直接丢弃
    expect(fresh.listGuardrailsOf(PROJECT)).toEqual([])
    expect(fresh.memoryIdsOf('s1')).toEqual(['ok'])
    expect(fresh.listMemoriesOf('坏键')).toEqual([])
  })
})

/* ---------- 面板 ---------- */

async function mountPanel(sessionId = 's1', projectPath = PROJECT, restartable: boolean | undefined = undefined) {
  return mount(SessionMemoriesPanel, {
    props: { modelValue: true, sessionId, projectPath, ...(restartable === undefined ? {} : { restartable }) },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

/** MyDialog teleport 到 body，内容不在 wrapper 子树里，一律从 document.body 找 */
function bodyButton(label: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === label,
  )
}

function bodyCheckbox(index: number): HTMLElement | undefined {
  return document.body.querySelectorAll<HTMLElement>('.my-checkbox')[index]
}

describe('会话规则面板', () => {
  it('列出本项目的全部记忆，只有勾上的那条标「使用中」', async () => {
    const a = createMemory(PROJECT, '只改 A', '仅修改 packages/a/')!
    createMemory(PROJECT, '只改 B', '仅修改 packages/b/')
    setSessionMemories('s1', [a!.id])

    await mountPanel()
    await flushPromises()

    const text = document.body.textContent ?? ''
    expect(text).toContain('只改 A')
    expect(text).toContain('只改 B')
    expect(text).toContain('使用中')
    expect(document.body.textContent?.split('使用中').length - 1).toBe(1)
  })

  it('勾选写入挂载关系，再次点击摘掉', async () => {
    const a = createMemory(PROJECT, '只改 A', '仅修改 packages/a/')!
    await mountPanel()
    await flushPromises()

    bodyCheckbox(0)!.click()
    await flushPromises()
    expect(memoryIdsOf('s1')).toEqual([a!.id])

    bodyCheckbox(0)!.click()
    await flushPromises()
    expect(memoryIdsOf('s1')).toEqual([])
  })

  it('新增记忆：名称或正文为空时保存按钮禁用，补齐后落库', async () => {
    await mountPanel()
    await flushPromises()

    bodyButton('新增记忆')!.click()
    await flushPromises()

    const save = () => bodyButton('保存')!
    expect(save().disabled).toBe(true)

    const nameInput = document.body.querySelector<HTMLInputElement>('.rule-editor input')!
    const bodyInput = document.body.querySelector<HTMLTextAreaElement>('.rule-editor textarea')!
    nameInput.value = '只改 A'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    expect(save().disabled).toBe(true)

    bodyInput.value = '仅修改 packages/a/'
    bodyInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    expect(save().disabled).toBe(false)

    save().click()
    await flushPromises()
    expect(listMemoriesOf(PROJECT).map((item) => item.name)).toEqual(['只改 A'])
  })

  it('删除要先确认，拒绝则保留', async () => {
    createMemory(PROJECT, '只改 A', '仅修改 packages/a/')
    overlayMocks.confirmDialog.mockResolvedValue(false)

    await mountPanel()
    await flushPromises()
    const del = [...document.body.querySelectorAll('button')].find(
      (button) => button.getAttribute('title') === '删除',
    )!
    del.click()
    await flushPromises()
    expect(listMemoriesOf(PROJECT)).toHaveLength(1)

    overlayMocks.confirmDialog.mockResolvedValue(true)
    del.click()
    await flushPromises()
    expect(listMemoriesOf(PROJECT)).toHaveLength(0)
  })

  it('「重开会话」抛给父组件并收起面板，本组件不自己重启', async () => {
    const wrapper = await mountPanel()
    await flushPromises()

    bodyButton('重开会话')!.click()
    await flushPromises()

    expect(wrapper.emitted('restart')).toHaveLength(1)
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([false])
  })

  it('没有项目时给出空态并禁用新增', async () => {
    await mountPanel('s1', '')
    await flushPromises()

    expect(bodyButton('新增记忆')!.disabled).toBe(true)
    expect(document.body.textContent ?? '').toContain('当前会话没有关联项目')
  })
})

/* ---------- 面板：路径护栏页签 ---------- */

describe('会话规则面板（路径护栏页签）', () => {
  it('能力边界写在页面上：bash 拦不住、不是沙箱', async () => {
    await mountPanel()
    await flushPromises()

    bodyButton('路径护栏')!.click()
    await flushPromises()

    const text = document.body.textContent ?? ''
    expect(text).toContain('bash')
    expect(text).toContain('不是沙箱')
  })

  it('新增护栏：路径为空时保存禁用，补齐后落库并能勾选', async () => {
    const wrapper = await mountPanel()
    await flushPromises()
    bodyButton('路径护栏')!.click()
    await flushPromises()

    bodyButton('新增护栏')!.click()
    await flushPromises()

    const save = () => bodyButton('保存')!
    expect(save().disabled).toBe(true)

    const nameInput = document.body.querySelector<HTMLInputElement>('.rule-editor input')!
    const allowInput = document.body.querySelector<HTMLTextAreaElement>('.rule-editor textarea')!
    nameInput.value = '只改功能 A'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    // 有名称没路径 → 仍不可保存（没有可执行范围等于没护栏）
    expect(save().disabled).toBe(true)

    allowInput.value = 'packages/a/**\ndocs/**'
    allowInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    expect(save().disabled).toBe(false)

    save().click()
    await flushPromises()
    expect(listGuardrailsOf(PROJECT)).toHaveLength(1)
    expect(listGuardrailsOf(PROJECT)[0].allow).toEqual(['packages/a/**', 'docs/**'])

    // 切到记忆页签再切回来，编辑态已收起
    expect(document.body.querySelector('.rule-editor')).toBeNull()
    void wrapper
  })

  it('勾选护栏写入挂载关系，计数随之变化', async () => {
    const g = createGuardrail(PROJECT, '只改 A', ['packages/a/**'])!
    await mountPanel()
    await flushPromises()
    bodyButton('路径护栏')!.click()
    await flushPromises()

    expect(document.body.textContent ?? '').toContain('本会话已挂 0 条护栏')

    bodyCheckbox(0)!.click()
    await flushPromises()

    expect(guardrailIdsOf('s1')).toEqual([g!.id])
    expect(guardAllowListFor('s1', PROJECT)).toEqual(['packages/a/**'])
    expect(document.body.textContent ?? '').toContain('本会话已挂 1 条护栏')
  })
})

/* ---------- 面板：欢迎页草稿态 ---------- */

async function mountDraftPanel(projectPath = PROJECT) {
  return mount(SessionMemoriesPanel, {
    props: { modelValue: true, sessionId: PENDING_SESSION_ID, projectPath, restartable: false },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

describe('会话规则面板（欢迎页草稿态）', () => {
  it('不提供「重开会话」，提示语与标记改草稿口径', async () => {
    const a = createMemory(PROJECT, '只改 A', '仅修改 packages/a/')!
    setSessionMemories(PENDING_SESSION_ID, [a!.id])

    await mountDraftPanel()
    await flushPromises()

    const text = document.body.textContent ?? ''
    expect(text).toContain('下个会话用')
    expect(text).toContain('首个进程就带着它启动')
    // 草稿态还没有会话，计数不能说「本会话已挂」
    expect(text).toContain('已为下个会话预选 1 条')
    expect(text).not.toContain('本会话已挂')
    expect(bodyButton('重开会话')).toBeUndefined()
    expect(bodyButton('关闭')).toBeTruthy()
  })

  it('勾选写进预选位，可被新会话领取', async () => {
    const a = createMemory(PROJECT, '只改 A', '仅修改 packages/a/')!
    await mountDraftPanel()
    await flushPromises()

    bodyCheckbox(0)!.click()
    await flushPromises()

    expect(memoryIdsOf(PENDING_SESSION_ID)).toEqual([a!.id])
    expect(claimPendingSessionMemories('new-1').memories).toEqual([a!.id])
    // 领取后回到未选状态：面板的勾选框随预选位清空而取消
    await flushPromises()
    // 面板用的是自绘 MyCheckbox：选中态走 aria-checked（无 .is-checked 类）
    const boxes = document.body.querySelectorAll<HTMLElement>('.rule-row .my-checkbox')
    expect(boxes[0]?.getAttribute('aria-checked')).toBe('false')
  })
})
