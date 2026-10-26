/**
 * 专家角色库（Agency Agents）：浏览第三方角色清单，按部门批量装成 omp 原生子智能体。
 *
 * 与「人格市场」（`persona-market.ts`）的区别只在落地目标：那边把角色正文注入主会话
 * 的系统提示词（每轮都带），这里把正文写成 `~/.omp/agent/agents/<id>.md`——omp 每次
 * 委派前重读定义，装上即用、不必重启。角色正文平均 6.8K 字符、最长 28K，且含代码块
 * 与清单：走人格那条路会被 `composePersonaPromptFor` 压成单行，还要受 Windows
 * `cmd /C` 的命令行长度上限；写成文件两个问题都不存在。
 *
 * 三条硬约束（与 persona-market 同源，改动前先读）：
 * 1. **库是可选增强**：取不到清单只影响导入入口，已装好的子智能体照常工作。
 *    本模块对外只 reject，不把异常抛到 UI 之外。
 * 2. **失败绝不写坏缓存**：只在拉取 + 解析都成功后落盘，断网永远退化到旧清单。
 * 3. **宽解析**：索引是第三方 Markdown 表格，缺列、空行、改版都不能让面板崩；
 *    解析不出 id 的行直接跳过，一条都不剩则整体当失败（不把空清单写进缓存）。
 *
 * 缓存只存清单（id / 名称 / 描述 / 部门 / 正文路径），不存正文：276 份角色合计约
 * 3.3 MB，全量缓存会撑爆 localStorage 并拖慢启动；正文按需拉（导入那一刻才要）。
 */
import { saveSubagent } from '@/api/omp/commands'
import { stripFrontmatter } from './persona-market'

/** 拉取超时：库是可选功能，慢于 20s 就当失败，不占住导入弹窗 */
const FETCH_TIMEOUT_MS = 20_000

/** 批量导入的并发上限：CDN 单连接慢，串行导一个部门（几十条）会等到怀疑人生 */
const IMPORT_CONCURRENCY = 6

/** 清单缓存 key（按渠道各存一份：一个渠道挂了他渠道还在） */
const CACHE_KEY = 'ompdesktop-expert-library'

/**
 * 中文角色库的 npm 版本。钉死而不是 `latest`：清单里的 id 与包内文件必须同一版本
 * （`?meta` 给的路径与 AGENT-LIST 的行数是配套的）。上游发新版时改这一个常量，
 * 顺带核对 AGENT-LIST 的表格列布局有没有变（改版由宽解析兜住，不会崩，但会少条目）。
 */
const AGENCY_ZH_VERSION = '1.4.0'

/** 一个角色库渠道 */
export interface ExpertChannel {
  /** 稳定 id：缓存键与判重键用它，不改（改了等于换一个渠道） */
  id: string
  /** 中文界面展示名 */
  name: string
  /** 英文界面展示名 */
  nameEn: string
  /** 索引地址（AGENT-LIST.md） */
  indexUrl: string
  /** 文件清单地址（unpkg 的 ?meta）：角色 id → 包内真实路径 */
  fileListUrl: string
  /** 正文基址（拼在 promptFile 之前） */
  promptBase: string
  /**
   * 上游正文里没有中文仓的「原创」角色。英文渠道借中文仓的索引（那里有 kebab id
   * 与部门章节），但那些原创文件在上游不存在，必须从清单里剔掉。
   * 用字段而不是判渠道 id 后缀：渠道改名不会静默改变过滤行为。
   */
  noOriginals?: boolean
  /**
   * 备用渠道：默认不在下拉里展示（同 persona-market 的 EXTRA_CHANNELS 约定）。
   * 英文渠道的正文只能从 GitHub 走，实测国内网络时通时不通（一次 1.5s、一次 30s 超时），
   * 设为默认会让用户看到一个常年刷不出来的渠道。
   */
  extra?: boolean
}

const CHANNELS: readonly ExpertChannel[] = [
  {
    id: 'agency-zh',
    name: 'Agency Agents 中文版',
    nameEn: 'Agency Agents (Chinese)',
    indexUrl: `https://unpkg.com/agency-agents-zh@${AGENCY_ZH_VERSION}/AGENT-LIST.md`,
    fileListUrl: `https://unpkg.com/agency-agents-zh@${AGENCY_ZH_VERSION}/?meta`,
    promptBase: `https://unpkg.com/agency-agents-zh@${AGENCY_ZH_VERSION}`,
  },
]

