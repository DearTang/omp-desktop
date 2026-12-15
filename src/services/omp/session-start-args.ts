/**
 * 会话启动参数里的模型 / 思考等级。
 *
 * 关键约束（2026-10-13 实测 omp 18.10.3）：
 * - **只带 `--resume`**：omp 会从会话文件恢复该会话最后一次使用的模型与思考等级
 *   （取最后一条 `model_change`；思考等级取 `thinking_level_change`，
 *   都没有时回退最后一条 assistant 消息的 provider/model）；
 * - **`--resume` + `--model` / `--thinking`**：命令行值**覆盖**会话记录。
 *
 * 所以恢复历史会话时绝不能带上全局默认——那正是「每次打开旧会话都被换成默认模型」
 * 的成因。反过来，新会话没有会话记录可恢复，必须显式给默认值。
 *
 * 恢复会话的模型处理分三档（详见 sessionSpawnModelArgs 内注释）：
 * - forceModel（自动切换登记 / 失效回退）优先；
 * - 记录模型在目录里存在 → 显式下发归一后的选择器（防 provider 撞名使引擎
 *   restore 路径抛 `Could not restore model`，2026-10-30 实测）；
 * - 其余情况不下发，交给 omp 自己还原。
 *
 * 纯函数：调用方（工作台）负责把设置读出来传进去，逻辑本身可单测。
 */
import { isSelectorProviderDisabled } from '@/config/ompProviders'

export interface SessionSpawnModelInput {
  /** 恢复的历史会话 id（空 = 新会话） */
  resumeId?: string
  /** 设置里的默认模型选择器（`provider/id`；空 = 交给 omp 自己挑） */
  defaultModel: string
  /**
   * 被禁用的供应商 id（`settings.disabledProviders`）。
   *
   * 下发前过一道：禁用只影响桌面端的选择界面，指向它的默认模型 / 自动切换登记
   * 都还留着原值。不在这里拦，用户禁用了那家、新会话照样用它启动。
   */
  disabledProviders?: readonly string[]
  /** 设置里的默认思考等级（空 = 不传该 flag） */
  defaultThinking: string
  /**
   * 强制指定模型（仅用于「会话记录的模型已失效」的自动重试）：
   * omp 因 `Could not restore model ...` 退出后，改用它重开一次。
   */
  forceModel?: string
  /**
   * 会话文件里记录的模型选择器（`provider/id`；`SessionMeta.model`）。
   * 空 = 未知（文件里没有 model_change 事件），不能据此判定模型不匹配。
   */
  recordedModel?: string
  /**
   * 当前模型目录里可用的选择器（`settings.modelCatalog[].selector`）。
   * 用于把记录值按目录的真实大小写归一。
   */
  knownSelectors?: readonly string[]
}

export interface SessionSpawnModelArgs {
  model?: string
  thinking?: string
}

/**
 * 按目录的真实大小写归一一个选择器；目录里没有时原样返回。
 *
 * 为什么需要：引擎的 provider 索引是**大小写不敏感**的（`provider.toLowerCase()`
 * 作 key，`model-resolver.ts` 的 `buildProviderIndex`），而 models.yml 的合并是
 * **大小写敏感**的（`mergeByModelKey` 用原样 `provider\0id`）。于是自定义 provider
 * id 若与内置目录只差大小写（实测 `stepFun` vs 内置 `stepfun`、`openRouter` vs
 * `openrouter`），同一模型在索引里出现两行 → 撞成 `null` 歧义哨兵 →
 * `resolveSessionModelSelector` 返回 undefined → `--resume` 直接抛
 * `Could not restore model <selector>` 并 exit 1。
 *
 * 归一只是把记录值换成目录里的规范写法，模型仍是同一个；目录里查不到时（模型真的
 * 被删/改名）原样返回，让调用方走既有的失效回退。
 */
export function normalizeRecordedSelector(
  selector: string,
  knownSelectors: readonly string[],
): string {
  const value = selector.trim()
  if (!value) return ''
  if (knownSelectors.includes(value)) return value
  const lower = value.toLowerCase()
  const hit = knownSelectors.find((item) => item.toLowerCase() === lower)
  return hit ?? value
}

/**
 * stderr 里报出来的记录模型是否还能用；能用则返回**目录里的真实写法**，失效返回空串。
 *
 * 与 {@link normalizeRecordedSelector} 的差别在「查不到时」：那个原样返回（调用方
 * 自己做归一），这个返回空串——因为调用方（工作台的启动失败回退）要据此决定
 * 「要不要重试」，空串 = 模型真被删/改名，不再重试而是提示用户去设置里挑。
 *
 * 判定大小写不敏感：撞名时会话文件记 `stepFun/step-5-preview`、目录里是
 * `stepfun/step-5-preview`，严格按字符串比对会把「模型还在」误判成「已失效」。
 *
 * 空目录 = catalog 尚未加载，无从判断：原样返回记录值，让回退去试一次
 * （与 2026-10-23 之前的 `known.size === 0 || known.has(...)` 语义一致）。
 *
 * 返回真实写法而不是原样值，是因为引擎对 `--model` 的解析会挑「有鉴权」的那行：
 * 撞名时原样传 `stepFun/...` 会落到**内置** provider 的端点上（实测
 * `api.stepfun.ai`），用户自配的 `api.stepfun.com/step_plan/v1` 被静默换掉。
 */
