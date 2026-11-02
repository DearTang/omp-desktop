/**
 * 应用内存压力的最近一次读数（整棵进程树的工作集，字节）。
 *
 * 为什么单独一个小模块：写方是 `useAppPerf`（页脚轮询 app_perf_snapshot），
 * 读方是 `session-registry`（存活会话数上限的内存闸门）。让 registry 反向
 * import 那个 composable 会把 `api/omp/commands` 整条链（含 MyUI）拖进注册表
 * 的单测加载图，而注册表本可只依赖 stores。
 *
 * 读数是「最近一拍」而非实时：`null` 表示还没采到有效值（首拍未到、平台不
 * 支持采样、或采样连续失败后清空）。调用方必须把 `null` 当「无证据」，不要
 * 当成 0。
 */
let workingSetBytes: number | null = null

/** 写入最近一拍的应用进程树工作集；非有限数或负数按「无读数」处理 */
export function recordAppWorkingSetBytes(bytes: number | null): void {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) {
    workingSetBytes = null
    return
  }
  workingSetBytes = bytes
}

/** 最近一拍的应用进程树工作集（字节）；null = 尚无有效读数 */
export function appWorkingSetBytes(): number | null {
  return workingSetBytes
}

/** 仅供测试：清空读数（模块级状态，用例之间不能串） */
export function resetAppWorkingSetBytesForTest(): void {
  workingSetBytes = null
}
