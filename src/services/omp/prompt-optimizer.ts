/**
 * 提示词优化：用一个不进入会话注册表的一次性 omp RPC 会话完成改写。
 *
 * 生命周期在本模块内闭环：start → prompt → 轮询等待流式完成 →
 * 取最后一条 assistant 文本 → dispose（成功/失败/超时均回收子进程）。
 * 优化指令与场景提示随界面语言，场景由项目类型决定。
 */
import { i18n } from '@/languages'
import { bilingual, OPTIMIZE_SCENE_HINT } from '@/config/ompPrompts'
import { askOnce, OneshotError } from './oneshot'

const OPTIMIZE_TIMEOUT_MS = 120_000

export interface PromptOptimizeOptions {
  cwd?: string
  model?: string
  /** 业务类型（内置三类才有场景提示；自建类型无措辞时按无场景处理） */
  projectType?: string
}

/** 「优化后的提示词：」「Rewritten prompt:」这类模型爱加的前置标签 */
const LABEL_PREFIX_RE = /^(?:优化后的?提示词|改写后的?提示词|Rewritten prompt|Optimized prompt)\s*[:：]\s*/i

/** 去掉模型偶尔自作主张加的代码块/引号包裹，以及「优化后的提示词：」这类前置标签行 */
function unwrapAnswer(text: string): string {
  const trimmed = text.trim()
  const fence = /^```[\w-]*\r?\n([\s\S]*?)\r?\n?```$/.exec(trimmed)
  const body = fence ? fence[1] : trimmed
  const unwrapped = body.length > 1 && /^["“'](.*)["”']$/s.test(body) ? body.slice(1, -1).trim() : body.trim()
  // 标签行与正文是两回事：只剥标签，正文照常返回（整条判失败会把可用的改写结果一并丢掉）
  return unwrapped.replace(LABEL_PREFIX_RE, '').trim()
}

/**
 * 元模板判定：模型没改写，而是回了一份「叫用户怎么填」的说明。
 * 判据是整条内容都在讲“该怎么写提示词”（开头是第一人称指令 + 通篇不含用户原文的实质内容）。
 * 与 LABEL_PREFIX_RE 的区别：标签只是前缀，剥掉后正文可用；元模板剥完也没正文。
 */
function looksLikeMeta(text: string): boolean {
  const head = text.trim().slice(0, 80)
  return /^(请优化以下|以下是优化|请把下面的|Here is how|Here's how)/.test(head)
}

/**
 * 改写提示词；失败抛错（调用方负责 toast 与保持原文）。
 * 优化期间调用方应禁用发送，避免把未改写完成的内容发进对话。
 */
export async function optimizePrompt(raw: string, options: PromptOptimizeOptions = {}): Promise<string> {
  const text = raw.trim()
  if (!text) throw new Error(i18n.global.t('omp.optimizeEmpty'))

  const locale = i18n.global.locale.value
  const sceneHint = options.projectType ? OPTIMIZE_SCENE_HINT[options.projectType] : undefined
  const scene = sceneHint ? `\n${bilingual(sceneHint, locale)}` : ''
  // 规则独立成段且带编号：混在一句里时模型只当建议（实测会编造技术栈、也守不住原语言）
  const rules = i18n.global.t('omp.optimizerRules')
  // 语言锚点写死一句「原样保留原文语言」：桌面版给用户会话注入的输出语言
  // （appendSystemPrompt）没接进这个一次性会话，这里不强调就没有兜底
  const keepLanguage = i18n.global.t('omp.optimizerKeepLanguage')
  const instruction =
    `${i18n.global.t('omp.optimizerInstruction')}\n${scene}\n\n${rules}\n${keepLanguage}\n\n${text}`

  let answer: string
  try {
    answer = await askOnce(instruction, {
      cwd: options.cwd,
      model: options.model,
      timeoutMs: OPTIMIZE_TIMEOUT_MS,
      prefix: 'opt',
    })
  } catch (cause) {
    const timeout = cause instanceof OneshotError && cause.reason === 'timeout'
    throw new Error(i18n.global.t(timeout ? 'omp.optimizeTimeout' : 'omp.optimizeFailed'))
  }
  const cleaned = unwrapAnswer(answer)
  if (!cleaned) throw new Error(i18n.global.t('omp.optimizeFailed'))
  // 模型没照做、把「我在改写提示词」的元话语当正文返回：宁可报失败让用户留原文，
  // 也不要把一段指令塞进输入框（用户点优化是为了改写，拿到指令只会更困惑）
  if (looksLikeMeta(cleaned)) throw new Error(i18n.global.t('omp.optimizeFailed'))
  return cleaned
}
