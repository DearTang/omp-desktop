/**
 * 项目文件模糊搜索（输入框 `@` 引用的数据源，Rust 命令 `search_project_files`）。
 *
 * omp RPC 直接解析 prompt 文本里的 `@path`，桌面端只需把相对路径插进输入框；
 * 命中语义与排序在 Rust 侧完成（子串优先于子序列、短路径优先），这里只做
 * 运行时判定与竞态防护。远程端经命令桥调用，被拒/失效返回空数组——菜单
 * 自然收起，不打断输入。
 */
import { canInvokeCommands, invokeCommand } from '@/api/omp/bridge'
import { searchRemoteFiles, type RemoteFileScope } from './remote-dev'

export interface ProjectFileHit {
  /** 相对项目根的路径，`/` 分隔 */
  path: string
  isDir: boolean
}


/** 请求序号：慢请求的旧结果不得覆盖新请求（输入快时防抖前的在途响应会乱序到达） */
let requestSeq = 0

export async function searchProjectFiles(cwd: string, query: string, scope?: RemoteFileScope): Promise<ProjectFileHit[]> {
  const trimmed = query.trim()
  if ((!canInvokeCommands() && !scope) || !cwd || !trimmed) return []
  const seq = ++requestSeq
  try {
    const hits = scope
      ? await searchRemoteFiles(scope, trimmed)
      : await invokeCommand<ProjectFileHit[]>('search_project_files', { cwd, query: trimmed })
    return seq === requestSeq ? hits : []
  } catch {
    return [] // 工作区失效 / 命令被拒：无结果即可，不值得弹错误打断输入
  }
}
