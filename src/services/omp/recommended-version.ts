/**
 * 「建议 omp 版本」与「能力门槛」：后台可改的运行时数据。
 *
 * 为什么要走远端而不是编译期常量：这个值随 omp 的功能面迭代而变（桌面端按某个
 * omp 版本做适配），改一次要让**已装机的用户**都知道，等发版太慢。载体是公开仓库
 * 根目录的 `omp-recommended.json`——应用更新检查已经在抓同一个仓库的 release 页，
 * 这是本项目现成的、唯一不依赖自建服务的对外通道。
 *
 * 同一份 JSON 还承载能力门槛：`liveMcpReloadMinVersion` 表示从哪个 omp 版本起
 * RPC 侧 `/mcp reload` 会真正重连 MCP（旧版只有 TUI 重连、RPC 是空实现）。
 * 缺这个键 = 该能力未发布，桌面端一律回落到「改完重开会话」的老路径。
 *
 * 取不到就用内置常量兜底（`src/config/ompInstall.ts`）：离线 / 企业网策略拦了
 * Gitee / 仓库转私有 / JSON 被写坏，都只降级成「用内置建议值」，不报错、不空值。
 * 远端值格式非法（手误写成 `18.14`、空串、非对象）一律当无效，不拿它去比版本。
 */
import { isTauriRuntime } from '@/api/omp/bridge'
import { httpGetText } from '@/services/http-get'
import { OMP_RECOMMENDED_VERSION } from '@/config/ompInstall'
import { compareVersions } from './omp-version'

/** 后台载体：仓库根目录的 JSON（改完 push 到 main，下次打开「关于」即生效） */
const RECOMMENDED_URL = 'https://gitee.com/argustang/omp-desktop/raw/main/omp-recommended.json'

/** 拉取超时：只是补充信息，不值得为它等太久（与 omp 版本检查同量级） */
const FETCH_TIMEOUT_MS = 8_000

/** 成功结果的缓存时长：改完 JSON 后最多等这么久 */
const CACHE_TTL_MS = 5 * 60 * 1000

/** 两次真实拉取之间的最小间隔：来回开对话框不反复打网络 */
const FETCH_THROTTLE_MS = 60 * 1000

/**
 * 纯数字点分版本（与 omp 版本号同口径：`18.14.0`）。
 *
 * 严格要求**三段**：omp 的版本号恒为 `主.次.修订`，写成两段（`18.14`）几乎都是
 * 手误，放行会让 `18.14` 与 `18.14.0` 在比较时混作同一版本；预发布后缀
 * （`18.14.0-beta.1`）一律不认——那是渠道里的预发版，不是桌面端适配过的版本。
 */
const PLAIN_VERSION = /^\d+\.\d+\.\d+$/

interface RecommendedPayload {
  recommendedOmpVersion?: unknown
  liveMcpReloadMinVersion?: unknown
}

/** 远端提供的两样东西：建议版本（恒有兜底）与能力门槛（缺省 = 能力未发布） */
export interface RecommendedVersions {
  recommended: string
  liveReloadMin: string
}

let cached: { value: RecommendedVersions; at: number } | null = null
/** 上次**成功**拉取的时刻：TTL 缓存只由它延长 */
let lastAttemptAt = 0
/** 上次**失败**时刻：退避只由它延长，成功不刷新（失败不该把重试窗口无限续期） */
let lastFailureAt = 0
let inFlight: Promise<RecommendedVersions> | null = null

/** 单个版本字段的规范化：`v` 前缀、首尾空白、三段数字；其余一律当无效 */
function normalizeVersionField(value: unknown): string {
  if (typeof value !== 'string') return ''
  const normalized = value.trim().replace(/^v/i, '')
  return PLAIN_VERSION.test(normalized) ? normalized : ''
}

/**
 * 解析远端 JSON：两个字段各自独立校验，一个写坏不连累另一个。
 *
 * 纯函数：JSON 解析与格式校验都在这里做完，出错不抛——外部数据不可信，
 * 抛出去只会把「关于」面板整个炸掉。
 */
