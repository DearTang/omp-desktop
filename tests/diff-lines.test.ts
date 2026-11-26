import { describe, expect, it } from 'vitest'
import { inlineDiffOf, parseUnifiedDiff } from '@/services/omp/diff-lines'

const REPLACE = `--- a/x.ts
+++ b/x.ts
@@ -1,3 +1,3 @@
 a
-b
+B
 c
`

describe('unified diff 解析', () => {
  it('hunk 头部同时给出两侧起始行号，新增 / 删除各自只推一侧', () => {
    const lines = parseUnifiedDiff(REPLACE)
    expect(lines.map((line) => line.kind)).toEqual(['meta', 'meta', 'hunk', 'ctx', 'del', 'add', 'ctx'])
    const [oldNo, newNo] = [lines[3]!.oldNo, lines[3]!.newNo]
    expect([oldNo, newNo]).toEqual([1, 1])
    // '+B' 是新文件第 2 行、旧文件没有行号
    expect([lines[5]!.oldNo, lines[5]!.newNo]).toEqual([null, 2])
  })
})

describe('源码视图的行内标记', () => {
  it('替换块：新增行按新行号着色，删除行挂在替换行的前一格里', () => {
    const marks = inlineDiffOf(REPLACE)
    expect([...marks.added]).toEqual([2])
    // 删除行插在源码第 2 行之前（新行号 2 之前）
    expect(marks.removals.get(2)?.map((line) => line.text)).toEqual(['-b'])
  })

  it('hunk 开头的删除挂到该 hunk 的首行之前', () => {
    const patch = `@@ -10,2 +10,1 @@\n-gone-1\n-gone-2\n kept\n`
    const marks = inlineDiffOf(patch)
    expect(marks.removals.get(10)?.map((line) => line.oldNo)).toEqual([10, 11])
    expect(marks.added.size).toBe(0)
  })

  it('文件末尾的删除挂到最后一行之后（lines.length + 1）', () => {
    const patch = `@@ -2,2 +2,1 @@\n kept\n-tail\n`
    const marks = inlineDiffOf(patch)
    expect(marks.removals.get(3)?.map((line) => line.text)).toEqual(['-tail'])
  })

  it('空 patch 不产生任何标记', () => {
    const marks = inlineDiffOf('')
    expect(marks.added.size).toBe(0)
    expect(marks.removals.size).toBe(0)
  })
})
