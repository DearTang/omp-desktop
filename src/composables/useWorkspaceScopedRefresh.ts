import { onMounted, watch } from 'vue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'

/**
 * 工作区作用域的清单刷新。
 *
 * 六个资源面板（MCP / 子智能体 / 技能 / 钩子 / 命令 / 工具）的清单都随
 * `activeWorkspace` 变化，但它们原来只在 onMounted 拉一次。而设置页顶栏的
 * 「添加工作区」能在面板打开状态下直接改工作区 —— 于是列表长期停在旧工作区的
 * 项目级条目上，随后的删除/新建会作用到错误路径。
 *
 * 光「切工作区就重拉」还不够：连切两次会有两个请求在飞，慢的那个（旧工作区）
 * 后返回照样会覆盖新结果，正好复现要修的症状。所以这里返回一个世代读取器，
 * 各面板在 await 之后写回前对账，迟到的响应直接丢弃。
 *
 * 用法：
 * ```ts
 * const generation = useWorkspaceScopedRefresh(refresh)
 * async function refresh() {
 *   const current = generation()
 *   const snapshot = await listCapabilities(settings.activeWorkspace)
 *   if (current !== generation()) return   // 已被更新的请求取代
 *   entries.value = snapshot.mcpServers
 * }
 * ```
 *
 * @returns 当前的世代号读取器（在 await 之后调用，与开始时比较）
 */
export function useWorkspaceScopedRefresh(refresh: () => Promise<void> | void): () => number {
  const settings = useOmpSettingsStore()
  let generation = 0

  // refresh 允许返回 Promise：裸 void 会把 IPC 失败变成无提示的 unhandled rejection。
  // 这里不代设错误文案——各面板的 refresh 自己决定怎么提示，重复 toast 反而更吵。
  const run = (): void => {
    Promise.resolve(refresh()).catch(() => undefined)
  }

  onMounted(run)
  watch(
    () => settings.activeWorkspace,
    () => {
      generation += 1
      run()
    },
  )

  return () => generation
}
