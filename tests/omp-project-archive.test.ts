/**
 * 项目归档语义（「整组收起」）：
 * 1. 归档项目 = 该项目全部会话进回收站 + 项目标记不可用（不靠标记连坐隐藏新会话）；
 *    会话清单以扫盘为准（侧栏列表只加载最新 300 条，超限会话也要进回收站），
 *    扫盘失败时拒绝归档且不提交任何成功状态；
 * 2. 恢复项目 = **只清项目标记**，已归档的会话留在回收站（恢复项目 ≠ 恢复那批会话）；
 * 3. 归档目录里继续开工（新建会话/项目）→ 自动恢复项目可用，旧会话仍留在回收站。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { deleteSessions, listSessions } from '@/api/omp/commands'
import { isTaskBusy } from '@/services/omp/session-registry'

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, listSessions: vi.fn(), deleteSessions: vi.fn() }
})

vi.mock('@/services/omp/session-registry', () => ({
  isTaskBusy: vi.fn(),
}))

const PROJECT = 'F:\\work\\demo'
const OTHER = 'F:\\work\\other'

function makeSession(id: string, cwd: string, modified = Date.now() / 1000) {
  return {
    id,
    title: id,
    cwd,
    file: `C:\\sessions\\${id}.jsonl`,
    timestamp: '2026-09-25T00:00:00Z',
    modified,
    size: 10,
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  vi.mocked(listSessions).mockReset()
  vi.mocked(deleteSessions).mockReset()
  vi.mocked(deleteSessions).mockResolvedValue(0)
  vi.mocked(isTaskBusy).mockReset()
  vi.mocked(isTaskBusy).mockReturnValue(false)
})

describe('归档项目：整组收起', () => {
  it('归档项目会把该目录下全部会话逐条归档，其他目录不受影响', async () => {
    const store = useOmpProjectsStore()
    const sessions = [
      makeSession('a', PROJECT),
      makeSession('b', PROJECT),
      makeSession('c', OTHER),
    ]
    vi.mocked(listSessions).mockResolvedValue(sessions)

    await store.archiveProject(PROJECT, sessions)

    expect(store.isProjectArchived(PROJECT)).toBe(true)
    expect(store.isSessionArchived('a')).toBe(true)
    expect(store.isSessionArchived('b')).toBe(true)
    expect(store.isSessionArchived('c')).toBe(false)
    expect(store.archivedSessionList).toHaveLength(2)
  })

  it('以扫盘清单为准：不在侧栏已加载列表（300 条窗口外）的会话也进回收站', async () => {
    const store = useOmpProjectsStore()
    // 侧栏只传得出最新 300 条里的 a；全量扫描还发现了更老的 d
    vi.mocked(listSessions).mockResolvedValue([makeSession('a', PROJECT), makeSession('d', PROJECT)])

    await store.archiveProject(PROJECT, [makeSession('a', PROJECT)])

    expect(store.isSessionArchived('a')).toBe(true)
    expect(store.isSessionArchived('d')).toBe(true)
  })

  it('部分归档（excludeIds）：运行中的会话保留，项目不标记归档', async () => {
    const store = useOmpProjectsStore()
    vi.mocked(listSessions).mockResolvedValue([
      makeSession('idle1', PROJECT),
      makeSession('running', PROJECT),
      makeSession('idle2', PROJECT),
    ])

    await store.archiveProject(PROJECT, [], ['running'])

    expect(store.isSessionArchived('idle1')).toBe(true)
    expect(store.isSessionArchived('idle2')).toBe(true)
    // 运行中的会话保留、项目保持可见（设标记会把整组连同运行中的会话一起藏掉）
    expect(store.isSessionArchived('running')).toBe(false)
    expect(store.isProjectArchived(PROJECT)).toBe(false)
  })

  it('扫盘失败时拒绝归档，且不写入 archivedAt 或回收站条目', async () => {
    const store = useOmpProjectsStore()
    vi.mocked(listSessions).mockRejectedValue(new Error('permission denied'))

    await expect(store.archiveProject(PROJECT, [makeSession('a', PROJECT)])).rejects.toThrow('permission denied')

    expect(store.isSessionArchived('a')).toBe(false)
    expect(store.isProjectArchived(PROJECT)).toBe(false)
    expect(store.projects[PROJECT]).toBeUndefined()
  })

  it('归档时该项目不在清单里的会话不会被误伤（按 cwd 精确匹配）', async () => {
    const store = useOmpProjectsStore()
    vi.mocked(listSessions).mockResolvedValue([makeSession('x', OTHER)])
    await store.archiveProject(PROJECT, [makeSession('x', OTHER)])
    expect(store.isSessionArchived('x')).toBe(false)
    expect(store.isProjectArchived(PROJECT)).toBe(true)
  })
})

describe('恢复项目：只清项目标记，不碰已归档的会话', () => {
  it('恢复后项目可用，但之前归档的会话仍留在回收站（逐条自行处理）', async () => {
    const store = useOmpProjectsStore()
    vi.mocked(listSessions).mockResolvedValue([
      makeSession('a', PROJECT),
      makeSession('b', PROJECT),
      makeSession('c', OTHER),
    ])
    await store.archiveProject(PROJECT, [makeSession('a', PROJECT), makeSession('b', PROJECT)])
    await store.archiveProject(OTHER, [makeSession('c', OTHER)])

    store.restoreProject(PROJECT)

    expect(store.isProjectArchived(PROJECT)).toBe(false)
    // 会话归档与项目状态无关：仍在回收站，等用户逐条恢复或彻底删除
    expect(store.isSessionArchived('a')).toBe(true)
    expect(store.isSessionArchived('b')).toBe(true)
    expect(store.archivedSessionList).toHaveLength(3)
    // 别的项目不受影响
    expect(store.isProjectArchived(OTHER)).toBe(true)
    expect(store.isSessionArchived('c')).toBe(true)
  })

  it('恢复项目后逐条恢复会话仍可用（两条路径互不依赖）', async () => {
    const store = useOmpProjectsStore()
    vi.mocked(listSessions).mockResolvedValue([makeSession('a', PROJECT)])
    await store.archiveProject(PROJECT, [makeSession('a', PROJECT)])
    store.restoreProject(PROJECT)

    store.restoreSession('a')
    expect(store.isSessionArchived('a')).toBe(false)
    expect(store.isProjectArchived(PROJECT)).toBe(false)
  })
})

describe('彻底删除与到期清理：失败不提交成功状态', () => {
  it('单会话文件删除抛错时保留回收站条目', async () => {
    const store = useOmpProjectsStore()
    store.archiveSession(makeSession('a', PROJECT))
    vi.mocked(deleteSessions).mockRejectedValueOnce(new Error('delete denied'))

    await expect(store.deleteSessionForever('a')).rejects.toThrow('delete denied')

    expect(store.isSessionArchived('a')).toBe(true)
  })

  it('删除数量少于目标数时判定失败并保留回收站条目', async () => {
    const store = useOmpProjectsStore()
    store.archiveSession(makeSession('a', PROJECT))
    vi.mocked(deleteSessions).mockResolvedValueOnce(0)

    await expect(store.deleteSessionForever('a')).rejects.toThrow(/0\/1/)

    expect(store.isSessionArchived('a')).toBe(true)
  })

  it('项目删除扫盘失败时保留项目与回收站条目', async () => {
    const store = useOmpProjectsStore()
    const session = makeSession('a', PROJECT)
    vi.mocked(listSessions)
      .mockResolvedValueOnce([session])
      .mockRejectedValueOnce(new Error('scan denied'))

    await store.archiveProject(PROJECT, [session])
    await expect(store.deleteProjectForever(PROJECT)).rejects.toThrow('scan denied')

    expect(store.isProjectArchived(PROJECT)).toBe(true)
    expect(store.isSessionArchived('a')).toBe(true)
  })

  it('项目文件删除失败时保留项目与回收站条目', async () => {
    const store = useOmpProjectsStore()
    const session = makeSession('a', PROJECT)
    vi.mocked(listSessions).mockResolvedValue([session])
    vi.mocked(deleteSessions).mockRejectedValueOnce(new Error('delete denied'))

    await store.archiveProject(PROJECT, [session])
    await expect(store.deleteProjectForever(PROJECT)).rejects.toThrow('delete denied')

    expect(store.isProjectArchived(PROJECT)).toBe(true)
    expect(store.isSessionArchived('a')).toBe(true)
  })

  it('purge 扫盘失败时拒绝清理并保留过期项目', async () => {
    const store = useOmpProjectsStore()
    store.ensureMeta(PROJECT).archivedAt = 1
    vi.mocked(listSessions).mockRejectedValueOnce(new Error('scan denied'))

    await expect(store.purgeExpired()).rejects.toThrow('scan denied')

    expect(store.projects[PROJECT]).toBeDefined()
  })

  it('purge 文件删除失败时拒绝清理并保留过期会话', async () => {
    const store = useOmpProjectsStore()
    store.archiveSession(makeSession('a', PROJECT))
    store.archivedSessions[0].archivedAt = 0
    vi.mocked(deleteSessions).mockRejectedValueOnce(new Error('delete denied'))

    await expect(store.purgeExpired()).rejects.toThrow('delete denied')

    expect(store.isSessionArchived('a')).toBe(true)
  })

  it('全部目标确认删除后才清掉回收站条目', async () => {
    const store = useOmpProjectsStore()
    store.archiveSession(makeSession('a', PROJECT))
    vi.mocked(deleteSessions).mockResolvedValueOnce(1)

    await store.deleteSessionForever('a')

    expect(store.isSessionArchived('a')).toBe(false)
  })
})

describe('自动归档闲置会话', () => {
  it('跳过 streaming / awaitingResponse 的 busy 会话，只归档真正闲置项', async () => {
    const store = useOmpProjectsStore()
    store.autoArchiveEnabled = true
    store.autoArchiveDays = 30
    const old = Date.now() / 1000 - 60 * 24 * 60 * 60
    vi.mocked(listSessions).mockResolvedValue([
      makeSession('idle', PROJECT, old),
      makeSession('busy', PROJECT, old),
    ])
    vi.mocked(isTaskBusy).mockImplementation((id) => id === 'busy')

    await expect(store.autoArchiveIdleSessions()).resolves.toBe(1)
    expect(store.isSessionArchived('idle')).toBe(true)
    expect(store.isSessionArchived('busy')).toBe(false)
    expect(isTaskBusy).toHaveBeenCalledWith('busy')
  })
})

describe('归档目录里继续开工 → 自动恢复可用', () => {
  it('restoreProjectIfArchived 只对已归档项目生效，并报告是否恢复', async () => {
    const store = useOmpProjectsStore()
    vi.mocked(listSessions).mockResolvedValue([makeSession('a', PROJECT)])
    await store.archiveProject(PROJECT, [makeSession('a', PROJECT)])

    expect(store.restoreProjectIfArchived(PROJECT)).toBe(true)
    expect(store.isProjectArchived(PROJECT)).toBe(false)

    // 已经是可用状态：幂等空操作
    expect(store.restoreProjectIfArchived(PROJECT)).toBe(false)
    // 从未登记过的目录：不产生副作用
    expect(store.restoreProjectIfArchived('F:\\never-seen')).toBe(false)
    expect(store.isProjectArchived('F:\\never-seen')).toBe(false)
  })

  it('新会话不再被旧的归档标记连坐（归档只收起当时那一批）', async () => {
    const store = useOmpProjectsStore()
    vi.mocked(listSessions).mockResolvedValue([makeSession('old', PROJECT)])
    await store.archiveProject(PROJECT, [makeSession('old', PROJECT)])

    // 用户在归档目录里新建会话：项目恢复可用；旧会话仍留在回收站
    store.restoreProjectIfArchived(PROJECT)
    expect(store.isProjectArchived(PROJECT)).toBe(false)
    expect(store.isSessionArchived('old')).toBe(true)
    expect(store.isSessionArchived('new')).toBe(false)
  })
})
