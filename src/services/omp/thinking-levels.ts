/**
 * 思考等级 × 模型适配。
 *
 * **权威来源是 omp**：`get_available_models` 逐模型上报 `thinking` 字段，
 * 里面 `efforts` 就是该模型真正接受的等级清单（omp 侧直接取 `model.thinking?.efforts ?? []`
 * 做校验与降级）。所以这里优先用 omp 的数据，不再靠模型名正则猜家族——
 * 那种猜法在新模型上必然猜错：本机实测 `glm-5.2` 只吃 `high/max`（无 minimal/medium），
 * `glm-5.3` 家族吃 `low/high/max` 且默认 `max`，`minimax-m3` 吃
 * `minimal/low/medium/high/xhigh`——同一个 "glm" 前缀下差异极大。
 *
 * 回落链（模型信息缺失时才会走到）：
 * 1. `reasoning === false` → 不支持思考；
 * 2. `thinking.efforts` → omp 的精确定义；
 * 3. `reasoning === true` 但无 efforts → 用全量等级表兜底（提交时由 omp 校验，失败会回滚并提示）。
 */
import type { OmpModelInfo, OmpThinkingSpec } from '@/api/omp/types'
import type { OmpSession } from './rpc-client'
import { THINKING_LEVELS, type ThinkingLevel } from '@/stores/modules/omp-settings'

/**
 * omp 的等级顺序表（实测 `gn = ["minimal","low","medium","high","xhigh","max"]`，
 * 19.6.0 起末尾多一档 `persistent`）。注意**不含 `off`**：`off` 在 omp 侧走独立的
 * `disableReasoning` 开关（`setDisableReasoning(level === 'off')`），不是 effort 取值，
 * 所以校验清单里没有它。
 */
