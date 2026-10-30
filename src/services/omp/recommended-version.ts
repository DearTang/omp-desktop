/**
 * 「建议 omp 版本」：后台可改的运行时数据。
 *
 * 为什么要走远端而不是编译期常量：这个值随 omp 的功能面迭代而变（桌面端按某个
 * omp 版本做适配），改一次要让**已装机的用户**都知道，等发版太慢。载体是公开仓库
 * 根目录的 `omp-recommended.json`——应用更新检查已经在抓同一个仓库的 release 页，
 * 这是本项目现成的、唯一不依赖自建服务的对外通道。
 *
 * 取不到就用内置常量兜底（`src/config/ompInstall.ts`）：离线 / 企业网策略拦了
 * Gitee / 仓库转私有 / JSON 被写坏，都只降级成「用内置建议值」，不报错、不空值。
 * 远端值格式非法（手误写成 `18.14`、空串、非对象）一律当无效，不拿它去比版本。
 */
import { isTauriRuntime } from '@/api/omp/bridge'
import { httpGetText } from '@/services/http-get'
import { OMP_RECOMMENDED_VERSION } from '@/config/ompInstall'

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
  recommendedOmpVersion: string
}

let cached: { value: string; at: number } | null = null
/** 上次**成功**拉取的时刻：TTL 缓存只由它延长 */
let lastAttemptAt = 0
/** 上次**失败**时刻：退避只由它延长，成功不刷新（失败不该把重试窗口无限续期） */
let lastFailureAt = 0
let inFlight: Promise<string> | null = null

/**
 * 从远端 JSON 里取出建议版本；形状或格式不对即返回空串（调用方回落内置常量）。
 *
 * 纯函数：JSON 解析与格式校验都在这里做完，出错不抛——外部数据不可信，
 * 抛出去只会把「关于」面板整个炸掉。
 */
export function parseRecommendedVersion(text: string): string {
  let payload: unknown
  try {
    payload = JSON.parse(text) as unknown
  } catch {
    return ''
  }
  if (!payload || typeof payload !== 'object') return ''
  const value = (payload as RecommendedPayload).recommendedOmpVersion
  if (typeof value !== 'string') return ''
  const normalized = value.trim().replace(/^v/i, '')
  return PLAIN_VERSION.test(normalized) ? normalized : ''
}

/**
 * 取当前建议版本。
 *
 * 顺序：新鲜缓存 → 合并中的在飞请求 → 真实拉取。拉取失败/非法一律回落内置常量。
 * 失败不写缓存（下次开对话框还会重试），成功按 TTL 缓存。
 *
 * 退避判据用 lastFailureAt 而不是「上次尝试时刻」：后者会被每次尝试自己刷新，
 * 于是失败后持续开关面板就永远在打网络，节流形同虚设。只认失败时刻，
 * 成功后窗口清零，改完 JSON 最多等一个退避周期就能看到新值。
 */
export async function fetchRecommendedOmpVersion(force = false): Promise<string> {
  // 浏览器预览不联网（与 omp-version / app-update 同款）：企业网里会被 CORS 或
  // 代理静默拦掉，预览态表现为「建议版本恒为内置值」，与桌面端行为不一致。
  if (!isTauriRuntime()) return OMP_RECOMMENDED_VERSION

  const now = Date.now()
  if (!force && cached && now - lastAttemptAt < CACHE_TTL_MS) return cached.value

  // 在飞请求合并：来回开「关于」只打一次网络
  if (inFlight) return inFlight

  if (!force && now - lastFailureAt < FETCH_THROTTLE_MS) {
    // 退避窗口内且没有成功缓存 → 用兜底值，不为一条补充信息硬等网络
    return cached?.value ?? OMP_RECOMMENDED_VERSION
  }
  lastFailureAt = now

  const request = (async () => {
    try {
      const text = await httpGetText(RECOMMENDED_URL, {
        timeoutMs: FETCH_TIMEOUT_MS,
        accept: 'application/json',
      })
      const version = parseRecommendedVersion(text)
      if (!version) return cached?.value ?? OMP_RECOMMENDED_VERSION
      cached = { value: version, at: Date.now() }
      lastAttemptAt = Date.now()
      lastFailureAt = 0
      return version
    } catch {
      // 离线 / 代理拦截 / 仓库不可达：回落内置常量
      return cached?.value ?? OMP_RECOMMENDED_VERSION
    }
  })().finally(() => {
    // 只有自己仍是当前在飞请求时才清（force 重入时可能已被换成新请求）
    if (inFlight === request) inFlight = null
  })
  inFlight = request

  return request
}

/** 测试用：清空缓存与退避状态，避免用例间互相污染 */
export function resetRecommendedVersionCacheForTests(): void {
  cached = null
  lastAttemptAt = 0
  lastFailureAt = 0
  inFlight = null
}
