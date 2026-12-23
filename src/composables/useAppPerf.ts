/**
 * 应用自身的 CPU / 内存占用（页脚展示）。
 *
 * ## 统计范围：整棵进程树（不做任何排除）
 *
 * 桌面端真正的内存大头是它拉起的子进程：omp 会话（bun）、子智能体（node）、
 * WebView2 渲染进程（msedgewebview2），主进程自己只占几十 MB。Rust 侧按父子
 * 关系展开整棵树求和——树里的每个进程都是本应用拉起来的，所以主读数就是整棵树。
 *
 * 明细里按命令行把进程分成四类（界面 / 引擎 / MCP / 用户项目工具）。**四类都计入
 * 主读数**：`userTool`（引擎替用户项目起的 tsserver / 测试 worker / 编译器）虽然
 * 随会话结束而退出，但它此刻确实占着物理内存（实测能占树内近一半），从主读数里
 * 剔掉只会让分类明细加起来对不上总数，也让用户低估真实压力。真的要降下来只有
 * 「让那些工作结束」，没有「把读数藏起来」这条路。
 *
 * ## 口径：工作集（与任务管理器同源）
 *
 * 主读数用**工作集**：已换入物理内存的页，与任务管理器「内存」列同源，用户能直接
 * 对照。提交量（commit charge，「提交大小」列）一并带回放在明细里——它是真实内存
 * 压力，但与用户脑子里的「内存占用」不是同一个数。
 *
 * 不用工作集当「释放成功」的判据：它能被 `EmptyWorkingSet` 压低而不释放任何内存
 * （实测整树截断 2.9GB，工作集 3035MB→107MB，提交量 4131MB→4131MB，代价是
 * 3 秒 +52100 次缺页，正在跑的会话会卡顿）。
 *
 * ## 轮询
 *
 * 5 秒一拍：再密只是徒增 IPC 与系统调用（实测一轮采样约 5ms，含读 100+ 个进程的
 * 命令行，折算 0.1% 单核），再疏读数会过时。定时器随组件生命周期启停——侧栏卸载后
 * 必须停，否则空转。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { appPerfSnapshot, ompDaemonUnits } from '@/api/omp/commands'
import type { AppPerfSnapshot, AppPerfDaemonUnit } from '@/api/omp/types'
import { recordAppWorkingSetBytes } from '@/services/omp/memory-pressure'
import { formatFileSize } from '@/utils/format'

/** 采样间隔（毫秒） */
const POLL_INTERVAL_MS = 5_000
/** daemon 单元查询会启动一次 omp ps，单独低频采集，不拖慢进程树采样。 */
const DAEMON_POLL_INTERVAL_MS = 30_000
const daemonUnits = ref<AppPerfDaemonUnit[]>([])
const daemonAvailable = ref(false)
let daemonInFlight = false
let daemonPolledAt = 0
/** 连续失败次数与退避截止时刻：探针冷启动超时期间不再每 30 秒 spawn 一次 bun */
let daemonFailures = 0
let daemonRetryAt = 0

const snapshot = ref<AppPerfSnapshot | null>(null)
/** 上一轮请求还没回来时为 true，防止 IPC 变慢时请求堆积 */
let inFlight = false
let timer: number | null = null
/**
 * 挂载计数：状态是模块级单例（多处调用共享一份读数），定时器也必须跟着引用数走——
 * 否则第二个调用方卸载会把第一个的定时器清掉，读数就此停更。
 */
let mounted = 0
/** 平台不支持（available=false）：终态，不再轮询 */
let unsupported = false
/** 连续「平台不支持」的拍数：一次不算数——单次 false 可能是采样异常，
 * 当成永久结论会让读数消失到重启。连续 3 拍（15 秒）才认。 */
const UNSUPPORTED_STREAK_LIMIT = 3
let unavailableStreak = 0
/** 连续失败次数：首次失败记一条日志，别让读数静默冻结到用户怀疑人生 */
let failures = 0

