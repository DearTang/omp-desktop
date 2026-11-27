/**
 * unified diff 的逐行解析。
 *
 * 两处消费者，同一份实现：
 * - `GitDiffView` 渲染整段 diff（旧/新双行号 + 行着色）；
 * - `FileViewPane` 把 diff 叠到源码视图上（新增行着色、删除行插在原位置），
 *   用户打开文件就能看到行级变更，不必再点「变更」分段。
 *
 * 只认 `git diff` 的默认 unified 形态；不做语法高亮、不解析二进制段。
 */

export type DiffLineKind = 'meta' | 'hunk' | 'add' | 'del' | 'ctx'

export interface DiffLine {
  kind: DiffLineKind
  text: string
  /** 旧文件行号 / 新文件行号；删除行没有新行号，新增行没有旧行号 */
  oldNo: number | null
  newNo: number | null
}

const HUNK_NEW_START = /^@@\s*-\d+(?:,\d+)?\s*\+(\d+)/
const HUNK_OLD_START = /^@@\s*-(\d+)/

export function parseUnifiedDiff(patch: string): DiffLine[] {
  const out: DiffLine[] = []
  let oldNo = 0
  let newNo = 0
  const rows = patch.split('\n')
  // 末尾换行会产生一个空元素，按上下文行处理就会多渲染一行幽灵空行
  if (rows.at(-1) === '') rows.pop()
  // 文件头只在 hunk 之外成立：hunk 内删除行的正文以 `-- ` 开头时，diff 里
  // 那一行就是 `--- ...`；新增行正文以 `++ ` 开头时是 `+++ ...`。按文件头
  // 吃掉它们会让 oldNo/newNo 停止推进，该 hunk 之后的行号全部错位。
  let inHunk = false
  for (const raw of rows) {
    if (raw.startsWith('diff --git')) {
      inHunk = false
      out.push({ kind: 'meta', text: raw, oldNo: null, newNo: null })
      continue
    }
    if (!inHunk && (raw.startsWith('index ') || raw.startsWith('--- ') || raw.startsWith('+++ '))) {
      out.push({ kind: 'meta', text: raw, oldNo: null, newNo: null })
      continue
    }
    if (raw.startsWith('@@')) {
      inHunk = true
      // @@ -old[,count] +new[,count] @@ 头部给的是**首行行号**，计数从下一行开始推，
      // 所以起点要减一。原来只解析 - 侧、把旧起始行赋给新侧，任何「上方有过插入」
      // 的 hunk 右侧行号都会错位；起点不减一还让两侧行号整体 +1。
      const nextNew = HUNK_NEW_START.exec(raw)
      const nextOld = HUNK_OLD_START.exec(raw)
      oldNo = (nextOld ? Number(nextOld[1]) : 1) - 1
      newNo = (nextNew ? Number(nextNew[1]) : oldNo + 1) - 1
      out.push({ kind: 'hunk', text: raw, oldNo: null, newNo: null })
      continue
    }
    if (raw.startsWith('+')) {
      newNo += 1
      out.push({ kind: 'add', text: raw, oldNo: null, newNo })
      continue
    }
    if (raw.startsWith('-')) {
      oldNo += 1
      out.push({ kind: 'del', text: raw, oldNo, newNo: null })
      continue
    }
    if (raw.startsWith('\\')) {
      out.push({ kind: 'meta', text: raw, oldNo: null, newNo: null })
      continue
    }
    oldNo += 1
    newNo += 1
    out.push({ kind: 'ctx', text: raw, oldNo, newNo })
  }
  return out
}

/** 源码视图的行内标记 */
export interface InlineDiff {
  /** 新文件行号（1 基）→ 该行是新增 */
  added: Set<number>
  /** 插入位置（新文件行号，1 基：插在该行之前；0 = 首行之前）→ 被删除的行 */
  removals: Map<number, DiffLine[]>
}

/**
 * 把 diff 映射到工作区版本（新文件）的行号上。
 *
 * 删除行没有新行号，位置靠「上一个已更新锚点」推出来：hunk 开头用新起始行减一，
 * 之后每遇到上下文行 / 新增行就把锚点推到它的新行号。删除行挂在 `锚点 + 1`
 * 上——语义是「插在该新行之前」（hunk 开头即首行之前）。同一删除块的多行按
 * 原文顺序落在同一个锚点下，渲染时整块插在源码对应行之前。
 */
export function inlineDiffOf(patch: string): InlineDiff {
  const result: InlineDiff = { added: new Set(), removals: new Map() }
  if (!patch) return result
  let anchor = 0
  for (const line of parseUnifiedDiff(patch)) {
    if (line.kind === 'meta') continue
    if (line.kind === 'hunk') {
      const match = HUNK_NEW_START.exec(line.text)
      anchor = match ? Number(match[1]) - 1 : 0
      continue
    }
    if (line.kind === 'del') {
      const at = anchor + 1
      const list = result.removals.get(at) ?? []
      list.push(line)
      result.removals.set(at, list)
      continue
    }
    const no = line.newNo ?? anchor + 1
    anchor = no
    if (line.kind === 'add') result.added.add(no)
  }
  return result
}
