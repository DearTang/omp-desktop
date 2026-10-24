/**
 * 人格市场（多渠道）：拉取专家清单与正文，导入成本地人格条目。
 *
 * 背景：人格库若只有手写，用户要从零写一段「人设 + 方法论」，冷启动价值有限。
 * 专家市场是公开只读接口，运行时按需拉取 + 本地缓存，**不把原文打进安装包**：
 * 上游自述来源为 MIT 项目（msitarzewski/agency-agents），再分发的授权范围未经确认。
 *
 * 三条硬约束（改动前先读）：
 * 1. **市场是可选增强**。接口失败 / 断网只影响导入入口，手写人格与注入链路照常工作。
 *    本模块对外只 reject，绝不把异常抛到 UI 之外。
 * 2. **缓存失败绝不清空**。写入路径只在成功时执行：先保留旧缓存，新数据解析成功才替换。
 *    断网因此永远退化到旧缓存，而不是空列表（「刷新失败 = 数据失效」是这里最怕的事故）。
 * 3. **宽解析**。manifest 是第三方数据，缺字段、空数组、类型不对都不能让导入面板崩；
 *    能解析出名称与正文的条目才进候选集，其余静默跳过。
 *
 * 缓存只存**清单**（名称 / 职称 / 简介 / 分类 / 正文路径），不存正文：429 位专家的正文
 * 合计数 MB，全量缓存会撑爆 localStorage 并拖慢启动；正文按需拉取（导入那一刻才要）。
 */
import { createPersona, listPersonas } from '@/stores/modules/omp-personas'
import { saveSubagent } from '@/api/omp/commands'

/** 拉取超时：市场是可选功能，慢于 20s 就当失败，不占住导入面板 */
const FETCH_TIMEOUT_MS = 20_000

/** 清单缓存 key（按渠道各存一份：一个渠道挂了他渠道还在） */
const CACHE_KEY = 'ompdesktop-persona-market'

/**
 * 一个专家市场渠道。
 *
 * `promptBase` 与 `promptFilePrefix` 分开是因为两个渠道的正文路径规则不同：
 * WorkBuddy 的 promptFile 已含前导斜杠且相对市场根；GitHub 镜像把正文放在
 * `experts/prompts/` 下，需要额外前缀（实测 2026-10-24：裸拼会 404）。
 */
export interface PersonaChannel {
  /** 稳定 id：缓存键、判重键与来源徽标都用它，不改（改了等于换一个渠道） */
  id: string
  /** 展示名（按调用方语言取；两种都缺时回落 id） */
  name: string
  /** 清单地址 */
  manifestUrl: string
  /** 正文基址 */
  promptBase: string
  /** 正文相对路径前缀（拼在 promptFile 之前；WorkBuddy 为空串） */
  promptFilePrefix: string
}

/**
 * 内置渠道。
 *
 * 默认只带 WorkBuddy 官方渠道（实测 39ms / 1 MB，稳定）。
 *
 * GitHub 镜像（vbarter/workbuddy-experts，同源 manifest 的仓库副本）**不设为默认**：
 * 实测该主机从国内网络拉取 566 KB 清单需要 40 秒以上且经常直接失败，
 * 作为默认渠道会给用户展示一个常年刷不出来的渠道。它仍保留在代码里作为
 * 「怎么加第二个渠道」的样板——需要时在下面的 EXTRA_CHANNELS 里放开即可，
 * 或者按同样形状追加自定义渠道。
 */
const CHANNELS: readonly PersonaChannel[] = [
  {
    id: 'workbuddy',
    name: 'WorkBuddy 专家中心',
    manifestUrl: 'https://acc-1258344699.cos.accelerate.myqcloud.com/workbuddy/expert-marketplace/expert_center.json',
    promptBase: 'https://acc-1258344699.cos.accelerate.myqcloud.com/workbuddy/expert-marketplace',
    promptFilePrefix: '',
  },
]

/** 备用渠道（默认不启用；放开即生效，形状同 CHANNELS） */
const EXTRA_CHANNELS: readonly PersonaChannel[] = [
  {
    id: 'workbuddy-mirror',
    name: 'GitHub 镜像（workbuddy-experts）',
    manifestUrl: 'https://raw.githubusercontent.com/vbarter/workbuddy-experts/main/experts/manifest.json',
    promptBase: 'https://raw.githubusercontent.com/vbarter/workbuddy-experts/main',
    promptFilePrefix: 'experts/prompts',
  },
]

