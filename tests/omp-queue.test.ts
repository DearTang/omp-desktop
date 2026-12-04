import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useOmpQueueStore } from '@/stores/modules/omp-queue'

function queued(preview: string, attachments: string[] = []) {
  return {
    text: preview,
    preview,
    behavior: 'followUp' as const,
    images: [],
    attachments,
    summary: '',
  }
}

describe('会话待提交队列', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('入队按先后顺序排列', () => {
    const queue = useOmpQueueStore()
    queue.enqueue(queued('A'))
    queue.enqueue(queued('B'))
    queue.enqueue(queued('C'))
    expect(queue.items.map((item) => item.preview)).toEqual(['A', 'B', 'C'])
    expect(queue.size).toBe(3)
  })

  // 顺序调整只走拖拽（onQueueReorder 整体重写 items）与行级键盘（MyDraggableList 的 keyboard），
  // store 不再提供逐条上移/下移的入口——上移下移按钮下线后它们就没有调用方了。
  // 这里锁住「重写整份顺序」这条唯一入口仍然可用。
  it('重写整份顺序（拖拽 / 键盘重排的唯一入口）', () => {
    const queue = useOmpQueueStore()
    queue.enqueue(queued('A'))
    queue.enqueue(queued('B'))
    queue.enqueue(queued('C'))

    queue.items = [queue.items[2], queue.items[0], queue.items[1]]

    expect(queue.items.map((item) => item.preview)).toEqual(['C', 'A', 'B'])
    expect(queue.head?.preview).toBe('C')
  })

  it('出队取队首或指定项，并支持删除与清空', () => {
    const queue = useOmpQueueStore()
    queue.enqueue(queued('A'))
    const B = queue.enqueue(queued('B'))
    queue.enqueue(queued('C'))

    expect(queue.take()?.preview).toBe('A')
    expect(queue.take(B.id)?.preview).toBe('B')
    expect(queue.items.map((item) => item.preview)).toEqual(['C'])

    queue.remove('missing')
    expect(queue.size).toBe(1)
    queue.clear()
    expect(queue.items).toHaveLength(0)
  })

  it('发送行为恒为 followUp：插话切换口下线后 steer 已不可达', () => {
    const queue = useOmpQueueStore()
    const item = queue.enqueue(queued('A'))
    // 类型已收窄成字面量，store 里不该再有任何改写它的入口
    expect(item.behavior).toBe('followUp')
    expect(queue.items[0].behavior).toBe('followUp')
  })

  it('可编辑单条消息：载荷与预览一起换，模式记账跟随新载荷', () => {
    const queue = useOmpQueueStore()
    const staleCommit = () => {}
    const freshCommit = () => {}
    const item = queue.enqueue({ ...queued('A', ['C:\\a.txt']), text: '[plan]\n\nA', modeCommit: staleCommit })

    queue.updateText(item.id, { text: '[auto]\n\nB', preview: 'B', modeCommit: freshCommit })

    expect(queue.items[0].text).toBe('[auto]\n\nB')
    expect(queue.items[0].preview).toBe('B')
    expect(queue.items[0].modeCommit).toBe(freshCommit)
    // 附件清单随项存，编辑不该动它：清单被抹掉的话，发出去的正文与 images 就对不上了
    expect(queue.items[0].attachments).toEqual(['C:\\a.txt'])

    // 无效 id 不抛错，队列原样不动
    queue.updateText('missing', { text: 'x', preview: 'x' })
    expect(queue.items[0].preview).toBe('B')
  })

  // 切换会话不再清空：待发送的消息（含图片与附件）可能已攒很久，
  // 随切走消失就是用户输入丢失（用户实测：切回会话后队列空了）。
  // 隔离靠「各 scope 各存一份」而不是「切走就扔」。
  it('切换到别的任务时各自保留队列，切回原样取回', () => {
    const queue = useOmpQueueStore()
    queue.ensureScope('task-1')
    queue.enqueue(queued('A'))
    expect(queue.size).toBe(1)

    // 同一任务重复绑定不清空
    queue.ensureScope('task-1')
    expect(queue.size).toBe(1)

    // 切到另一个任务：看到的是它自己的空队列
    queue.ensureScope('task-2')
    expect(queue.items).toHaveLength(0)
    expect(queue.scope).toBe('task-2')
    queue.enqueue(queued('B'))

    // 切回原任务：消息与附件都还在
    queue.ensureScope('task-1')
    expect(queue.items.map((item) => item.preview)).toEqual(['A'])
    expect(queue.scope).toBe('task-1')
  })

  it('清空按钮与 discardScope 只丢当前会话的队列', () => {
    const queue = useOmpQueueStore()
    queue.ensureScope('task-1')
    queue.enqueue(queued('A'))
    queue.ensureScope('task-2')
    queue.enqueue(queued('B'))

    queue.clear()
    expect(queue.items).toHaveLength(0)

    // task-1 的存档不受影响
    queue.ensureScope('task-1')
    expect(queue.items.map((item) => item.preview)).toEqual(['A'])

    // 会话关闭才连存档一起丢
    queue.discardScope('task-1')
    queue.ensureScope('task-1')
    expect(queue.items).toHaveLength(0)
  })

  it('存档桶数量有上限：超出的最旧桶被丢弃（防长期开会话白占内存）', () => {
    const queue = useOmpQueueStore()
    for (let i = 0; i < 30; i++) {
      queue.ensureScope(`task-${i}`)
      queue.enqueue(queued(`msg-${i}`))
    }
    // 最早的桶已被淘汰
    queue.ensureScope('task-0')
    expect(queue.items).toHaveLength(0)
    // 最近的桶仍在
    queue.ensureScope('task-29')
    expect(queue.items.map((item) => item.preview)).toEqual(['msg-29'])
  })

  // 编辑对话框要能删图/删附件（原先只能看不能删，用户只能重发一条消息）。
  // 删改后必须连带重建 text：正文里的附件清单是从 attachments 生成的，
  // 两者不同步会让模型收到「说了要传哪些文件、实际一个都没带」的载荷。
  it('replaceAttachments 换掉图片与附件，并更新载荷与摘要', () => {
    const queue = useOmpQueueStore()
    queue.ensureScope('task-1')
    const item = queue.enqueue({
      ...queued('A', ['F:\\a.txt', 'F:\\b.txt']),
      images: [{ id: 'i1', mimeType: 'image/png', data: 'AAA' }],
    })

    queue.replaceAttachments(item.id, {
      images: [],
      attachments: ['F:\\a.txt'],
      text: '载荷只带 a.txt',
      summary: '1 个附件',
    })

    const updated = queue.items[0]!
    expect(updated.images).toHaveLength(0)
    expect(updated.attachments).toEqual(['F:\\a.txt'])
    expect(updated.text).toBe('载荷只带 a.txt')
    expect(updated.summary).toBe('1 个附件')
  })

  it('replaceAttachments 对不存在的项静默忽略（对话框与队列可能已不同步）', () => {
    const queue = useOmpQueueStore()
    queue.ensureScope('task-1')
    queue.enqueue(queued('A'))
    expect(() =>
      queue.replaceAttachments('q-not-exist', { images: [], attachments: [], text: 'x', summary: '' }),
    ).not.toThrow()
  })

  it('重排与编辑都会使在途整合方案过期', () => {
    const queue = useOmpQueueStore()
    const a = queue.enqueue(queued('A'))
    queue.enqueue(queued('B'))
    const revision = queue.revision
    queue.replaceItems([queue.items[1], queue.items[0]])
    expect(queue.revision).toBeGreaterThan(revision)
    const editedRevision = queue.revision
    queue.updateText(a.id, { text: '新正文', preview: '新正文' })
    expect(queue.revision).toBeGreaterThan(editedRevision)
  })

  it('整合原子替换：保留来源任务、去重附件图片、生成新 id', () => {
    const queue = useOmpQueueStore()
    const a = queue.enqueue({ ...queued('A', ['F:/a.ts', 'F:/shared.ts']), images: [{ id: 'img', mimeType: 'image/png', data: 'AAA' }] })
    const b = queue.enqueue({ ...queued('B', ['F:/b.ts', 'F:/shared.ts']), images: [{ id: 'img', mimeType: 'image/png', data: 'AAA' }] })
    queue.enqueue(queued('C'))
    const ids = queue.items.map((item) => item.id)
    const revision = queue.revision
    const commit = () => {}
    expect(queue.replaceConsolidated(revision, ids, [
      { itemIds: [a.id, b.id], text: 'AB', preview: 'AB', summary: '2 个附件 · 1 张图片', modeCommit: commit },
      { itemIds: [ids[2]], text: 'C', preview: 'C', summary: '' },
    ])).toBe(true)
    expect(queue.items.map((item) => item.preview)).toEqual(['AB', 'C'])
    expect(queue.items[0].id).not.toBe(a.id)
    expect(queue.items[0].attachments).toEqual(['F:/a.ts', 'F:/shared.ts', 'F:/b.ts'])
    expect(queue.items[0].images).toHaveLength(1)
    expect(queue.items[0].modeCommit).toBe(commit)
  })

  it('队列变化后拒绝整合覆盖，原队列完全不变', () => {
    const queue = useOmpQueueStore()
    const a = queue.enqueue(queued('A'))
    const b = queue.enqueue(queued('B'))
    const revision = queue.revision
    const ids = queue.items.map((item) => item.id)
    queue.remove(a.id)
    queue.enqueue(queued('D'))
    const before = queue.items
    expect(queue.replaceConsolidated(revision, ids, [{ itemIds: [a.id, b.id], text: 'AB', preview: 'AB', summary: '' }])).toBe(false)
    expect(queue.items).toBe(before)
    expect(queue.items.map((item) => item.preview)).toEqual(['B', 'D'])
  })

  it('整合方案不能重复或遗漏来源任务', () => {
    const queue = useOmpQueueStore()
    const a = queue.enqueue(queued('A'))
    const b = queue.enqueue(queued('B'))
    const revision = queue.revision
    expect(queue.replaceConsolidated(revision, [a.id, b.id], [
      { itemIds: [a.id], text: 'A', preview: 'A', summary: '' },
    ])).toBe(false)
    expect(queue.replaceConsolidated(revision, [a.id, b.id], [
      { itemIds: [a.id, a.id], text: 'AA', preview: 'AA', summary: '' },
    ])).toBe(false)
    expect(queue.items.map((item) => item.preview)).toEqual(['A', 'B'])
  })
})
