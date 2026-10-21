/**
 * 模型能力标签：把 omp 上报的 `Model.input` 模态清单翻成「带图标的小标签」。
 *
 * **权威来源是 omp 的 `input` 字段**（`['text']` / `['text','image']` …），不按模型名猜——
 * 本机实测 22 个模型里恰好 4 个带 `image`（glm-4.6v / glm-5.3-flash / glm-5v-turbo /
 * glm-5.3-flashx），名字带 v 与否和真实能力并不一致，猜必错。
 *
 * **纯文本模型不显示任何标签**：`text` 是所有模型的公共基线，给每家都挂一个「文本」
 * 只会变成噪音（22 行里 22 个一模一样的标签）。所以这里只输出**超出文本**的能力。
 *
 * 缺失 `input` 时返回空数组（按纯文本处理），与「明确上报 `['text']`」观感一致。
 */
import type { OmpModelInfo } from '@/api/omp/types'

/** 能力标签：图标取 myui 图标白名单，labelKey 取应用词条（能力名需双语） */
export interface ModelCap {
  /** omp 上报的模态名，同时作 v-for key */
  modality: string
  /** myui 注册图标名（v0.23.0 内容类型四件套：Text / Picture / VideoCamera / VoiceWave） */
  icon: string
  /** 能力显示名（已翻译） */
  label: string
}

/**
 * 模态 → 图标 + 词条键。
 *
 * 只列 omp 可能上报且值得展示的模态；未收录的模态**不显示标签**
 * （宁可少标一个，也不要挂个 Unknown 图标凑数）。
 */
const MODALITY_ICONS: Record<string, { icon: string }> = {
  image: { icon: 'Picture' },
  video: { icon: 'VideoCamera' },
  audio: { icon: 'VoiceWave' },
  file: { icon: 'Postcard' },
}

/** 公共基线：出现在 `input` 里也不生成标签 */
const BASELINE_MODALITIES = new Set(['text'])

/**
 * 该模型要展示的能力标签（已排序，纯文本 → 空数组）。
 *
 * 顺序按 MODALITY_ICONS 的声明顺序而非 `input` 原序：omp 的上报顺序各家不一，
 * 固定顺序才能让同一能力在列表里始终占同一列、眼睛能扫。
 */
export function modelCaps(model?: OmpModelInfo | null, labels?: Record<string, string>): ModelCap[] {
  const input = model?.input
  if (!input?.length) return []
  const caps: ModelCap[] = []
  for (const [modality, meta] of Object.entries(MODALITY_ICONS)) {
    if (!input.includes(modality)) continue
    caps.push({
      modality,
      icon: meta.icon,
      label: labels?.[modality] ?? modality,
    })
  }
  // 上报了白名单外的模态（如未来的新模态）时静默忽略，按已收录的展示
  return caps
}

/** 该模型是否只接受纯文本（用于决定要不要预留标签位） */
export function isTextOnlyModel(model?: OmpModelInfo | null): boolean {
  return modelCaps(model, {}).length === 0
}

/** `input` 里被白名单收录的模态（调试 / 测试用） */
export function knownModalities(model?: OmpModelInfo | null): string[] {
  return (model?.input ?? []).filter((item) => !BASELINE_MODALITIES.has(item))
}