/** 全部渠道（可选 + 备用）：缓存读取、判重与历史导入都要能解析出备用渠道 */
function allChannels(): readonly PersonaChannel[] {
  return [...CHANNELS, ...EXTRA_CHANNELS]
}

/** 面板下拉展示的渠道（默认渠道；备用渠道不展示，见 CHANNELS 上方的说明） */
export function listPersonaChannels(locale: string): PersonaChannel[] {
  return CHANNELS.map((channel) => ({ ...channel, name: localizedName(channel, locale) }))
}

/** 渠道 id → 渠道定义；未知 id 返回 null（调用方据此拒绝，不猜默认渠道） */
export function personaChannelOf(channelId: string): PersonaChannel | null {
  return allChannels().find((channel) => channel.id === channelId) ?? null
}

/** 渠道名的语言形态：内置名自带中文，英文界面给一份等价译名 */
function localizedName(channel: PersonaChannel, locale: string): string {
  if (locale.toLowerCase().startsWith('en')) {
    return channel.id === 'workbuddy-mirror' ? 'GitHub mirror (workbuddy-experts)' : 'WorkBuddy Expert Center'
  }
  return channel.name
}

/**
 * 团队里的一位成员（主理人或普通成员）。
 *
 * 成员自带 promptFile：主理人与成员的正文是**分开的文件**，导入时要分别拉。
 * `role` 只用于展示与导入顺序（主理人先落人格，成员再落子智能体）。
 */
export interface MarketMember {
  id: string
  name: string
  profession: string
  promptFile: string
  role: 'lead' | 'member'
}

/** 一条市场专家（宽解析后的最小可用形态） */
export interface MarketExpert {
  id: string
  /** 展示名（按调用方语言取；两种都缺时回落 id） */
  name: string
  profession: string
  description: string
  tags: string[]
  /** 正文相对路径（manifest 的 promptFile） */
  promptFile: string
  /** 所属分类 id（manifest 的 categoryId，如 `02-Engineering`） */
  categoryId: string
  /** agent = 单人专家；team = 团队（主理人 + 成员，见 members） */
  expertType: 'agent' | 'team'
  /** 团队成员（含主理人，主理人 role='lead'）；单人专家为空数组 */
  members: MarketMember[]
}

/** 市场分类（清单 categories[] 的最小形态） */
export interface MarketCategory {
  id: string
  name: string
}

export interface PersonaMarket {
  categories: MarketCategory[]
  experts: MarketExpert[]
}

/** 一份缓存：某渠道某次拉到的清单 + 拉到的时间 */
interface MarketCacheEntry {
  market: PersonaMarket
  fetchedAt: number
}

type MarketCacheShape = Partial<Record<string, MarketCacheEntry>>

/** 双语文本字段：{ zh, en } 两种都可能是任意值，取不到就回落 */
function localized(value: unknown, locale: string): string {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return ''
  const record = value as Record<string, unknown>
  const preferred = locale.toLowerCase().startsWith('zh') ? record.zh : record.en
  if (typeof preferred === 'string' && preferred.trim()) return preferred.trim()
  for (const fallback of [record.en, record.zh]) {
    if (typeof fallback === 'string' && fallback.trim()) return fallback.trim()
  }
  return ''
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => localized(item, 'zh')).filter((text) => !!text)
}

/**
 * 宽解析 manifest：任何字段缺失都不抛错，只跳过该条。
 * 没有 promptFile 的条目导入不了（拿不到正文），直接不进候选集。
 */
