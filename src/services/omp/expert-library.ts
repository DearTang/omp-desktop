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
 * 缓存只存清单（id / 名称 / 描述 / 部门 / 正文路径），不存正文：328 份角色合计约
 * 3.5 MB，全量缓存会撑爆 localStorage 并拖慢启动；正文按需拉（导入那一刻才要）。
 *
 * 除「按部门浏览」外还有「按团队装」：上游 `strategy/runbooks.json` 给出 4 套
 * 现成名册（startup-mvp 18 人、enterprise-feature 22 人、marketing-campaign 14 人、
 * incident-response 10 人），全部 slug 都能在中文索引里解析到真实文件。装法是
 * 成员子智能体 + 一个主理人（`spawns` 只含本团成员）+ 一张「成员并行 → 主理人收口」
 * 的工作流，复用 `expert-team.ts` 的生成器（人格市场那边同源）。
 */
import { saveSubagent, saveWorkflow } from '@/api/omp/commands'
import { httpGetJson, httpGetText } from '@/services/http-get'
import { buildLeadSystemPrompt, buildMemberSystemPrompt, buildTeamWorkflow, teamAgentName } from './expert-team'
import { stripFrontmatter } from './persona-market'
import { analyzeWorkflowDefinition } from './workflow-definition'

/** 拉取超时：库是可选功能，慢于 20s 就当失败，不占住导入弹窗 */
const FETCH_TIMEOUT_MS = 20_000

/** 批量导入的并发上限：CDN 单连接慢，串行导一个部门（几十条）会等到怀疑人生 */
const IMPORT_CONCURRENCY = 6

/** 清单缓存 key（按渠道各存一份：一个渠道挂了他渠道还在） */
const CACHE_KEY = 'ompdesktop-expert-library'

/**
 * 中文仓的分支引用。
 *
 * 不能用 npm 版本号：中文包在 registry 上停在 1.4.0（2026-08-28，276 条），而
 * GitHub main 的 package.json 已是 1.5.0、AGENT-LIST 有 328 条（2026-10-17），
 * 且 1.5.0 从未发布到 npm（registry 查该版本返回 version not found）。
 * 走 jsdelivr 的 gh 通道按 main 取，才拿得到新增的 52 条。
 *
 * 代价是 `@main` 会漂移：索引与正文可能短暂不同步，单条落 `failed`，不清缓存。
 * 要钉死就换成 `@<commit sha>`，代价是每次上游更新要手改这里。
 */
const AGENCY_ZH_REF = 'main'
const AGENCY_ZH_BASE = `https://cdn.jsdelivr.net/gh/jnMetaCode/agency-agents-zh@${AGENCY_ZH_REF}`
const AGENCY_EN_BASE = 'https://cdn.jsdelivr.net/gh/msitarzewski/agency-agents@main'

/** 一个角色库渠道 */
export interface ExpertChannel {
  /** 稳定 id：缓存键与判重键用它，不改（改了等于换一个渠道） */
  id: string
  /** 中文界面展示名 */
  name: string
  /** 英文界面展示名 */
  nameEn: string
  /** 索引地址（AGENT-LIST.md 或上游 README.md） */
  indexUrl: string
  /**
   * 文件清单地址（unpkg 的 ?meta）：角色 id → 包内真实路径。
   * 空串 = 不用清单，按索引章节推路径（中文仓走这条路：jsdelivr 的 data API
   * 只覆盖 182/328 个文件，而章节推导实测 328/328 命中）。
   */
  fileListUrl: string
  /** 正文基址（拼在 promptFile 之前） */
  promptBase: string
  /**
   * 索引格式。`agent-list`（缺省）= 中文仓的「## 部门 (English)」+ 表格；
   * `readme` = 上游 README 的「### X Division」+ 表格（表格里直接给真实路径）。
   */
  indexFormat?: 'agent-list' | 'readme'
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
    indexUrl: `${AGENCY_ZH_BASE}/AGENT-LIST.md`,
    fileListUrl: '',
    promptBase: AGENCY_ZH_BASE,
  },
]

