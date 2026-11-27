/**
 * 项目改路径（右键「修改文件夹路径」）的过户账本：
 * - 别名表（workspace-aliases）：链式解析 / 环保护 / 改指收敛 / 新项目占用源路径
 * - 项目 store：rekeyProject 把元数据 / 排序 / 折叠 / 归档会话 cwd 整体改挂新路径
 * - 项目记忆：rekeyProjectMemories 只换 byProject 的键，条目本体不动
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import {
  forgetWorkspaceAliasSource,
  rekeyWorkspacePath,
  resetWorkspaceAliasesForTest,
  resolveWorkspacePath,
} from '@/services/omp/workspace-aliases'
import {
  createMemory,
  listMemoriesOf,
  rekeyProjectMemories,
  resetSessionMemoriesForTest,
} from '@/services/omp/session-memories'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'

const OLD = 'F:\\work\\demo'
const MID = 'D:\\repo\\demo'
const NEW = 'E:\\code\\demo'

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  resetWorkspaceAliasesForTest()
  resetSessionMemoriesForTest()
})

describe('路径别名表', () => {
  it('无别名时原样返回', () => {
    expect(resolveWorkspacePath(OLD)).toBe(OLD)
  })

  it('沿别名链解析到终点', () => {
    rekeyWorkspacePath(OLD, MID)
    rekeyWorkspacePath(MID, NEW)
    expect(resolveWorkspacePath(OLD)).toBe(NEW)
    expect(resolveWorkspacePath(MID)).toBe(NEW)
  })

  it('旧路径已是别名终点时改指新路径，不结长链', () => {
    rekeyWorkspacePath(OLD, MID)
    rekeyWorkspacePath(MID, NEW)
    // OLD → MID 这条应被改写为 OLD → NEW，而不是 OLD → MID → NEW 叠两层
    expect(resolveWorkspacePath(OLD)).toBe(NEW)
    expect(resolveWorkspacePath(MID)).toBe(NEW)
  })

  it('同路径重复过户是幂等空操作', () => {
    rekeyWorkspacePath(OLD, OLD)
    expect(resolveWorkspacePath(OLD)).toBe(OLD)
  })

  it('新项目占用源路径后不再被劫持', () => {
    rekeyWorkspacePath(OLD, NEW)
    forgetWorkspaceAliasSource(OLD)
    expect(resolveWorkspacePath(OLD)).toBe(OLD)
    expect(resolveWorkspacePath(NEW)).toBe(NEW)
  })

  it('别名持久化到 localStorage，重读后仍生效', () => {
    rekeyWorkspacePath(OLD, NEW)
    expect(JSON.parse(localStorage.getItem('omp-workspace-aliases') ?? '{}')).toMatchObject({ [OLD]: NEW })
  })
})

describe('rekeyProject（项目 store 过户）', () => {
  it('元数据 / 排序 / 折叠 / 归档会话 cwd 一并改挂新路径', () => {
    const store = useOmpProjectsStore()
    store.ensureMeta(OLD).name = '演示项目'
    store.setProjectType(OLD, 'dev')
    store.setProjectOrder([OLD])
    store.toggleGroupCollapsed(OLD)
    store.archiveSession({ id: 's1', title: '旧会话', cwd: OLD, file: 'x.jsonl' })

    store.rekeyProject(OLD, NEW)

    expect(store.projects[NEW]?.name).toBe('演示项目')
    // 回收站与到期清理都拿 meta.path 当键回查 projects：它必须跟着过户，
    // 否则改过地址的项目归档后既不能恢复也不能彻底删除。
    expect(store.projects[NEW]?.path).toBe(NEW)
    expect(store.projects[OLD]).toBeUndefined()
    expect(store.projectOrder).toEqual([NEW])
    expect(store.isGroupCollapsed(NEW)).toBe(true)
    expect(store.isGroupCollapsed(OLD)).toBe(false)
    expect(store.archivedSessions[0]?.cwd).toBe(NEW)
  })

  it('归档会话的 cwd 按同一路径口径匹配（尾斜杠不挡过户）', () => {
    const store = useOmpProjectsStore()
    store.archiveSession({ id: 's1', title: '旧会话', cwd: `${OLD}/`, file: 'x.jsonl' })

    store.rekeyProject(OLD, NEW)

    expect(store.archivedSessions[0]?.cwd).toBe(NEW)
  })

  it('不碰无关项目', () => {
    const store = useOmpProjectsStore()
    const other = 'F:\\work\\other'
    store.ensureMeta(other)
    store.setProjectOrder([other])

    store.rekeyProject(OLD, NEW)

    expect(store.projects[other]).toBeDefined()
    expect(store.projectOrder).toEqual([other])
  })
})

describe('rekeyProjectMemories（项目记忆过户）', () => {
  it('只换键，条目本体保留', () => {
    createMemory(OLD, '构建命令', 'pnpm build')

    rekeyProjectMemories(OLD, NEW)

    // 过户后从新路径读得到，旧路径读不到
    expect(listMemoriesOf(NEW).length).toBe(1)
    expect(listMemoriesOf(OLD).length).toBe(0)
  })
})