export function usableRecordedModel(recorded: string, knownSelectors: readonly string[]): string {
  if (!recorded) return ''
  if (knownSelectors.length === 0) return recorded
  return knownSelectors.find((item) => item.toLowerCase() === recorded.toLowerCase()) ?? ''
}

/** 计算 `start()` 要传的 model / thinking（见文件头：恢复会话一律留空给 omp 还原） */
export function sessionSpawnModelArgs(input: SessionSpawnModelInput): SessionSpawnModelArgs {
  // 被禁用供应商名下的模型一律不下发：选择界面已经过滤，但默认模型 / 自动切换登记
  // 仍留着原值，不拦就是「禁用了还在用」。恢复会话尤其不能只是省略 --model：
  // 那会让 omp 从会话文件把同一个禁用模型还原回来。
  // 裸 id 的归属不明（ompid 与 provider 同名），放行——与 filterDisabledSelectors 同口径。
  const disabled = input.disabledProviders ?? []
  const usable = (selector: string | undefined): string => {
    const trimmed = (selector ?? '').trim()
    if (!trimmed) return ''
    return isSelectorProviderDisabled(trimmed, disabled) ? '' : trimmed
  }
  const defaultUsable = usable(input.defaultModel)
  if (!input.resumeId) {
    return {
      model: defaultUsable || undefined,
      thinking: input.defaultThinking || undefined,
    }
  }
  const recordedUsable = (): string => {
    if (!input.recordedModel || !input.knownSelectors?.length) return ''
    const normalized = normalizeRecordedSelector(input.recordedModel, input.knownSelectors)
    if (!normalized || !input.knownSelectors.includes(normalized)) return ''
    return usable(normalized)
  }
  if (input.forceModel) {
    const forced = usable(input.forceModel)
    if (forced) return { model: forced }
    const recorded = recordedUsable()
    if (recorded) return { model: recorded }
    return defaultUsable ? { model: defaultUsable } : {}
  }
  // 目录尚未加载 / 不含记录值时也要拦：只带 --resume 会让 omp 从会话文件还原禁用模型
  if (input.recordedModel && isSelectorProviderDisabled(input.recordedModel, disabled)) {
    return defaultUsable ? { model: defaultUsable } : {}
  }
  // 恢复会话：只覆盖「会话模型已失效」这一种已知失败，其余交给 omp 自己还原。
  //
  // 记录值在目录里存在时，显式传给 --model（归一成目录的真实写法）：
  // 这是 normalizeRecordedSelector 说的两类撞名场景——引擎 provider 索引
  // 按 toLowerCase() 归键、models.yml 合并按原始大小写，自定义 provider id
  // 与内置只差大小写时（`stepFun` vs 内置 `stepfun`）同一模型在索引里撞成两行，
  // restore 路径（ica → registry.find → hasConfiguredAuth）直接判歧义并抛
  // `Could not restore model`；而 CLI 的 --model 路径（findExactCliModel）能挑到
  // 有鉴权的那行。实测：会话最后一条 model_change 记 `stepFun/step-5-preview`
  // 时 `--resume` 必退，同命令加 `--model` 正常起（2026-10-30，omp 18.14.0）。
  //
  // 注意这不是「大小写不一致才归一」：撞名两行在目录里查得到、大小写也一致，
  // 仍会撞墙——只要记录值命中目录就显式下发。
  //
  // 记录值的可信度由 Rust 侧保证：`read_last_model_change` 从尾部 256KiB 分段
  // 向前扫、命中即停（`model_change` 优先，assistant 消息行兜底），取到的是
  // 用户最后一次切换，而不是会话启动时那条。它若退化成启动值，这里就会把
  // omp 自己会还原的真值覆盖掉——「上次用 step，重开却变成默认模型」正是
  // 这个链条（2026-11-04 修复，见 sessions.rs 的 CACHE_VERSION v7 注释）。
  //
  // 目录查不到（模型真被删/改名）时不下发：原样交给 omp，让调用方走既有的
  // 「会话模型已失效」回退，那里有失败提示与重试。
  if (input.recordedModel && input.knownSelectors?.length) {
    const normalized = normalizeRecordedSelector(input.recordedModel, input.knownSelectors)
    if (normalized && input.knownSelectors.includes(normalized)) {
      const usableNormalized = usable(normalized)
      if (usableNormalized) return { model: usableNormalized }
      // 记录模型所属供应商被禁用：省略 --model 会让 omp 还原它，改用可用的默认模型覆盖
      return defaultUsable ? { model: defaultUsable } : {}
    }
  }
  return {}
}