/** 备用渠道（默认不展示）：见 ExpertChannel.extra 的说明 */
const EXTRA_CHANNELS: readonly ExpertChannel[] = [
  {
    id: 'agency-en',
    name: 'Agency Agents 英文版',
    nameEn: 'Agency Agents (English)',
    // 上游 README 的 Roster 段就是完整索引（283 行表格，每行直接给真实相对路径，
    // 15 条二级目录也已包含），比借中文索引再猜路径准确。
    indexUrl: `${AGENCY_EN_BASE}/README.md`,
    fileListUrl: '',
    promptBase: AGENCY_EN_BASE,
    indexFormat: 'readme',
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

/** 章节标题「## 公司经营部 (Company)」→ 部门 id 与展示名。
 *
 * 括号里的英文是目录名（Company→company、Paid Media→paid-media、GIS→gis）；
 * 「项目概览」「统计摘要」这类章节没有英文括号，不当部门处理。
 */
function parseSection(line: string): { dept: string; deptName: string } | null {
  const heading = /^##\s+(.+?)\s*$/.exec(line)
  if (!heading) return null
  const withEnglish = /^(.*?)\(([^)]+)\)\s*$/.exec(heading[1])
  if (!withEnglish) return null
  const dept = kebab(withEnglish[2])
  if (!dept) return null
  return { dept, deptName: withEnglish[1].trim() || dept }
}

/** 任意文字 → kebab 目录名（英文括号内容与 `### 子节` 共用同一套规则） */
function kebab(text: string): string {
  return text.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/**
 * 三级标题「### Unity」→ 二级目录名。
 *
 * 中文索引里营销部与游戏开发部各有一批子节：营销部的子节是中文（`国内平台`/`出海营销`/
 * `通用`），kebab 后为空串 → 平铺；游戏开发部的子节是英文引擎名（Unity/Godot/
 * Unreal Engine…）→ 真实二级目录。实测这条规则 328/328 命中仓内文件。
 */
function parseSubsection(line: string): string | null {
  const heading = /^###\s+(.+?)\s*$/.exec(line)
  if (!heading) return null
  return kebab(heading[1])
}

/** 表格行「| `id` | 中文名 | 描述 | 来源 |」→ 一条角色；id 不合法或列不全则 null */
function parseRow(line: string, dept: string, deptName: string, sub = ''): ExpertEntry | null {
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
    promptFile: sub ? `/${dept}/${sub}/${id}.md` : `/${dept}/${id}.md`,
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
 * 中文索引正文 + 文件清单 → 角色条目。
 *
 * 路径规则：`## 部门 (English)` 定一级目录，`### 子节` 的英文名定二级目录
 * （中文子节 kebab 后为空 → 平铺）。文件清单可用时以清单为准，且**清单里没有的
 * 角色不展示**——正文必然 404，摆在列表里只会误导。
 */
export function parseExpertIndex(indexText: string, fileList: unknown): ExpertEntry[] {
  const paths = parseFileList(fileList)
  const entries: ExpertEntry[] = []
  const seen = new Set<string>()
  let dept = ''
  let deptName = ''
  let sub = ''
  for (const line of indexText.replace(/\r\n/g, '\n').split('\n')) {
    const section = parseSection(line)
    if (section) {
      dept = section.dept
      deptName = section.deptName
      sub = ''
      continue
    }
    const subsection = parseSubsection(line)
    if (subsection !== null) {
      sub = subsection
      continue
    }
    if (!dept) continue
    const entry = parseRow(line, dept, deptName, sub)
    if (!entry || seen.has(entry.id)) continue
    seen.add(entry.id)
    const known = paths.get(entry.id)
    if (known) entry.promptFile = known
    else if (paths.size > 0) continue
    entries.push(entry)
  }
  return entries
}

/**
 * 上游 README 的 Roster 段 → 角色条目。
 *
 * 上游没有独立索引文件，但 README 的「## 🎨 The Agency Roster」到下一个 `## ` 之间
 * 就是完整清单：18 个 `### X Division` 章节 + 283 行表格，**每行直接给出真实相对路径**
 * （15 条二级目录也已包含）。所以不需要文件清单，也不需要猜目录。
 *
 * 三级标题只在 `### X Division` 时切部门：游戏开发部里还有 `#### Cross-Engine Agents
 * (Engine-Agnostic)` 这类四级标题，`### Scenario 1` 之类的非 roster 章节靠 `## ` 边界挡掉。
 */
export function parseReadmeIndex(text: string): ExpertEntry[] {
  const entries: ExpertEntry[] = []
  const seen = new Set<string>()
  let inRoster = false
  let dept = ''
  let deptName = ''
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (!inRoster) {
      if (/^##\s+.*The Agency Roster/.test(line)) inRoster = true
      continue
    }
    // roster 段结束：任何二级标题
    if (/^##\s/.test(line)) break
    const heading = /^###\s+(.+?)\s*$/.exec(line)
    if (heading) {
      const label = heading[1].replace(/^[^\p{L}\p{N}]+/u, '').replace(/\s+Division\s*$/i, '').trim()
      dept = kebab(label)
      deptName = label || dept
      continue
    }
    // 表格行「| 🎨 [Frontend Developer](engineering/engineering-frontend-developer.md) | 专长 | 何时用 |」
    const cells = /^\|\s*[^|]*?\[([^\]]+)\]\(([a-z0-9-]+\/[a-z0-9\-/]+\.md)\)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|/.exec(line)
    if (!cells || !dept) continue
    const path = cells[2]
    const id = path.slice(path.lastIndexOf('/') + 1, -3)
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(id) || seen.has(id)) continue
    const name = cells[1].trim()
    const specialty = cells[3].trim()
    const when = cells[4].trim()
    const description = [specialty, when].filter(Boolean).join('；')
    if (!name || !description) continue
    seen.add(id)
    entries.push({
      id,
      name,
      description,
      deptId: dept,
      deptName,
      promptFile: `/${path}`,
      // 上游 README 不分原创/翻译：该字段只用于中文仓的英文渠道过滤
      source: '',
    })
  }
  return entries
}

/**
 * 索引正文 + 文件清单 → 部门与角色条目。
 *
 * `indexFormat === 'readme'` 走上游 README 解析（表格自带真实路径，不需要清单）；
 * 否则走中文索引（章节推路径 + 可选清单校正）。
 */
export function buildExpertLibrary(channel: ExpertChannel, indexText: string, fileList: unknown): ExpertLibrary {
  const entries = channel.indexFormat === 'readme' ? parseReadmeIndex(indexText) : parseExpertIndex(indexText, fileList)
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
  return httpGetText(url, { timeoutMs: FETCH_TIMEOUT_MS })
}

async function fetchJson(url: string): Promise<unknown> {
  return httpGetJson(url, { timeoutMs: FETCH_TIMEOUT_MS })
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
  // 没有文件清单地址（中文仓/上游 README）就跳过这次请求：路径由索引章节推出来
  let fileList: unknown = null
  if (channel.fileListUrl) {
    try {
      fileList = await fetchJson(channel.fileListUrl)
    } catch {
      // 文件清单只是补充：拿不到就按「部门目录/文件名」推路径
      fileList = null
    }
  }
  const library = buildExpertLibrary(channel, indexText, fileList)
  // 空清单不当成功：上游改版或返回了错对象时，写进去会把好缓存换成空
  if (library.entries.length === 0) throw new Error('empty expert list')
  writeCache({ ...readCache(), [channelId]: { library, fetchedAt: Date.now() } })
  return library
}

/* ---------- 团队名册（上游 strategy/runbooks.json） ---------- */

/**
 * 上游的现成团队名册。中文仓没有这份文件（`strategy/` 下只有 playbook 文档），
 * 所以固定从上游取；slug 与中文索引的 id 同域，实测 4 套名册的 64 个成员
 * 全部能在中文索引里解析到真实文件。
 */
const RUNBOOKS_URL = `${AGENCY_EN_BASE}/strategy/runbooks.json`

/** 一套现成团队：成员是角色 id（= 索引里的 kebab id） */
export interface ExpertRunbook {
  slug: string
  title: string
  summary: string
  /** NEXUS 规模档（Full / Sprint / Micro），只用于展示 */
  mode: string
  /** 名册角色 id，去重保序；首位是上游自己排的协调者 */
  agents: string[]
}

/** `runbooks.json` → 名册。缺字段、空 roster 一律跳过，不整表失败。 */
export function parseRunbooks(raw: unknown): ExpertRunbook[] {
  if (!raw || typeof raw !== 'object' || !('runbooks' in raw)) return []
  const list = raw.runbooks
  if (!Array.isArray(list)) return []
  const out: ExpertRunbook[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    if (!('slug' in item) || !('title' in item) || !('roster' in item)) continue
    const slug = typeof item.slug === 'string' ? item.slug.trim() : ''
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    if (!slug || !title || seen.has(slug)) continue
    if (!Array.isArray(item.roster)) continue
    const agents: string[] = []
    for (const group of item.roster) {
      if (!group || typeof group !== 'object' || !('agents' in group)) continue
      if (!Array.isArray(group.agents)) continue
      for (const member of group.agents) {
        if (typeof member !== 'string') continue
        const id = member.trim()
        if (id && !agents.includes(id)) agents.push(id)
      }
    }
    if (agents.length === 0) continue
    seen.add(slug)
    out.push({
      slug,
      title,
      summary: 'summary' in item && typeof item.summary === 'string' ? item.summary.trim() : '',
      mode: 'mode' in item && typeof item.mode === 'string' ? item.mode.trim() : '',
      agents,
    })
  }
  return out
}

/** 拉取团队名册。失败原样抛出（调用方按「团队 tab 打不开」处理，不影响按部门浏览）。 */
export async function fetchRunbooks(): Promise<ExpertRunbook[]> {
  const raw = await fetchJson(RUNBOOKS_URL)
  return parseRunbooks(raw)
}

/** 一次团队导入的结果 */
export interface ExpertTeamImportResult {
  /** 装上的成员子智能体名 */
  installed: string[]
  /** 没装上的成员 id */
  failed: string[]
  /** 主理人子智能体名；空串 = 没装上 */
  leadAgentName: string
  /** 生成的工作流 id；空串 = 没生成 */
  workflowId: string
  workflowSkipReason?: 'no-members' | 'lead-missing' | 'no-workspace'
  workflowError?: string
}

/**
 * 按名册导入一整套专家团：成员子智能体 + 主理人（`spawns` 只含本团成员）+ 工作流。
 *
 * 命名带 `team-runbook-<slug>-` 前缀：人格市场的专家团也用 `team-<slug>-` 命名，
 * 两者撞上会静默覆盖（市场里 `startup-mvp` 这类 slug 并不唯一）。多一段来源前缀
 * 让两个来源的团队各自独立。
 *
 * 名册首位当主理人（上游自己把协调者排在 Core Team 第一位）。成员与主理人都
 * 走 `expert-team.ts` 的正文包装器，与人格市场那套编排纪律完全一致。
 * 不回滚：已装上的成员有价值，失败名单带回界面让用户重试。
 */
export async function importExpertTeam(
  channelId: string,
  runbook: ExpertRunbook,
  library: ExpertLibrary,
  existingNames: Set<string>,
  options?: { cwd?: string },
  onProgress?: (done: number, total: number) => void,
): Promise<ExpertTeamImportResult> {
  const channel = expertChannelOf(channelId)
  const result: ExpertTeamImportResult = { installed: [], failed: [], leadAgentName: '', workflowId: '' }
  if (!channel) {
    result.failed = [...runbook.agents]
    return result
  }
  const byId = new Map(library.entries.map((entry) => [entry.id, entry]))
  const resolved = runbook.agents.map((id) => byId.get(id)).filter((entry): entry is ExpertEntry => Boolean(entry))
  // 主理人按名册首位的 **id** 取，不能拿「第一个解析到的成员」顶替：
  // 上游改了协调者 id 时，顶替会让团队结构悄悄变形（成员被当成主理人）。
  const leadId = runbook.agents[0] ?? ''
  const lead = leadId ? byId.get(leadId) : undefined
  const members = resolved.filter((entry) => entry.id !== lead?.id)
  const teamSlugValue = `runbook-${runbook.slug}`
  let done = 0
  const queue = [...members]
  const workers = Array.from({ length: Math.min(IMPORT_CONCURRENCY, Math.max(queue.length, 1)) }, async () => {
    while (queue.length > 0) {
      const entry = queue.shift()
      if (!entry) break
      const agentName = teamAgentName(teamSlugValue, entry.id)
      try {
        if (existingNames.has(agentName)) {
          result.installed.push(agentName)
          continue
        }
        const raw = await fetchText(expertPromptUrl(channel, entry.promptFile))
        const role = splitRole(raw, entry)
        if (!role.systemPrompt) throw new Error('empty prompt file')
        await saveSubagent({
          name: agentName,
          description: `【${runbook.title}】${role.description}`,
          tools: role.tools,
          systemPrompt: buildMemberSystemPrompt(role.systemPrompt),
        })
        result.installed.push(agentName)
      } catch {
        result.failed.push(entry.id)
      } finally {
        done += 1
        onProgress?.(done, members.length)
      }
    }
  })
  await Promise.all(workers)

  if (result.installed.length === 0) {
    result.workflowSkipReason = 'no-members'
    return result
  }

  const roster = members
    .filter((entry) => result.installed.includes(teamAgentName(teamSlugValue, entry.id)))
    .map((entry) => ({
      memberId: entry.id,
      displayName: entry.name,
      profession: entry.deptName,
      agentName: teamAgentName(teamSlugValue, entry.id),
    }))
  const leadAgentName = teamAgentName(teamSlugValue, 'lead')
  // 名册首位的角色在当前索引里解析不到：成员照装，但主理人与工作流跳过
  if (!lead) {
    result.workflowSkipReason = 'lead-missing'
    return result
  }
  // 与成员同一契约：已存在的同名定义一律复用，不覆盖（用户可能改过它）
  if (existingNames.has(leadAgentName)) {
    result.leadAgentName = leadAgentName
  } else {
    try {
      const raw = await fetchText(expertPromptUrl(channel, lead.promptFile))
      const role = splitRole(raw, lead)
      if (!role.systemPrompt) throw new Error('empty prompt file')
      await saveSubagent({
        name: leadAgentName,
        description: `${runbook.title}主理人：需要该场景多专家并行研判时派发；调度本团成员并收口综合报告。`,
        spawns: roster.map((entry) => entry.agentName).join(','),
        tools: role.tools,
        systemPrompt: buildLeadSystemPrompt(role.systemPrompt, roster),
      })
      result.leadAgentName = leadAgentName
    } catch {
      result.workflowSkipReason = 'lead-missing'
      return result
    }
  }

  if (!options?.cwd) {
    result.workflowSkipReason = 'no-workspace'
    return result
  }
  const definition = buildTeamWorkflow({
    teamId: teamSlugValue,
    teamName: runbook.title,
    description: runbook.summary || `${runbook.title}：成员并行研判，主理人收口综合报告。`,
    leadAgentName,
    members: roster.map((entry) => ({ id: entry.memberId, name: entry.displayName, profession: entry.profession })),
  })
  const analysis = analyzeWorkflowDefinition(definition)
  if (!analysis.valid) {
    result.workflowError = analysis.diagnostics[0]?.message || '工作流定义校验失败'
    return result
  }
  try {
    await saveWorkflow(options.cwd, definition, 'user')
    result.workflowId = definition.id || ''
  } catch (error) {
    result.workflowError = error instanceof Error ? error.message : String(error)
  }
  return result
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
 *
 * 顺带做**工具名与模型的两项丢弃**（见 `ompToolsOf`）：Claude 生态的角色文件带
 * `tools: Read, Write, …` 与 `model: sonnet`，两者在 omp 下都不成立。
 */
function splitRole(raw: string, entry: ExpertEntry): { description: string; systemPrompt: string; tools?: string[] } {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const block = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  const front = block?.[1] ?? ''
  const body = stripFrontmatter(raw)
  const roleDescription = frontmatterValue(front, 'description') || entry.description
  const tools = ompToolsOf(frontmatterValue(front, 'tools'))
  return { description: `${entry.name} —— ${roleDescription}`, systemPrompt: body, tools }
}

/**
 * Claude 侧工具名 → omp 注册名。
 *
 * omp 的工具名是全小写（`read` / `write` / `bash` / `task`…），Claude 角色文件写的是
 * 首字母大写（`Read` / `Write` / `Bash`）。白名单匹配不上等于把该工具**禁掉**，
 * 比不给白名单更糟——所以只映射确知的等价项，映射不到的整条丢弃，宁可让该角色
 * 继承全部工具，也不留一份半错的白名单。
 *
 * `WebFetch` 落到 `read`：omp 的 read 直接支持读网页（`fetch.enabled` 默认开启），
 * 没有独立的抓取工具。
 */
const CLAUDE_TOOL_ALIASES: Record<string, string> = {
  read: 'read',
  write: 'write',
  edit: 'edit',
  bash: 'bash',
  glob: 'glob',
  grep: 'grep',
  lsp: 'lsp',
  websearch: 'web_search',
  webfetch: 'read',
  task: 'task',
  todo: 'todo',
}

/**
 * frontmatter 的 `tools` → omp 工具白名单。
 *
 * 全部工具都映射不到（或本来没写）时返回 undefined，调用方据此省略 `tools` 字段
 * ——省略即继承父会话工具集，与上游「没声明工具」的语义一致。
 * `model` 字段一律不读：`sonnet`/`opus` 这类 Claude 别名在 omp 没有对应物，
 * 写进定义只会让委派时模型解析失败。
 */
function ompToolsOf(raw: string): string[] | undefined {
  const mapped = raw
    .split(',')
    .map((piece) => CLAUDE_TOOL_ALIASES[piece.trim().toLowerCase()])
    .filter((name): name is string => Boolean(name))
  const unique = [...new Set(mapped)]
  return unique.length > 0 ? unique : undefined
}

/**
 * 批量导入为 omp 子智能体（写用户级 `~/.omp/agent/agents/<id>.md`）。
 *
 * 三件刻意做的事：
 * - **不覆盖同名条目**：同名意味着用户已经装过、或自己写过同名的定义，静默覆盖会
 *   吃掉用户的内容。已存在的一律跳过并回报，想重装先去子智能体面板删。
 * - **工具白名单只在能翻译时才写**：上游（Agency）角色没有 `tools` 字段，省略即继承
 *   父会话工具集；若正文来自 Claude 生态（带 `tools: Read, Write…`），按
 *   `CLAUDE_TOOL_ALIASES` 翻成 omp 注册名，翻不出来的整条丢弃。
 * - **`model` 一律丢弃**：`sonnet`/`opus` 在 omp 没有对应别名。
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
        await saveSubagent({
          name: entry.id,
          description: role.description,
          systemPrompt: role.systemPrompt,
          tools: role.tools,
        })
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
