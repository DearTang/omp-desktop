/**
 * 手机首页的分组 / 排序 / 相对时间。
 *
 * 纯函数，不碰 Vue 与传输层：手机页要能单测，也让 HomeView 只剩渲染。
 *
 * 分组的键是**规范化后的 cwd**（Windows 盘符大小写、斜杠方向都会变），
 * 展示用的标签只取末两段——手机上一条全路径足够把标题挤没。
 */

export interface TabLike {
  id: string
  title: string
  cwd: string
  status: string
  unread?: boolean
  createdAt?: number
  updatedAt?: number
  /** 项目标签（桌面端按 cwd 下发；缺失/空 = 未打标签）。同一项目的会话共享。 */
  tags?: string[]
}

/** 整理方式。timeline = 单列表按时间排，不画分组头；tag = 标签 → 项目两级。 */
export type Organize = 'workspace' | 'timeline' | 'tag'
/** 排序依据。缺时间戳的条目一律沉底，保持原相对顺序。 */
export type SortBy = 'updated' | 'created'

export interface TabGroup<T extends TabLike> {
  /** 稳定的分组键（规范化 cwd；timeline 恒为空串） */
  key: string
  /** 分组标题（cwd 末两段） */
  label: string
  tabs: T[]
}

/**
 * 分组键的规范化：统一分隔符、去掉末尾分隔符，**Windows 盘符路径整串转小写**。
 *
 * 转小写只对盘符路径生效：Windows 文件系统大小写不敏感，`F:\Work\omp` 与
 * `f:/work/omp` 是同一个目录；POSIX 路径大小写敏感，套用同一规则会把
 * `/srv/App` 与 `/srv/app` 两个不同项目并成一组。
 */
export function normalizeCwd(cwd: string): string {
  const unified = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  return /^[a-zA-Z]:\//.test(unified) ? unified.toLowerCase() : unified
}

/** cwd 末两段：`F:/work/omp` → `work / omp`；单段时原样返回。展示保留原始大小写。 */
export function shortPath(cwd: string): string {
  const parts = cwd
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean)
  if (!parts.length) return cwd
  // 盘符段（`f:`）单独出现时没有信息量，去掉
  const meaningful = parts.length > 1 && /^[a-z]:$/i.test(parts[0]!) ? parts.slice(1) : parts
  return meaningful.slice(-2).join(' / ')
}

/** 稳定排序：时间戳相同的条目保序，避免列表每 2 秒推一次就自己抖动。 */
export function sortTabs<T extends TabLike>(tabs: T[], sortBy: SortBy): T[] {
  return tabs
    .map((tab, index) => ({
      tab,
      index,
      // 更新时间缺失时退回创建时间：旧版桌面端两者都没有，就按 0 沉底
      at: (sortBy === 'created' ? tab.createdAt : tab.updatedAt) || (sortBy === 'created' ? 0 : tab.createdAt) || 0,
    }))
    .sort((a, b) => b.at - a.at || a.index - b.index)
    .map((entry) => entry.tab)
}

/**
 * 分组。
 *
 * `collapsed` 只影响顺序无关的折叠状态（由视图持有），这里不参与。
 * 分组本身按「组内最新活动」降序，组内按所选依据排序——先看最近动过的项目。
 */
export function groupTabs<T extends TabLike>(
  tabs: T[],
  organize: Exclude<Organize, 'tag'>,
  sortBy: SortBy,
): TabGroup<T>[] {
  const sorted = sortTabs(tabs, sortBy)
  if (organize === 'timeline') {
    return sorted.length ? [{ key: '', label: '', tabs: sorted }] : []
  }
  const groups = new Map<string, TabGroup<T>>()
  for (const tab of sorted) {
    const key = normalizeCwd(tab.cwd) || `#${tab.id}`
    const group = groups.get(key)
    if (group) group.tabs.push(tab)
    else groups.set(key, { key, label: shortPath(tab.cwd), tabs: [tab] })
  }
  // Map 保持插入序：sorted 已按时间降序，组的首次出现顺序即组内最新时间序
  return [...groups.values()]
}

/** 未打标签项目的分组键（哨兵，视图层据此换文案） */
export const UNTAGGED_TAG = '__untagged__'