export function parseRecommendedPayload(text: string): RecommendedVersions {
  const empty: RecommendedVersions = { recommended: '', liveReloadMin: '' }
  let payload: unknown
  try {
    payload = JSON.parse(text) as unknown
  } catch {
    return empty
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return empty
  const record = payload as RecommendedPayload
  return {
    recommended: normalizeVersionField(record.recommendedOmpVersion),
    liveReloadMin: normalizeVersionField(record.liveMcpReloadMinVersion),
  }
}

/** 兼容旧调用：只要建议版本，取不到返回空串（调用方回落内置常量） */
export function parseRecommendedVersion(text: string): string {
  return parseRecommendedPayload(text).recommended
}

/**
 * 这台 omp 是否支持「会话级 MCP 热重载」（RPC 侧 `/mcp reload` 真正重连）。
 *
 * 门槛缺席（远端还没发布该能力）或当前版本未知，一律按不支持处理：
 * 失败方向必须是「多一次重启」，不能是「开关翻动了但工具没挂上」。
 */
export function isLiveMcpReloadSupported(current: string, min: string): boolean {
  if (!current || !min) return false
  return compareVersions(current, min) >= 0
}

/**
 * 取远端的建议版本与能力门槛。
 *
 * 顺序：新鲜缓存 → 合并中的在飞请求 → 真实拉取。拉取失败/非法一律回落兜底值。
 * 失败不写缓存（下次开面板还会重试），成功按 TTL 缓存。
 *
 * 退避判据用 lastFailureAt 而不是「上次尝试时刻」：后者会被每次尝试自己刷新，
 * 于是失败后持续开关面板就永远在打网络，节流形同虚设。只认失败时刻，
 * 成功后窗口清零，改完 JSON 最多等一个退避周期就能看到新值。
 */
export async function fetchRecommendedVersions(force = false): Promise<RecommendedVersions> {
  const fallback: RecommendedVersions = { recommended: OMP_RECOMMENDED_VERSION, liveReloadMin: '' }
  // 浏览器预览不联网（与 omp-version / app-update 同款）：企业网里会被 CORS 或
  // 代理静默拦掉，预览态表现为「建议版本恒为内置值、能力门槛恒缺席」。
  if (!isTauriRuntime()) return fallback

  const now = Date.now()
  if (!force && cached && now - lastAttemptAt < CACHE_TTL_MS) return cached.value

  // 在飞请求合并：来回开「关于」只打一次网络
  if (inFlight) return inFlight

  if (!force && now - lastFailureAt < FETCH_THROTTLE_MS) {
    // 退避窗口内且没有成功缓存 → 用兜底值，不为一条补充信息硬等网络
    return cached?.value ?? fallback
  }
  lastFailureAt = now

  const request = (async () => {
    try {
      const text = await httpGetText(RECOMMENDED_URL, {
        timeoutMs: FETCH_TIMEOUT_MS,
        accept: 'application/json',
      })
      const parsed = parseRecommendedPayload(text)
      // 两个字段都取不到 = 整份不可用（与「文件写坏」同档），保留上一次成功值
      if (!parsed.recommended && !parsed.liveReloadMin) return cached?.value ?? fallback
      const value: RecommendedVersions = {
        recommended: parsed.recommended || OMP_RECOMMENDED_VERSION,
        // 远端删掉该键就是「能力下线」：不沿用旧缓存，宁可多一次重启
        liveReloadMin: parsed.liveReloadMin,
      }
      cached = { value, at: Date.now() }
      lastAttemptAt = Date.now()
      lastFailureAt = 0
      return value
    } catch {
      // 离线 / 代理拦截 / 仓库不可达：回落内置常量
      return cached?.value ?? fallback
    }
  })().finally(() => {
    // 只有自己仍是当前在飞请求时才清（force 重入时可能已被换成新请求）
    if (inFlight === request) inFlight = null
  })
  inFlight = request

  return request
}

/** 取当前建议版本（「关于」面板用） */
export async function fetchRecommendedOmpVersion(force = false): Promise<string> {
  return (await fetchRecommendedVersions(force)).recommended
}

/**
 * 取「会话级 MCP 热重载」的 omp 最低版本；空串表示该能力未发布，调用方走重启路径。
 *
 * 与建议版本共用同一次拉取与缓存，不会为同一个 JSON 打两次网络。
 */
export async function fetchLiveMcpReloadMinVersion(force = false): Promise<string> {
  return (await fetchRecommendedVersions(force)).liveReloadMin
}

/** 测试用：清空缓存与退避状态，避免用例间互相污染 */
export function resetRecommendedVersionCacheForTests(): void {
  cached = null
  lastAttemptAt = 0
  lastFailureAt = 0
  inFlight = null
}
