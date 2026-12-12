/**
 * 自进化自动引擎：每天首次启动应用后跑一次。
 *
 * 为什么不是 cron：需求是「每天首次开机后触发一次」，不是「每天某个时刻」。
 * 用一个到期检查 + 单次 setTimeout 就够，省掉常驻定时器与「应用整天开着」的边界。
 * 跨天不补跑：第二天仍开着的应用不会在午夜突然改用户提示词。
 *
 * 链路：扫描近 7 天 → 蒸馏（一次性 omp 会话）→ Rust 侧校验写入 AGENTS.evolved.md。
 */
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { i18n } from '@/languages'
import { notify } from '@/components/MyUI'
import {
  evolutionAutoApply,
  evolutionAutoScan,
  evolutionAutoState,
} from '@/api/omp/commands'
import { distillCandidates } from './evolution'
import { isTauriRuntime } from '@/api/omp/bridge'

/** 启动后延迟：别和首屏渲染、会话恢复抢 IO */
const STARTUP_DELAY_MS = 30_000

const engine = { started: false, timer: null as number | null }

/** 跑一次自动链路；返回是否真的执行了（未到期待跑时返回 false） */
async function runOnce(): Promise<boolean> {
  const state = await evolutionAutoState()
  if (!state.enabled || !state.due) return false

  const settings = useOmpSettingsStore()
  // 不能用 useLocale()：它内部的 useI18n() 依赖组件实例，定时回调里没有
  const t = i18n.global.t
  const scan = await evolutionAutoScan()
  // 先判无候选，再判版本过滤完整性（与 Rust 侧 evolution_auto_scan 和设置面板同序）。
  if (!scan.candidates.length) return true
  if (!scan.versionFilterComplete) return true

  const drafts = await distillCandidates(scan.candidates, {
    cwd: settings.activeWorkspace || undefined,
  })
  // 蒸馏正常完成但全部被已有规则覆盖/无需固化时，也要通知后端落账今日日期，避免同日反复重跑
  const result = await evolutionAutoApply(drafts, settings.activeWorkspace || undefined)
  // 自动跑完属于「用户不在看时会发生的异步事件」：走右上角通知
  if (result.applied > 0) {
    notify({
      title: t('omp.evolutionTitle'),
      message: t('omp.evolutionAutoApplied', { n: result.applied }),
      type: 'info',
    })
  }
  return true
}

/** 启动引擎（幂等）：到期则延迟一次执行 */
export function startEvolutionEngine(): void {
  if (engine.started || !isTauriRuntime()) return
  engine.started = true
  engine.timer = window.setTimeout(() => {
    engine.timer = null
    void runOnce().catch(() => {
      // 静默失败：日期未标记，下次启动会重试；Rust 侧失败原因另写入
      // state.lastAutoError（设置页可见）。这里弹框只会打断用户。
    })
  }, STARTUP_DELAY_MS)
}

export function stopEvolutionEngine(): void {
  clearTimeout(engine.timer ?? undefined)
  engine.timer = null
  engine.started = false
}