async function poll(): Promise<void> {
  if (inFlight || unsupported) return
  inFlight = true
  try {
    const next = await appPerfSnapshot()
    snapshot.value = next
    // 会话回收的内存闸门读这份读数：平台不支持时写 null（「无证据」），
    // 采样失败则保留上一拍——与页脚「失败不清空」的口径一致。
    recordAppWorkingSetBytes(next.available ? next.workingSetBytes : null)
    failures = 0
    // 平台不支持是终态：继续每 5 秒打一次 IPC 永远不会有数据，纯空转。
    // 但单次 false 不足以定性——采样任务异常也会走到这里（后端已改回 Err，
    // 这里再兜一层），连续 3 拍才认。
    if (!next.available) {
      unavailableStreak += 1
      if (unavailableStreak >= UNSUPPORTED_STREAK_LIMIT) {
        unsupported = true
        stopTimer()
      }
    } else {
      unavailableStreak = 0
    }
  } catch (error) {
    // 采样失败不是错误状态：保留上一拍读数，别让页脚闪成空。
    // 但持续失败会让读数冻结在旧值上——第一次失败记一条日志，否则无从排查。
    failures += 1
    if (failures === 1) {
      console.warn('[app-perf] 占用采样失败，保留上一拍读数', error)
    }
  } finally {
    inFlight = false
  }
}

async function pollDaemonUnits(): Promise<void> {
  if (daemonInFlight) return
  daemonInFlight = true
  try {
    const next = await ompDaemonUnits()
    daemonUnits.value = next.available ? next.units : []
    daemonAvailable.value = next.available
    daemonFailures = 0
    daemonRetryAt = 0
  } catch (error) {
    daemonAvailable.value = false
    daemonFailures += 1
    // 连续失败只记首次：内存紧张时探针冷启动会连续超时，每 30 秒一条纯刷屏
    if (daemonFailures === 1) console.warn('[app-perf] daemon 单元读取失败', error)
    // 失败退避（最长 4 分钟）：超时还继续 spawn bun 只会加重内存压力
    daemonRetryAt = Date.now() + DAEMON_POLL_INTERVAL_MS * Math.min(daemonFailures, 4)
  } finally {
    daemonInFlight = false
    daemonPolledAt = Date.now()
  }
}

function stopTimer(): void {
  if (timer !== null) {
    window.clearInterval(timer)
    timer = null
  }
}

/**
 * 占用读数（页脚展示用）。平台不支持时为 null（调用方据此隐藏）。
 *
 * **须在组件 setup 中调用**：挂载计数与定时器都挂在组件实例的生命周期钩子上，
 * 在 store/service 里调用钩子不会注册，读数会静默停在「—」且不报错。
 */
export function useAppPerf() {
  /** 采样是否可用（平台支持 + 已拿到第一拍） */
  const available = computed(() => snapshot.value?.available === true)
  /** CPU 百分比（0-100）；首次采样没有基线时为 null */
  const cpuPercent = computed(() => snapshot.value?.cpuPercent ?? null)
  /** 整棵进程树的工作集（字节） */
  const workingSetBytes = computed(() => snapshot.value?.workingSetBytes ?? 0)
  /** 整棵进程树的提交量（字节） */
  const commitBytes = computed(() => snapshot.value?.commitBytes ?? 0)
  /** 进程树进程数 */
  const processCount = computed(() => snapshot.value?.processCount ?? 0)
  /** 按性质分解 */
  const categories = computed(() => snapshot.value?.categories ?? [])
  /** 各会话占用（按工作集降序，后端已排好） */
  const sessions = computed(() => snapshot.value?.sessions ?? [])
  /** 内存展示文本：工作集，1 位小数 */
  const memoryText = computed(() => formatFileSize(workingSetBytes.value, 1))
  /** CPU 展示文本：整数百分比 */
  const cpuText = computed(() => {
    const value = cpuPercent.value
    return value === null ? '—' : `${Math.round(value)}%`
  })

  onMounted(() => {
    // 预览模式（浏览器）由 mock 层喂假数据，不做 isTauriRuntime 门禁：
    // 门禁会让预览态整块消失，页脚排版就没法在 showcase 里验证。
    mounted += 1
    if (timer === null && !unsupported) {
      void poll()
      timer = window.setInterval(() => {
        void poll()
        if (Date.now() - daemonPolledAt >= DAEMON_POLL_INTERVAL_MS && Date.now() >= daemonRetryAt) {
          void pollDaemonUnits()
        }
      }, POLL_INTERVAL_MS)
      void pollDaemonUnits()
    }
  })

  onBeforeUnmount(() => {
    mounted = Math.max(0, mounted - 1)
    if (mounted === 0) {
      stopTimer()
    }
  })

  return {
    available,
    cpuPercent,
    cpuText,
    workingSetBytes,
    commitBytes,
    memoryText,
    processCount,
    categories,
    sessions,
    daemonUnits,
    daemonAvailable,
    snapshot,
  }
}
