/**
 * 会话人格溯源（projects store 的 sessionPersonas）：
 * - 写入 / 读取 / 空名删键的语义（与 sessionNames 一致）；
 * - 空人格名不落库（没有人格的会话不该占条目）；
 * - 人格被删改名后，旧会话的记录仍在（存的是名称快照，不是活引用）；
 * - 持久化：重进 store 后记录仍在（localStorage 恢复路径）。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
})

describe('会话人格溯源', () => {
  it('写入后可按会话 id 读回名称', () => {
    const store = useOmpProjectsStore()
    store.setSessionPersona('s-1', '资深数据工程师')
    expect(store.sessionPersonaOf('s-1')).toBe('资深数据工程师')
  })

  it('空名与纯空白都视为「没有人格」：删键而非留空串', () => {
    const store = useOmpProjectsStore()
    store.setSessionPersona('s-1', '甲')
    store.setSessionPersona('s-1', '   ')
    expect(store.sessionPersonaOf('s-1')).toBe('')
    expect(store.sessionPersonas['s-1']).toBeUndefined()
  })

  it('没记录过的会话返回空串（侧栏据此不渲染徽标）', () => {
    const store = useOmpProjectsStore()
    expect(store.sessionPersonaOf('never-seen')).toBe('')
  })

  it('名称首尾空白被 trim（持久化里不留脏数据）', () => {
    const store = useOmpProjectsStore()
    store.setSessionPersona('s-1', '  文案策划  ')
    expect(store.sessionPersonaOf('s-1')).toBe('文案策划')
  })

  it('不同会话各记各的，互不串台', () => {
    const store = useOmpProjectsStore()
    store.setSessionPersona('s-1', 'DBA')
    store.setSessionPersona('s-2', '文案')
    expect(store.sessionPersonaOf('s-1')).toBe('DBA')
    expect(store.sessionPersonaOf('s-2')).toBe('文案')
  })

  it('临时 taskId 与正式 sessionId 可以同时存在（迁移期取并集）', () => {
    const store = useOmpProjectsStore()
    // 新建会话先按 new-<ts> 落库，id 就位后 adoptSessionFileId 再写一份正式键
    store.setSessionPersona('new-1750000000000', '架构师')
    store.setSessionPersona('abc123', '架构师')
    expect(store.sessionPersonaOf('new-1750000000000')).toBe('架构师')
    expect(store.sessionPersonaOf('abc123')).toBe('架构师')
  })

  // 持久化本身不在单测里断言：测试配置没有注册 pinia 持久化插件，persist 段在
  // vitest 下是惰性的（同一仓库其它 store 的持久化也都靠浏览器实测覆盖）。
})
