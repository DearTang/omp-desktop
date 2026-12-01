/**
 * 人格库卡片的展示派生：一句话简介、职称兜底、正文字数、头像取色。
 *
 * 这些规则抽成纯函数是为了能单测（尤其简介的三级回填），组件只负责渲染。
 * 注意：这里产出的都是**界面文案素材**，不参与注入——注入文本仍由
 * `composePersonaPromptFor` 按 name + body 合成。
 */
import type { Persona } from '@/stores/modules/omp-personas'

/** 头像底色取自侧栏标注的八色调色板（--label-*），与项目既有色板同源 */
const AVATAR_TONES = ['red', 'orange', 'amber', 'green', 'teal', 'blue', 'violet', 'pink'] as const

export type PersonaAvatarTone = (typeof AVATAR_TONES)[number]

/**
 * 稳定取色：同一条人格永远同一色。
 * 用 djb2 而非随机，否则每次渲染/重载换色，网格的视觉锚点就失去意义。
 */
export function personaAvatarTone(id: string): PersonaAvatarTone {
  let hash = 5381
  for (let index = 0; index < id.length; index += 1) {
    hash = ((hash << 5) + hash + id.charCodeAt(index)) | 0
  }
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length]
}

/** 头像字：中文取首字、英文取首字母（大写）；空名回落「?」 */
export function personaAvatarLabel(name: string): string {
  const first = [...name.trim()][0] ?? ''
  return first ? first.toUpperCase() : '?'
}

/** 正文字数的展示形态：1000 以上给一位小数的 k（4.2k），10k 以上取整 */
export function formatPersonaSize(length: number): string {
  if (length < 1000) return String(length)
  const kilo = length / 1000
  const text = kilo >= 10 ? String(Math.round(kilo)) : kilo.toFixed(1)
  return `${text.replace(/\.0$/, '')}k`
}

/**
 * 正文首个有内容的行，剥掉 Markdown 标记。
 * 手写条目没有简介时用它兜底：用户写正文的第一句通常就是「这个角色是谁」。
 */
export function firstMeaningfulLine(body: string): string {
  for (const raw of body.split('\n')) {
    const line = raw
      .replace(/^\s*(\d+[.)]\s+|[-*+]\s+)?/, '')
      .replace(/^[\s>#*_`-]+/, '')
      .replace(/[*_`]/g, '')
      .trim()
    if (!line) continue
    return line.length > 80 ? `${line.slice(0, 80)}…` : line
  }
  return ''
}

export interface PersonaSummarySources {
  /** `<渠道>:<专家 id>` → 市场清单里的中文简介（只读缓存，不写回人格） */
  market: Map<string, string>
}

/**
 * 卡片一句话简介的三级回填：条目自带 → 市场清单 → 手写正文首行 → 空串。
 *
 * 市场条目查不到缓存时**不**拿正文首行凑数：市场正文开头是英文身份指令
 * （`# Marketing Content Creator Agent`），对人没有信息量，显示「暂无简介」更诚实。
 */
export function personaSummaryOf(persona: Persona, sources: PersonaSummarySources): string {
  const own = persona.summary?.trim()
  if (own) return own
  const key = persona.origin?.expertId
  const fromMarket = key ? sources.market.get(key)?.trim() : ''
  if (fromMarket) return fromMarket
  return persona.source === 'manual' ? firstMeaningfulLine(persona.body) : ''
}

/**
 * 职称行文字：专家职称，与名称相同就不重复展示（团队型专家的 profession
 * 常等于团队名，原样显示会出现「腾讯云技术支持 / 腾讯云技术支持」）。
 * 返回空串时由调用方按团队型 / 手写 / 专家兜底——i18n 文案不在这里硬编码。
 */
export function personaProfessionOf(persona: Persona): string {
  const profession = persona.origin?.profession?.trim() ?? ''
  return profession && profession !== persona.name.trim() ? profession : ''
}