export function parsePersonaMarket(raw: unknown, locale: string): PersonaMarket {
  const root = (raw ?? {}) as Record<string, unknown>
  const categories = (Array.isArray(root.categories) ? root.categories : [])
    .map((item): MarketCategory | null => {
      if (!item || typeof item !== 'object') return null
      const record = item as Record<string, unknown>
      const id = typeof record.id === 'string' ? record.id : ''
      if (!id) return null
      return { id, name: localized(record.name, locale) || id }
    })
    .filter((item): item is MarketCategory => item !== null)
  const experts = (Array.isArray(root.experts) ? root.experts : [])
    .map((item): MarketExpert | null => {
      if (!item || typeof item !== 'object') return null
      const record = item as Record<string, unknown>
      const id = typeof record.id === 'string' ? record.id : ''
      const promptFile = typeof record.promptFile === 'string' ? record.promptFile : ''
      if (!id || !promptFile) return null
      // 团队型专家才带 members；单人专家一律空数组（UI 据此分岔，不靠字段存在性猜）
      const members = record.expertType === 'team' ? parseMembers(record.members, locale) : []
      return {
        id,
        name: localized(record.displayName, locale) || id,
        profession: localized(record.profession, locale),
        description: localized(record.description, locale),
        tags: stringArray(record.tags),
        promptFile,
        categoryId: typeof record.categoryId === 'string' ? record.categoryId : '',
        expertType: record.expertType === 'team' ? 'team' : 'agent',
        members,
      }
    })
    .filter((item): item is MarketExpert => item !== null)
  return { categories, experts }
}

/** 宽解析团队成员：缺 id 或缺 promptFile 的成员导入不了，跳过 */
function parseMembers(raw: unknown, locale: string): MarketMember[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item): MarketMember | null => {
      if (!item || typeof item !== 'object') return null
      const record = item as Record<string, unknown>
      const id = typeof record.id === 'string' ? record.id : ''
      const promptFile = typeof record.promptFile === 'string' ? record.promptFile : ''
      if (!id || !promptFile) return null
      return {
        id,
        name: localized(record.displayName, locale) || id,
        profession: localized(record.profession, locale),
        promptFile,
        role: record.role === 'lead' ? 'lead' : 'member',
      }
    })
    .filter((item): item is MarketMember => item !== null)
}

/* ---------- 清单缓存（localStorage，按渠道各一份） ---------- */

function readCache(): MarketCacheShape {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    return parsed as MarketCacheShape
  } catch {
    // 隐私模式 / 存储被禁 / JSON 损坏：当作没有缓存，不阻塞面板
    return {}
  }
}

function writeCache(shape: MarketCacheShape): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(shape))
  } catch {
    // 写入失败（配额 / 隐私模式）：本次刷新作废，下次启动重来。不清旧缓存——
    // 旧缓存此时仍在盘上（写失败意味着没被覆盖）
  }
}

/** 读某渠道的缓存；没有返回 null */
export function readMarketCache(channelId: string): MarketCacheEntry | null {
  const entry = readCache()[channelId]
  if (!entry || !entry.market || !Array.isArray(entry.market.experts)) return null
  return entry
}

/**
 * 拉取某渠道的清单并写入缓存；返回解析结果。
 *
 * **失败时绝不写缓存**：这一步是「刷新失败不致数据失效」的唯一保证——
 * 写入只在 fetch + 解析都成功之后发生，异常原样抛出，旧缓存原地不动。
 */
export async function fetchPersonaMarket(channelId: string, locale: string): Promise<PersonaMarket> {
  const channel = personaChannelOf(channelId)
  if (!channel) throw new Error(`未知渠道：${channelId}`)
  const response = await fetch(channel.manifestUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const market = parsePersonaMarket(await response.json(), locale)
  // 空清单不当成功：上游改版或返回了错对象时，写进去会把好缓存换成空
  if (market.experts.length === 0) throw new Error('empty expert list')
  writeCache({ ...readCache(), [channelId]: { market, fetchedAt: Date.now() } })
  return market
}

/** 正文地址：渠道前缀 + manifest 相对路径（前导斜杠已由 manifest 保证，兜底补一个） */
function promptUrl(channel: PersonaChannel, promptFile: string): string {
  const rel = promptFile.startsWith('/') ? promptFile : `/${promptFile}`
  return channel.promptFilePrefix ? `${channel.promptBase}/${channel.promptFilePrefix}${rel}` : `${channel.promptBase}${rel}`
}

/**
 * 剥掉开头的 YAML frontmatter（`---` 到下一个 `---`）。
 * 只在**文件开头**是 `---` 时才剥：正文里出现的 `---` 是分隔线，不能动。
 */
export function stripFrontmatter(raw: string): string {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!text.startsWith('---\n')) return text.trim()
  const end = text.indexOf('\n---', 4)
  // 没有闭合的 `---`：不是 frontmatter，原样返回（宁可比剥不掉多留几行）
  if (end < 0) return text.trim()
  const rest = text.slice(text.indexOf('\n', end + 1) + 1)
  return rest.trim()
}