/** 备用渠道（默认不展示）：见 ExpertChannel.extra 的说明 */
const EXTRA_CHANNELS: readonly ExpertChannel[] = [
  {
    id: 'agency-en',
    name: 'Agency Agents 英文版',
    nameEn: 'Agency Agents (English)',
    // 索引借用中文仓的 AGENT-LIST.md（有 kebab id 与部门章节），正文从上游英文仓取
    indexUrl: `https://unpkg.com/agency-agents-zh@${AGENCY_ZH_VERSION}/AGENT-LIST.md`,
    fileListUrl: `https://unpkg.com/agency-agents-zh@${AGENCY_ZH_VERSION}/?meta`,
    promptBase: 'https://cdn.jsdelivr.net/gh/msitarzewski/agency-agents@main',
    noOriginals: true,
    extra: true,
  },
]

/** 渠道 id → 渠道定义；未知 id 返回 null（调用方据此拒绝，不猜默认渠道） */
export function expertChannelOf(channelId: string): ExpertChannel | null {
  return [...CHANNELS, ...EXTRA_CHANNELS].find((channel) => channel.id === channelId) ?? null
}

/** 下拉展示的渠道（备用渠道不展示；缓存与历史导入仍按 id 解析得到） */
export function listExpertChannels(locale: string): Array<{ id: string; name: string }> {
  const zh = locale.toLowerCase().startsWith('zh')
  return CHANNELS.map((channel) => ({ id: channel.id, name: zh ? channel.name : channel.nameEn }))
}

/** 一位专家角色 */
export interface ExpertEntry {
  /**
   * kebab-case ASCII id，同时是 omp 子智能体名与包内文件名。
   * 不能用中文名当名字：实测有两组重名（威胁检测工程师、招聘专家），还有四个含 `/`
   * （FPGA/ASIC 数字设计工程师等），而子智能体名会被拼成文件路径。
   */
  id: string
  /** 中文名（UI 展示与 description 前缀；英文渠道下也只有这个，正文才是英文） */
  name: string
  description: string
  /** 部门 id（章节英文名的 kebab 形态，与包内一级目录一致） */
  deptId: string
  /** 部门展示名（章节中文名） */
  deptName: string
  /** 正文相对路径（可能含二级目录，如 /game-development/unity/unity-architect.md） */
  promptFile: string
  /** 上游标注的来源；`原创` 的角色在英文渠道没有对应正文 */
  source: 'original' | 'translated' | ''
}

export interface ExpertDepartment {
  id: string
  name: string
  /** 该部门可用角色数（渠道过滤后统计，不是上游自述的总数） */
  count: number
}

export interface ExpertLibrary {
  departments: ExpertDepartment[]
  entries: ExpertEntry[]
}

/** 一份缓存：某渠道某次拉到的清单 + 拉到的时间 */
interface LibraryCacheEntry {
  library: ExpertLibrary
  fetchedAt: number
}

type LibraryCacheShape = Partial<Record<string, LibraryCacheEntry>>

/* ---------- 索引解析（宽解析：坏行跳过，不整表失败） ---------- */

/**
 * 章节标题「## 公司经营部 (Company)」→ 部门 id 与展示名。
 *
 * 括号里的英文是目录名（Company→company、Paid Media→paid-media、GIS→gis）；
 * 「项目概览」「统计摘要」这类章节没有英文括号，不当部门处理。
 */
function parseSection(line: string): { dept: string; deptName: string } | null {
  const heading = /^##\s+(.+?)\s*$/.exec(line)
  if (!heading) return null
  const withEnglish = /^(.*?)\(([^)]+)\)\s*$/.exec(heading[1])
  if (!withEnglish) return null
  const dept = withEnglish[2].trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (!dept) return null
  return { dept, deptName: withEnglish[1].trim() || dept }
}