export interface TagTabGroup<T extends TabLike> {
  /** 标签名或未标签哨兵 */
  key: string
  /** 展示名（未标签组由视图层替换为本地化文案） */
  label: string
  /** 该标签下的项目分组（组内最新活动降序，与 workspace 视图同序） */
  projects: TabGroup<T>[]
}

/**
 * 按标签分组：标签做顶层、项目做第二层（桌面端「按标签」视图的手机对应物）。
 *
 * 无拖拽排序：标签组按组内最新活动降序（组的首次出现顺序，与 workspace 视图
 * 的排序语义一致），未标签组固定沉底；同一项目带多个标签会在多个组下出现。
 */
export function groupTabsByTag<T extends TabLike>(tabs: T[], sortBy: SortBy): TagTabGroup<T>[] {
  const projects = groupTabs(tabs, 'workspace', sortBy)
  const byTag = new Map<string, TagTabGroup<T>>()
  for (const project of projects) {
    const tags = [...new Set(project.tabs[0]?.tags?.filter(Boolean) ?? [])]
    const keys = tags.length ? tags : [UNTAGGED_TAG]
    for (const key of keys) {
      const group = byTag.get(key)
      if (group) group.projects.push(project)
      else byTag.set(key, { key, label: key, projects: [project] })
    }
  }
  const ordered = [...byTag.values()]
  // 未标签组固定末位：它不是用户起的归类，不该抢「最近动过」的头排
  const untaggedIndex = ordered.findIndex((group) => group.key === UNTAGGED_TAG)
  if (untaggedIndex >= 0) ordered.push(ordered.splice(untaggedIndex, 1)[0]!)
  return ordered
}

/** 相对时间：`刚刚` / `N 分钟前` / `N 小时前` / `N 天前`；stamp 无效返回空串。 */
export function relativeTime(stamp: number | undefined, now = Date.now()): string {
  if (!stamp || !Number.isFinite(stamp) || stamp <= 0) return ''
  const delta = now - stamp
  // 时钟偏差（桌面端比手机快）不该显示成「-3 分钟前」
  if (delta < 60_000) return '刚刚'
  const minutes = Math.floor(delta / 60_000)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

/** 自检：分组键规范化、排序稳定、相对时间的边界。改逻辑时先跑 `pnpm test mobile-tab-groups`。 */
export function selfCheck(): void {
  const tabs: TabLike[] = [
    { id: 'a', title: 'A', cwd: 'F:/work/omp', status: 'idle', updatedAt: 3000 },
    { id: 'b', title: 'B', cwd: 'f:\\WORK\\omp\\', status: 'running', updatedAt: 1000 },
    { id: 'c', title: 'C', cwd: 'F:/work/site', status: 'idle', updatedAt: 2000 },
  ]
  const grouped = groupTabs(tabs, 'workspace', 'updated')
  if (grouped.length !== 2) throw new Error(`workspace grouping: ${grouped.length}`)
  if (grouped[0]!.tabs.map((t) => t.id).join('') !== 'ab') throw new Error('同组未按更新时间排')
  if (grouped[0]!.label !== 'work / omp') throw new Error(`label: ${grouped[0]!.label}`)
  const tagged: TabLike[] = [
    { id: 'a', title: 'A', cwd: 'F:/work/omp', status: 'idle', updatedAt: 3000, tags: ['工作'] },
    { id: 'c', title: 'C', cwd: 'F:/work/site', status: 'idle', updatedAt: 2000 },
  ]
  const byTag = groupTabsByTag(tagged, 'updated')
  if (byTag.map((group) => group.key).join('|') !== `工作|${UNTAGGED_TAG}`) throw new Error('未标签组应沉底')
  if (byTag[0]!.projects.length !== 1 || byTag[0]!.projects[0]!.tabs[0]!.id !== 'a') throw new Error('标签组内项目错误')
  const timeline = groupTabs(tabs, 'timeline', 'updated')
  const created = sortTabs(
    [
      { id: 'x', title: '', cwd: '', status: '', createdAt: 0 },
      { id: 'y', title: '', cwd: '', status: '', createdAt: 5 },
    ],
    'created',
  )
  if (created[0]!.id !== 'y') throw new Error('缺时间戳应沉底')
  if (relativeTime(0) !== '') throw new Error('0 时间戳应返回空串')
  if (relativeTime(Date.now() - 30_000) !== '刚刚') throw new Error('刚刚')
  if (relativeTime(Date.now() - 90 * 60_000) !== '1 小时前') throw new Error('小时')
}
