/**
 * 项目分组折叠的批量动作（setGroupsCollapsed）。
 *
 * 折叠状态是持久化的 Record<cwd, true>，本组只关心批量语义：
 * 批量收起 / 批量展开，以及「不越界改到调用方没给的项目」。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'

const A = 'F:\\work\\a'
const B = 'F:\\work\\b'
const C = 'F:\\work\\c'
/** 不在批量列表里的项目（例如已归档、当前不渲染） */
const HIDDEN = 'F:\\work\\archived'

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
})

describe('项目分组批量折叠', () => {
  it('批量收起：传入的分组全部标记折叠', () => {
    const store = useOmpProjectsStore()

    store.setGroupsCollapsed([A, B, C], true)

    expect(store.isGroupCollapsed(A)).toBe(true)
    expect(store.isGroupCollapsed(B)).toBe(true)
    expect(store.isGroupCollapsed(C)).toBe(true)
  })

  it('批量展开：删掉这些分组的折叠标记', () => {
    const store = useOmpProjectsStore()
    store.setGroupsCollapsed([A, B, C], true)

    store.setGroupsCollapsed([A, B, C], false)

    expect(store.isGroupCollapsed(A)).toBe(false)
    expect(store.isGroupCollapsed(B)).toBe(false)
    expect(store.isGroupCollapsed(C)).toBe(false)
  })

  it('只改传入的分组：列表外项目的折叠状态原样保留', () => {
    const store = useOmpProjectsStore()
    // 归档项目上留的折叠标记：展开全部时不该被顺手清掉
    store.toggleGroupCollapsed(HIDDEN)
    store.setGroupsCollapsed([A, B], true)

    store.setGroupsCollapsed([A, B], false)

    expect(store.isGroupCollapsed(HIDDEN)).toBe(true)
  })

  it('与单组切换共存，互不覆盖', () => {
    const store = useOmpProjectsStore()
    store.setGroupsCollapsed([A, B], true)
    // 用户又手动展开了 A
    store.toggleGroupCollapsed(A)

    expect(store.isGroupCollapsed(A)).toBe(false)
    expect(store.isGroupCollapsed(B)).toBe(true)

    // 再批量收起：刚展开的 A 回到折叠
    store.setGroupsCollapsed([A, B], true)
    expect(store.isGroupCollapsed(A)).toBe(true)
  })

  it('传空列表不报错也不改状态', () => {
    const store = useOmpProjectsStore()
    store.toggleGroupCollapsed(A)

    store.setGroupsCollapsed([], true)
    expect(store.isGroupCollapsed(A)).toBe(true)

    store.setGroupsCollapsed([], false)
    expect(store.isGroupCollapsed(A)).toBe(true)
  })

  it('写入新对象而不是原地改：一次批量改动只发一轮响应式通知', () => {
    const store = useOmpProjectsStore()
    const before = store.collapsedGroups

    store.setGroupsCollapsed([A], true)

    // 引用变了。注：原地 delete/set 在 Vue 3 下其实也会触发重渲染，
    // 换引用是为「一次批量 = 一次通知」的语义，不是因为原地改不生效
    expect(store.collapsedGroups).not.toBe(before)
  })
})