/** 表格行「| `id` | 中文名 | 描述 | 来源 |」→ 一条角色；id 不合法或列不全则 null */
function parseRow(line: string, dept: string, deptName: string): ExpertEntry | null {
  const cells = /^\|\s*`([^`]+)`\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|/.exec(line)
  if (!cells) return null
  const id = cells[1].trim()
  // 只收 kebab-case ASCII：这个名字会进文件路径与 omp 的子智能体标识符
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) return null
  const name = cells[2].trim()
  const description = cells[3].trim()
  if (!name || !description) return null
  const sourceCell = cells[4].trim()
  return {
    id,
    name,
    description,
    deptId: dept,
    deptName,
    promptFile: `/${dept}/${id}.md`,
    source: sourceCell.includes('原创') ? 'original' : sourceCell.includes('翻译') ? 'translated' : '',
  }
}

/** unpkg `?meta` 的 files[] → 角色 id → 包内真实路径（含二级目录） */
function parseFileList(raw: unknown): Map<string, string> {
  const map = new Map<string, string>()
  if (!raw || typeof raw !== 'object' || !('files' in raw)) return map
  const files = raw.files
  if (!Array.isArray(files)) return map
  for (const item of files) {
    if (!item || typeof item !== 'object' || !('path' in item)) continue
    const path = item.path
    if (typeof path !== 'string' || !path.endsWith('.md')) continue
    const name = path.slice(path.lastIndexOf('/') + 1, -3)
    if (!name || map.has(name)) continue
    map.set(name, path.startsWith('/') ? path : `/${path}`)
  }
  return map
}

/**
 * 索引正文 + 文件清单 → 角色条目。
 *
 * 文件清单缺（`?meta` 挂了）就退回「部门目录/文件名」这一条规则：276 条里只有游戏
 * 开发部的十几个文件在二级目录下，宁可少那几条也别让整个渠道打不开。清单可用时以
 * 清单为准，且**清单里没有的角色不展示**——正文必然 404，摆在列表里只会误导。
 */
export function parseExpertIndex(indexText: string, fileList: unknown): ExpertEntry[] {
  const paths = parseFileList(fileList)
  const entries: ExpertEntry[] = []
  const seen = new Set<string>()
  let dept = ''
  let deptName = ''
  for (const line of indexText.replace(/\r\n/g, '\n').split('\n')) {
    const section = parseSection(line)
    if (section) {
      dept = section.dept
      deptName = section.deptName
      continue
    }
    if (!dept) continue
    const entry = parseRow(line, dept, deptName)
    if (!entry || seen.has(entry.id)) continue
    seen.add(entry.id)
    const known = paths.get(entry.id)
    if (known) entry.promptFile = known
    else if (paths.size > 0) continue
    entries.push(entry)
  }
  return entries
}

/** 按渠道差异过滤（剔掉该渠道没有正文的原创角色）并汇总部门计数 */
export function buildExpertLibrary(channel: ExpertChannel, indexText: string, fileList: unknown): ExpertLibrary {
  const entries = parseExpertIndex(indexText, fileList).filter((entry) => !(channel.noOriginals && entry.source === 'original'))
  const departments: ExpertDepartment[] = []
  const byId = new Map<string, ExpertDepartment>()
  for (const entry of entries) {
    let dept = byId.get(entry.deptId)
    if (!dept) {
      dept = { id: entry.deptId, name: entry.deptName, count: 0 }
      byId.set(entry.deptId, dept)
      departments.push(dept)
    }
    dept.count += 1
  }
  return { departments, entries }
}

/* ---------- 缓存（localStorage，按渠道各一份） ---------- */

function readCache(): LibraryCacheShape {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    return parsed as LibraryCacheShape
  } catch {
    // 隐私模式 / 存储被禁 / JSON 损坏：当作没有缓存，不阻塞面板
    return {}
  }
}

function writeCache(shape: LibraryCacheShape): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(shape))
  } catch {
    // 写失败（配额 / 隐私模式）：本次刷新作废，下次重来。不清旧缓存——
    // 写失败意味着没被覆盖，旧缓存在盘上原样好着
  }
}

/** 读某渠道的缓存清单；没有返回 null */
export function readExpertCache(channelId: string): LibraryCacheEntry | null {
  const entry = readCache()[channelId]
  if (!entry || !Array.isArray(entry.library?.entries)) return null
  return entry
}

/* ---------- 拉取 ---------- */

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.text()
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}

/**
 * 拉取某渠道的清单并写入缓存；返回解析结果。
 *
 * **失败时绝不写缓存**：这一步是「刷新失败不致数据失效」的唯一保证——写入只在
 * fetch + 解析都成功之后发生，异常原样抛出，旧清单原地不动。
 * 文件清单拉不到不整体失败（退回目录规则），索引拉不到才算失败。
 */
export async function fetchExpertLibrary(channelId: string): Promise<ExpertLibrary> {
  const channel = expertChannelOf(channelId)
  if (!channel) throw new Error(`未知渠道：${channelId}`)
  const indexText = await fetchText(channel.indexUrl)
  let fileList: unknown = null
  try {
    fileList = await fetchJson(channel.fileListUrl)
  } catch {
    // 文件清单只是补充：拿不到就按「部门目录/文件名」推路径
    fileList = null
  }
  const library = buildExpertLibrary(channel, indexText, fileList)
  // 空清单不当成功：上游改版或返回了错对象时，写进去会把好缓存换成空
  if (library.entries.length === 0) throw new Error('empty expert list')
  writeCache({ ...readCache(), [channelId]: { library, fetchedAt: Date.now() } })
  return library
}

/* ---------- 导入 ---------- */

/** 一次批量导入的结果：装上几个、跳过几个（同名已存在）、失败几个 */
export interface ExpertImportResult {
  installed: string[]
  skipped: string[]
  failed: string[]
}

/** 正文地址：基址 + 相对路径（前导斜杠由索引侧保证，这里兜底补一个） */
export function expertPromptUrl(channel: ExpertChannel, promptFile: string): string {
  const rel = promptFile.startsWith('/') ? promptFile : `/${promptFile}`
  return `${channel.promptBase}${rel}`
}

/**
 * 从 `--- ... ---` 里取一个 YAML 标量（上游 frontmatter 全是简单 `k: v` 行，
 * 不值得为它引一个 YAML 解析器）。去掉首尾引号：部分文件的 description 带引号。
 */
function frontmatterValue(frontmatter: string, key: string): string {
  // 逐行找 `key:` 前缀：不用 RegExp 构造器，动态拼进模式串的 `\s` 会被模板字面量
  // 吃掉反斜杠（"\s*" === "s*"），静默匹配不到任何字段
  for (const line of frontmatter.split('\n')) {
    if (!line.startsWith(`${key}:`)) continue
    return line.slice(key.length + 1).trim().replace(/^["']|["']$/g, '')
  }
  return ''
}

/**
 * 剥掉 frontmatter，但把它的关键信息折进 description。
 *
 * persona-market 的导入是整段剥掉：那边正文进人格 body，元数据对模型没信息量。
 * 这里不能照做——omp 的子智能体清单里用户只看得到 name 与 description，而 name
 * 必须是英文 kebab id（见 ExpertEntry 的注释），中文名与专长描述要是跟着
 * frontmatter 一起剥了，276 条列表就全是无法一眼读懂的英文标识符。
 */
function splitRole(raw: string, entry: ExpertEntry): { description: string; systemPrompt: string } {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const block = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  const body = stripFrontmatter(raw)
  const roleDescription = frontmatterValue(block?.[1] ?? '', 'description') || entry.description
  return { description: `${entry.name} —— ${roleDescription}`, systemPrompt: body }
}

/**
 * 批量导入为 omp 子智能体（写用户级 `~/.omp/agent/agents/<id>.md`）。
 *
 * 两件刻意不做的事：
 * - **不覆盖同名条目**：同名意味着用户已经装过、或自己写过同名的定义，静默覆盖会
 *   吃掉用户的内容。已存在的一律跳过并回报，想重装先去子智能体面板删。
 * - **不写 tools 白名单**：上游角色手册里没有工具声明，省略 `tools` 即继承父会话
 *   工具集（omp 默认语义）；要收紧由用户在子智能体面板按需改。
 *
 * 单条失败不影响其他条，`failed` 带回 id 让界面一次说清。
 */
export async function importExperts(
  channelId: string,
  entries: ExpertEntry[],
  existingNames: Set<string>,
  onProgress?: (done: number, total: number) => void,
): Promise<ExpertImportResult> {
  const channel = expertChannelOf(channelId)
  const result: ExpertImportResult = { installed: [], skipped: [], failed: [] }
  if (!channel) {
    result.failed = entries.map((entry) => entry.id)
    return result
  }
  let done = 0
  const queue = [...entries]
  const workers = Array.from({ length: Math.min(IMPORT_CONCURRENCY, queue.length) }, async () => {
    while (queue.length > 0) {
      const entry = queue.shift()
      if (!entry) break
      try {
        if (existingNames.has(entry.id)) {
          result.skipped.push(entry.id)
          continue
        }
        const raw = await fetchText(expertPromptUrl(channel, entry.promptFile))
        const role = splitRole(raw, entry)
        if (!role.systemPrompt) throw new Error('empty prompt file')
        await saveSubagent({ name: entry.id, description: role.description, systemPrompt: role.systemPrompt })
        result.installed.push(entry.id)
      } catch {
        result.failed.push(entry.id)
      } finally {
        done += 1
        onProgress?.(done, entries.length)
      }
    }
  })
  await Promise.all(workers)
  return result
}

/** 仅供测试：复位缓存，避免用例之间互相污染 */
export function resetExpertLibraryForTest(): void {
  try {
    localStorage.removeItem(CACHE_KEY)
  } catch {
    // 无存储环境（纯 node）时忽略
  }
}