export const OMP_EFFORT_ORDER: readonly ThinkingLevel[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent']

/** `off` 是跨模型通用的「关闭思考」开关（独立于 efforts） */
export const THINKING_OFF: ThinkingLevel = 'off'

/** 模型是否支持思考：清单未就绪（无模型信息）时按支持处理，等上报后收敛 */
export function supportsThinking(model?: OmpModelInfo | null): boolean {
  if (!model) return true
  return model.reasoning === true
}

/**
 * 该模型上报的思考等级清单（严格模式：只含 omp 明确定义的等级）。
 * 无 `thinking` 信息时返回 null，交给调用方决定是否兜底。
 */
export function effortsOf(model?: OmpModelInfo | null): ThinkingLevel[] | null {
  if (!model || model.reasoning !== true) return null
  return effortsOfSpec(model.thinking)
}

/**
 * 由「是否支持推理 + 思考规格」直接取等级清单。
 *
 * 模型管理里只有原始字段（`reasoning` 布尔 + `thinking` 原始对象/数组），
 * 拼不出完整的 `OmpModelInfo`；这里让同一套规则对两种输入都成立，
 * 免得模型管理自己再写一份「哪些档可选」的判断而与输入栏分叉。
 */
export function effortsOfSpec(thinking?: OmpThinkingSpec | null): ThinkingLevel[] | null {
  const efforts = thinking?.efforts
  if (!efforts?.length) return null
  // 只保留已知等级（omp 可能上报桌面端未收录的新等级，忽略之避免下拉出现未知项）
  const known = efforts.filter((level): level is ThinkingLevel => (THINKING_LEVELS as string[]).includes(level))
  return known.length ? known : null
}

/**
 * 指定模型可选的思考等级；不支持思考时返回空（选择器整体隐藏）。
 *
 * 支持思考时**一律带 `off`**（关闭思考对任何推理模型都成立），
 * 其余等级按 omp 上报的 efforts 收敛；ops 未上报 efforts 时才用全量兜底。
 */
export function thinkingLevelsFor(model?: OmpModelInfo | null): ThinkingLevel[] {
  if (!supportsThinking(model)) return []
  return thinkingLevelsForSpec(model?.reasoning, model?.thinking)
}

/** `thinkingLevelsFor` 的原始字段版：模型管理只有 `reasoning` + `thinking` 两个字段 */
export function thinkingLevelsForSpec(
  reasoning: boolean | undefined,
  thinking?: OmpThinkingSpec | null,
): ThinkingLevel[] {
  // reasoning === false 明确不支持；undefined 是「清单未就绪」，按支持处理
  // （与 supportsThinking 同一策略：等 omp 上报后再收敛）
  if (reasoning === false) return []
  const efforts = effortsOfSpec(thinking)
  if (!efforts) {
    // 有 reasoning 但没有精简清单：全量兜底（提交由 omp 校验，失败会回滚并提示）
    return [...THINKING_LEVELS]
  }
  return [THINKING_OFF, ...efforts]
}

/**
 * 模型档案里配置的「该模型默认思考强度」。
 *
 * 这是**桌面端偏好**（存 modelProfiles，不写 models.yml）：选中该模型时，
 * 输入栏的思考等级自动切到这一档。未配置返回 null，调用方沿用原有策略
 * （取该模型支持的最高档 / 就近迁移）。
 */
export function configuredLevelOf(profile: { thinkingLevel?: string } | null | undefined): ThinkingLevel | null {
  const level = profile?.thinkingLevel
  if (!level) return null
  return (THINKING_LEVELS as string[]).includes(level) ? (level as ThinkingLevel) : null
}

/**
 * omp 认为的默认等级（`thinking.defaultLevel`，如 glm-5.3 家族为 `max`）。
 * 用于选择器提示，不强制采用——用户/设置里的默认优先。
 */
export function defaultLevelOf(model?: OmpModelInfo | null): ThinkingLevel | null {
  const level = model?.thinking?.defaultLevel
  if (!level) return null
  return (THINKING_LEVELS as string[]).includes(level) ? (level as ThinkingLevel) : null
}

/**
 * 把期望等级收敛到该模型支持的清单内（对齐 omp 自身的降级逻辑 `hc()`：
 * 取不超过目标的最接近档，都不满足时取最低档）。
 *
 * 用途：切换模型后，把上一个模型的等级迁移到新模型，避免直接提交一个不支持的档。
 * 返回 null = 无从判断（模型信息缺失），调用方保持原值。
 */
export function normalizeThinkingLevel(model: OmpModelInfo | null | undefined, level: ThinkingLevel): ThinkingLevel | null {
  if (!model) return null
  if (level === THINKING_OFF) return THINKING_OFF
  const efforts = effortsOf(model)
  if (!efforts) return null
  if (efforts.includes(level)) return level
  // 与 omp 一致：按等级表顺序取「不超过目标」的最大档；没有更低的就用最低档
  const order = OMP_EFFORT_ORDER.filter((item) => efforts.includes(item))
  if (!order.length) return null
  const target = OMP_EFFORT_ORDER.indexOf(level)
  let picked: ThinkingLevel | undefined
  for (const item of order) {
    if (OMP_EFFORT_ORDER.indexOf(item) > target) break
    picked = item
  }
  return picked ?? order[0]
}

/** 按选择器在模型清单里找模型（`provider/id` 或裸 id 都认）。 */
export function thinkingModelBySelector(
  available: ReadonlyArray<OmpModelInfo>,
  selector: string | undefined,
): OmpModelInfo | null {
  if (!selector) return null
  return (
    available.find(
      (item) => `${item.provider ?? ''}/${item.id}` === selector || item.id === selector,
    ) ?? null
  )
}

/**
 * 精简会话的默认思考档：medium 按模型支持档位就近归一化；明确不支持思考的模型返回 null。
 * 模型信息缺失时退回 medium（由 omp 在启动时校验/降级）。
 */
export function leanDefaultThinkingOf(model?: OmpModelInfo | null): ThinkingLevel | null {
  if (model && model.reasoning === false) return null
  if (!model) return 'medium'
  return normalizeThinkingLevel(model, 'medium') ?? defaultLevelOf(model) ?? 'medium'
}

/**
 * 精简会话里用户是否手动改过思考档：以会话记录的当前档位与「切换前模型的精简默认档」
 * 比较（不依赖组件本地 touched 标记，应用重启/切会话后仍成立）。
 */
export function isLeanThinkingManuallyOverridden(
  thinking: string | undefined,
  available: ReadonlyArray<OmpModelInfo>,
  modelSelector: string | undefined,
): boolean {
  if (!thinking) return false
  const model = thinkingModelBySelector(available, modelSelector)
  const leanDefault = leanDefaultThinkingOf(model)
  return Boolean(leanDefault) && thinking !== leanDefault
}

/**
 * 对齐思考档所需的最小会话形状：真实调用方传 `OmpSession`，测试可传同形的假对象，
 * 不必构造完整 transcript state。
 */
export interface ThinkingLevelSession {
  setThinkingLevel(level: string): Promise<unknown>
  state: { status: { thinkingLevel: string; model?: string } }
}

/**
 * 精简会话切模型前的快照：`setModel` 会触发状态补拉，旧模型/旧档位必须在切换前取。
 * `thinking` 是切换前的档位——迁移目标只能从它算，补拉后的值已是新模型的档位。
 */
export interface LeanThinkingSwitch {
  lean: boolean
  manualOverride: boolean
  thinking: string
}

/**
 * 切模型前取快照；非精简会话返回 `lean: false`，后续对齐直接跳过。
 * `modelSelector` 供调用方在会话还没上报模型时补一个已知选择器（如设置里的默认模型）。
 */
export function leanThinkingSwitchOf(
  source: Pick<ThinkingLevelSession, 'state'> & { lean: boolean },
  available: ReadonlyArray<OmpModelInfo>,
  modelSelector?: string,
): LeanThinkingSwitch {
  const thinking = source.state.status.thinkingLevel
  if (!source.lean) return { lean: false, manualOverride: false, thinking }
  return {
    lean: true,
    manualOverride: isLeanThinkingManuallyOverridden(
      thinking,
      available,
      modelSelector || source.state.status.model,
    ),
    thinking,
  }
}

/**
 * 切模型后对齐思考档的唯一入口：普通会话按原规则，精简会话按 `snapshot` 走精简规则。
 * 五个调用点（输入栏 / 自动重试 / 自动切换 / 远程控制 / app 动作）共用，防止口径漂移。
 */
export async function carryThinkingLevelAfterSwitch(
  session: ThinkingLevelSession,
  selector: string,
  snapshot: LeanThinkingSwitch,
  options: {
    available: ReadonlyArray<OmpModelInfo>
    touched: boolean
    defaultThinking: ThinkingLevel
    profiles: Record<string, { thinkingLevel?: string } | undefined> | null | undefined
  },
): Promise<void> {
  await carryThinkingLevelToModel(session, selector, {
    ...options,
    ...(snapshot.lean
      ? { lean: true, leanManualOverride: snapshot.manualOverride, leanPreviousThinking: snapshot.thinking }
      : {}),
  })
}

/**
 * 切换模型后把思考等级对齐到新模型（桌面选择器与手机远程控制共用，单一实现）。
 *
 * 优先级（与 ComposerBar 的历史行为逐条一致）：
 * 1. 模型档案里配置的默认档（`profiles[selector].thinkingLevel`）——用户显式
 *    给这个模型定过档，切过来就照它走；
 * 2. 用户没手动调过等级（`touched` 为假）→ 取该模型支持的最高档；
 * 3. 其余情况就近迁移（omp 的降级规则：取不超过目标的最接近档）。
 *
 * 精简会话（`lean: true`）：忽略模型档案默认档；未手调（`leanManualOverride` 为假）
 * 时保持归一化 medium，手调过则就近迁移保留。
 *
 * 模型信息缺失时各步退化为「保持不动」，不会发出注定被拒的档位；
 * setThinkingLevel 失败静默——对齐是切模型的附带动作，不与主操作成败搅浑。
 */
export async function carryThinkingLevelToModel(
  session: ThinkingLevelSession,
  selector: string,
  options: {
    /** 候选模型清单（桌面传合并目录，远程路径传 omp 上报的会话内清单） */
    available: ReadonlyArray<OmpModelInfo>
    /** 用户是否手动选过思考等级：选过才就近迁移，否则切模型默认拉满最高档 */
    touched: boolean
    /** 全局默认思考等级（会话没有生效等级时的回退基准） */
    defaultThinking: ThinkingLevel
    /** 模型档案（settings.modelProfiles），键为 `provider/id` 选择器 */
    profiles: Record<string, { thinkingLevel?: string } | undefined> | null | undefined
    /** 精简会话：忽略模型档案默认档，按精简规则对齐思考档 */
    lean?: boolean
    /** 精简会话切换前是否已被用户手动改过思考档（调用方按切换前模型判断） */
    leanManualOverride?: boolean
    /** 精简会话切换前的档位（迁移基准；缺省用当前状态） */
    leanPreviousThinking?: string
  },
): Promise<void> {
  const model = thinkingModelBySelector(options.available, selector)
  const current = session.state.status.thinkingLevel || options.defaultThinking
  const configured = configuredLevelOf(options.profiles?.[selector])
  const efforts = effortsOf(model)
  let next: ThinkingLevel | null
  if (options.lean) {
    const leanDefault = leanDefaultThinkingOf(model)
    if (!leanDefault) return
    // 迁移基准优先用切换前的档位：状态补拉后 status 已是新模型的值
    const base = (options.leanPreviousThinking || current) as ThinkingLevel
    const manual = options.leanManualOverride === true && Boolean(base)
    next = manual ? (normalizeThinkingLevel(model, base) ?? leanDefault) : leanDefault
  } else if (configured) {
    // 配置档可能不被该模型接受（模型换版本后档位收窄）：仍按 omp 的降级规则就近收敛
    next = normalizeThinkingLevel(model, configured) ?? configured
  } else if (!current) {
    // 没有配置档、当前也没有生效等级：无从对齐，保持不动
    return
  } else if (efforts?.length) {
    // 新模型支持清单已知：按「用户是否自定义过等级」决定取最高档还是就近迁移
    next = options.touched ? normalizeThinkingLevel(model, current as ThinkingLevel) : efforts[efforts.length - 1]
  } else {
    next = normalizeThinkingLevel(model, current as ThinkingLevel)
  }
  if (!next || next === current) return
  // 会话内就近迁移：只改 omp 侧与本会话显示，不动全局默认思考等级。
  // 写入 state 必须以 omp 接受为前提：被拒的档位写进去，界面显示的等级
  // 与引擎实际使用的不一致，用户看不出「这次切换没生效」。
  const applied = await session.setThinkingLevel(next).then(
    () => true,
    () => false,
  )
  if (!applied) return
  session.state.status.thinkingLevel = next
}
