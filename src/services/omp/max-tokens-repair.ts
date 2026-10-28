/**
 * 「max_tokens 超出上游合法区间」的自动修复。
 *
 * 上游对每个模型有硬性输出上限，超过就整轮 400（实测报文
 * `Invalid max_tokens value, the valid range of max_tokens is [1, 393216]`）。
 * 这个上限只有上游知道，客户端配置里拿不到，但**它就写在报错里**，所以能自动修：
 * 读报文里的上界 → 改写 models.yml 里该模型的 `maxTokens` → 让新会话生效。
 *
 * 关于「何时生效」（2026-10-28 实测，勿凭直觉改）：
 * - **新进程**会读到新值：起一个 omp，改盘，再 `get_available_models` → 拿到新值；
 * - **同一进程内**改盘后再读，拿到的仍是旧值；
 * - `set_model` 指向同一模型也**不会**触发重读。
 *
 * 所以修复后必须让会话进程重新起来。这里不擅自重启（会打断用户正在看的对话、
 * 且会话 id / 历史恢复由工作台掌握），只把配置改对并明确告知用户；
 * 用户新开或重开会话即生效。这比「静默重启」更可预期，也不会吞掉用户输入。
 */
import { readModelsConfig, saveModelsProvider } from '@/api/omp/commands'
import type { OmpCustomModel } from '@/api/omp/types'

/** 报文上限 → 实际写入值：留一点余量，避免「刚好等于上限」仍被某些网关拒绝 */
const CEILING_MARGIN_RATIO = 0.98

export interface RepairOutcome {
  /** 是否真的改写了配置 */
  repaired: boolean
  /** 写入的新值（未改写时为 0） */
  applied: number
  /** 改写的模型选择器（`provider/id`），仅在 repaired 时有值 */
  selector: string
}

/**
 * 从选择器里拆出 provider 与 model id。
 *
 * `state.status.model` 的形态通常是 `provider/id`，但模型 id 本身可能带 `/`
 * （如 `openrouter/anthropic/claude`），所以只按**第一个**斜杠切。
 * 历史/降级路径下它也可能只是裸 id，此时 provider 为空，由调用方按 id 反查。
 */
export function splitSelector(selector: string): { provider: string; modelId: string } | null {
  const text = selector.trim()
  if (!text) return null
  const index = text.indexOf('/')
  if (index <= 0) return { provider: '', modelId: text }
  if (index === text.length - 1) return { provider: text.slice(0, index), modelId: '' }
  return { provider: text.slice(0, index), modelId: text.slice(index + 1) }
}

/** 报文上界 → 落盘值（留余量、取整、不低于 1；非法输入返回 0 表示不动手） */
export function repairValueFor(ceiling: number): number {
  if (!Number.isFinite(ceiling) || ceiling <= 0) return 0
  return Math.max(1, Math.floor(ceiling * CEILING_MARGIN_RATIO))
}

/**
 * 判据：现有值是否真的越界到值得改写。
 *
 * 只在「当前值 > 上界」时动手 —— 当前值本来就合法（例如用户已经手动改过）
 * 就什么都不做，避免把用户的正确配置再压一遍。
 */
export function shouldRepair(currentMaxTokens: number, ceiling: number): boolean {
  if (!Number.isFinite(ceiling) || ceiling <= 0) return false
  return Number.isFinite(currentMaxTokens) && currentMaxTokens > ceiling
}

/**
 * 按报错上界修复指定模型的 `maxTokens`。
 *
 * 失败一律返回 `repaired: false` 而不抛：这是失败处理路径上的增强，
 * 修不好不能让原本的报错提示也跟着消失。
 */
export async function repairMaxTokens(selector: string, ceiling: number): Promise<RepairOutcome> {
  const target = splitSelector(selector)
  const next = repairValueFor(ceiling)
  if (!target || !target.modelId || next <= 0) return { repaired: false, applied: 0, selector: '' }

  let config
  try {
    config = await readModelsConfig()
  } catch {
    return { repaired: false, applied: 0, selector: '' }
  }

  // provider 已知就只认那一家；裸 id 时按模型 id 反查。
  // 反查必须唯一：多个供应商提供同名模型时不动手 —— 改错供应商比不修更糟。
  const candidates = config.providers.filter(
    (item) => (!target.provider || item.id === target.provider) && item.models.some((m) => m.id === target.modelId),
  )
  if (candidates.length !== 1) return { repaired: false, applied: 0, selector: '' }
  const provider = candidates[0]

  const index = provider.models.findIndex((model) => model.id === target.modelId)
  if (index < 0) return { repaired: false, applied: 0, selector: '' }
  const current = provider.models[index] as OmpCustomModel
  if (!shouldRepair(current.maxTokens, ceiling)) {
    return { repaired: false, applied: 0, selector: '' }
  }

  // 整份 models 列表回写（save_models_provider 的语义是整体覆盖该供应商的 models）
  const models = provider.models.map((model, position) =>
    position === index ? { ...model, maxTokens: next } : model,
  )
  try {
    await saveModelsProvider({ ...provider, models })
  } catch {
    return { repaired: false, applied: 0, selector: '' }
  }
  return { repaired: true, applied: next, selector: `${provider.id}/${target.modelId}` }
}
