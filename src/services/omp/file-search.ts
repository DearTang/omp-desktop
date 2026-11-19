/**
 * 项目文件模糊搜索（输入框 `@` 引用的数据源，Rust 命令 `search_project_files`）。
 *
 * omp RPC 直接解析 prompt 文本里的 `@path`，桌面端只需把相对路径插进输入框；
 * 命中语义与排序在 Rust 侧完成（子串优先于子序列、短路径优先），这里只做
 * 运行时判定与竞态防护。远程端经命令桥调用，被拒/失效返回空数组——菜单
 * 自然收起，不打断输入。
 */
import { canInvokeCommands } from '@/api/omp/bridge'

export interface ProjectFileHit {
  /** 相对项目根的路径，`/` 分隔 */
  path: string
  isDir: boolean
}
// 懒加载 @tauri-apps/api：静态 import 会把 Tauri API 打进远程 Web 产物并静默失效（门禁 remote-web-compat）

async function searchViaTauri(cwd: string, query: string): Promise<ProjectFileHit[]> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<ProjectFileHit[]>('search_project_files', { cwd, query })
}

/** 请求序号：慢请求的旧结果不得覆盖新请求（输入快时防抖前的在途响应会乱序到达） */
let requestSeq = 0

export async function searchProjectFiles(cwd: string, query: string): Promise<ProjectFileHit[]> {
  const trimmed = query.trim()
  if (!canInvokeCommands() || !cwd || !trimmed) return []
  const seq = ++requestSeq
  try {
    const hits = await searchViaTauri(cwd, trimmed)
    return seq === requestSeq ? hits : []
  } catch {
    return [] // 工作区失效 / 命令被拒：无结果即可，不值得弹错误打断输入
  }
}