/**
 * 拉取一位专家的正文并写入人格库，返回新条目。
 *
 * frontmatter（`---` 之间的 name / description / emoji / color / vibe）整段剥掉：
 * 它是给客户端界面做头像与配色的元数据，对模型没有信息量，却会把人格库的正文预览
 * 与注入文本撑满一排「name: content-creator」这样的键值对。
 *
 * 来源记 `渠道 id + 专家 id`：判重、徽标与「已导入」都按这个联合键，
 * 两个渠道的同一专家算两条（用户可能想各留一份），换渠道不会顶掉已导入的条目。
 */
export async function importPersonaFromMarket(channelId: string, expert: MarketExpert): Promise<{ id: string }> {
  const channel = personaChannelOf(channelId)
  if (!channel) throw new Error(`未知渠道：${channelId}`)
  const response = await fetch(promptUrl(channel, expert.promptFile), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const body = stripFrontmatter(await response.text())
  if (!body) throw new Error('empty prompt file')
  const created = createPersona(expert.name, body, { expertId: `${channelId}:${expert.id}`, profession: expert.profession })
  if (!created) throw new Error('invalid persona')
  return { id: created.id }
}

/** 某渠道的某位专家是否已导入过（联合键判重，重复导入会攒出一堆同名条目） */
export function isExpertImported(channelId: string, expertId: string): boolean {
  const key = `${channelId}:${expertId}`
  return listPersonas().some((item) => item.origin?.expertId === key)
}

/** 拉取一个市场正文文件并剥掉 frontmatter；失败原样抛（调用方决定兜底） */
async function fetchPromptBody(channel: PersonaChannel, promptFile: string): Promise<string> {
  const response = await fetch(promptUrl(channel, promptFile), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const body = stripFrontmatter(await response.text())
  if (!body) throw new Error('empty prompt file')
  return body
}

/** 从正文 frontmatter 里取 description（子智能体的描述靠它；取不到用 profession 兜底） */
function frontmatterDescription(raw: string, fallback: string): string {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!text.startsWith('---\n')) return fallback
  const end = text.indexOf('\n---', 4)
  if (end < 0) return fallback
  const match = /^description:\s*(.+)$/m.exec(text.slice(0, end))
  const value = match?.[1]?.trim().replace(/^["']|["']$/g, '')
  return value || fallback
}

/** 一次团队导入的结果：人格装没装上、成员装了几个、哪几个失败了 */
export interface TeamImportResult {
  personaId: string
  /** 成功落为子智能体的成员名 */
  installedMembers: string[]
  /** 失败的成员名（正文拉取失败 / saveSubagent 报错） */
  failedMembers: string[]
}

/**
 * 导入一个团队型专家：主理人正文 → 人格，成员正文 → 子智能体。
 *
 * 为什么不回滚：一次写多个文件，中途失败时已装好的部分是有价值的（人格与
 * 部分成员），回滚会让「重试」更复杂。改为把失败的成员名带回界面，让用户
 * 知道哪几个没装上、可以重试。
 *
 * 成员逐个独立处理：一个成员拉取失败不影响其他成员。
 */
export async function importTeamFromMarket(channelId: string, expert: MarketExpert): Promise<TeamImportResult> {
  const channel = personaChannelOf(channelId)
  if (!channel) throw new Error(`未知渠道：${channelId}`)
  // 主理人用专家自己的 promptFile（manifest 的团队级字段），members 里的 lead 与之相同
  const leadBody = await fetchPromptBody(channel, expert.promptFile)
  const members = expert.members.filter((member) => member.role !== 'lead')
  const created = createPersona(expert.name, leadBody, {
    expertId: `${channelId}:${expert.id}`,
    profession: expert.profession,
    team: members.map((member) => member.name),
  })
  if (!created) throw new Error('invalid persona')

  const installedMembers: string[] = []
  const failedMembers: string[] = []
  for (const member of members) {
    try {
      const response = await fetch(promptUrl(channel, member.promptFile), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const text = await response.text()
      const body = stripFrontmatter(text)
      if (!body) throw new Error('empty prompt file')
      await saveSubagent({
        name: member.id,
        description: frontmatterDescription(text, member.profession || member.name),
        systemPrompt: body,
      })
      installedMembers.push(member.name)
    } catch {
      failedMembers.push(member.name)
    }
  }
  return { personaId: created.id, installedMembers, failedMembers }
}
