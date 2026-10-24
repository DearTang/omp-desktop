/**
 * 人格市场缓存引擎：每天首次启动应用后刷新一次清单。
 *
 * 为什么不是每次打开面板都拉：manifest 约 1 MB，弱网下每次拉一次会把导入面板
 * 卡住十几秒。上游 `lastUpdated` 非实时变动（实测数月一更），日级刷新足够新。
 *
 * 为什么不是 cron：需求是「每天首次开机后刷新一次」，不是「每天某个时刻」。
 * 复用自进化引擎（evolution-engine.ts）的既有形态：到期检查 + 单次 setTimeout，
 * 省掉常驻定时器与「应用整天开着」的边界。跨天不补跑：开着过午夜的应用
 * 不会在零点突然发一次网络请求。
 *
 * 失败语义（关键）：刷新失败**静默**，且**不标记日期**——下次启动会重试。
 * 旧缓存在刷新期间原地不动，用户打开面板看到的仍是昨天那份。只有成功才写
 * 「今天已刷新」，所以一次断网不会让接下来一整天都跳过刷新。
 */
import { i18n } from '@/languages'
import { listPersonaChannels, fetchPersonaMarket } from './persona-market'
import { isTauriRuntime } from '@/api/omp/bridge'

/** 启动后延迟：别和首屏渲染、会话恢复、自进化扫描抢 IO */
const STARTUP_DELAY_MS = 45_000

/** 日期戳 key：值与 `evolution` 的 lastAutoDate 同族（YYYY-MM-DD，本地时区） */
const LAST_REFRESH_KEY = 'ompdesktop-persona-market-last-refresh'

/** 今天（YYYY-MM-DD）：toISOString 是 UTC，本地时区下午后取到的会是「明天」，
 *  所以用本地年月日拼，与 evolution 的日期戳口径一致 */
function today(): string {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

function lastRefreshDate(): string {
  try {
    return localStorage.getItem(LAST_REFRESH_KEY) ?? ''
  } catch {
    return ''
  }
}

function markRefreshedToday(): void {
  try {
    localStorage.setItem(LAST_REFRESH_KEY, today())
  } catch {
    // 写不进去（隐私模式）时下次启动会再刷一次，多刷无害
  }
}

const engine = { started: false, timer: null as number | null }

/**
 * 刷一遍全部渠道，返回成功刷新的渠道数（0 = 全部失败或今天已刷过）。
 *
 * 串行而非并行：两个渠道同时下 1 MB 会和会话冷启动抢带宽；且一个渠道失败时
 * 并发写法要靠 Promise.all 的拒绝语义兜底，串行下失败天然只影响那一个渠道。
 *
 * 本函数不判 Tauri：运行环境的门在启动钩子处（`startPersonaMarketEngine`），
 * 这里保持纯逻辑，设置页「立即刷新」与测试都能直接调。
 */
export async function refreshPersonaMarket(): Promise<number> {
  if (lastRefreshDate() === today()) return 0
  // 语言取界面当前语言：清单的展示名是双语的，切了语言要拿到对应那份
  const locale = i18n.global.locale.value
  let ok = 0
  for (const channel of listPersonaChannels(locale)) {
    try {
      await fetchPersonaMarket(channel.id, locale)
      ok += 1
    } catch {
      // 静默：渠道失败只让该渠道用旧缓存，不影响别的渠道，也不打断用户
    }
  }
  // 至少一个渠道成功才标记日期：全失败时保持未标记，下次启动重试
  if (ok > 0) markRefreshedToday()
  return ok
}

/** 启动引擎（幂等）：到期则延迟一次执行 */
export function startPersonaMarketEngine(): void {
  if (engine.started || !isTauriRuntime()) return
  engine.started = true
  engine.timer = window.setTimeout(() => {
    engine.timer = null
    void refreshPersonaMarket()
  }, STARTUP_DELAY_MS)
}

export function stopPersonaMarketEngine(): void {
  clearTimeout(engine.timer ?? undefined)
  engine.timer = null
  engine.started = false
}

/** 仅供测试：复位日期戳与引擎态 */
export function resetPersonaMarketEngineForTest(): void {
  try {
    localStorage.removeItem(LAST_REFRESH_KEY)
  } catch {
    // 无存储环境时忽略
  }
  stopPersonaMarketEngine()
}
