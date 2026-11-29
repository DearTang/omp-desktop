/**
 * 项目文件树的数据源：右侧详情窗口「项目文件」tab 用它按需拉目录与文件内容。
 *
 * 与 `file-search.ts` 的分工：那个是**模糊搜索**（一次遍历全仓，服务输入框
 * `@` 补全），这里是**逐层懒加载**（只问展开的那一层，服务目录树）。
 * 两者共用 Rust 侧 `file_search` 模块的目录跳过口径与路径信任边界。
 *
 * 远程端经命令桥调用，被拒 / 失效时返回 null 而不是抛错：树的节点就地收起，
 * 不弹错误打断浏览。
 */
import { canInvokeCommands } from '@/api/omp/bridge'

/**
 * 侧栏项目组头「文件树」按钮 → 工作台展开副窗口「项目文件」tab 的事件名。
 *
 * 走 window 事件而不是在侧栏直接改状态：副窗口的显隐与 tab 存在
 * `session-ui-state`（按 tabId 隔离，键在会话上），侧栏拿不到那个 tabId，
 * 且副窗口只在会话态渲染——这些判定都在工作台。
 * detail = 用户点击的项目 cwd（工作台据此校验是否与当前会话一致）。
 */
export const FILE_TREE_OPEN_EVENT = 'omp:open-file-tree'

/**
 * 会话正文里的文件路径被双击 → 右侧详情窗口「项目文件」打开该文件预览。
 *
 * 与 FILE_TREE_OPEN_EVENT 同走 window 事件：双击发生在 MessageMarkdown
 * （消息流深处），副窗口的显隐与路径解析在 workbench；中间隔了
 * MessageRow / TranscriptPane 两层，透传 prop 只会制造同一条链路的副本。
 * detail = `{ path, line, endLine }`（正文里写的路径，行号 0 表示不带行号；
 * 绝对或相对路径由 workbench 归一到工作区相对）。旧派发方直接给字符串，
 * 消费方两种形态都要认。
 */
export const FILE_PREVIEW_OPEN_EVENT = 'omp:open-file-preview'

/** 会话正文路径 → 工作区相对路径；落在工作区外的绝对路径返回 null。
 *
 * 相对路径原样返回（真正的边界校验在 Rust 侧 `read_project_file`）；
 * `~/...` 无法可靠映射到工作区，按工作区外处理。
 */
export function workspaceRelativeFile(cwd: string, raw: string): string | null {
  const path = raw.trim().replace(/\\/g, '/')
  if (!path) return null
  if (!/^(?:[A-Za-z]:\/|\/|~\/)/.test(path)) return path
  if (path.startsWith('~/')) return null
  const home = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!home) return null
  if (!path.toLowerCase().startsWith(`${home.toLowerCase()}/`)) return null
  return path.slice(home.length + 1)
}

/** 单个目录的直接子项（Rust `DirEntryHit` 的 camelCase 形态） */
export interface ProjectDirEntry {
  name: string
  /** 相对项目根的路径，`/` 分隔 */
  path: string
  isDir: boolean
}

/** 文件预览内容（Rust `FilePreview` 的 camelCase 形态） */
export interface ProjectFilePreview {
  path: string
  content: string
  bytes: number
  lines: number
  truncated: boolean
  isBinary: boolean
  /** 原文是合法 UTF-8：非 UTF-8 文本写回会损坏文件，编辑入口据此关闭 */
  utf8Valid: boolean
}
// 懒加载 @tauri-apps/api：静态 import 会把 Tauri API 打进远程 Web 产物并静默失效（门禁 remote-web-compat）

async function invokeTauri<T>(cmd: string, args: Record<string, string>): Promise<T | null> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>(cmd, args)
}

/**
 * 列一层目录。`dir` 为空串 = 项目根。
 *
 * 返回 null 表示「这次没拿到」（运行时不可用 / 命令被拒 / IO 失败）——
 * 与空数组语义不同：空数组是「这层真的没有条目」，节点应收起；
 * null 是「不知道」，节点保持展开态并显示为空，不假装成功。
 */
export async function listProjectDir(cwd: string, dir: string): Promise<ProjectDirEntry[] | null> {
  if (!canInvokeCommands() || !cwd) return null
  try {
    return await invokeTauri<ProjectDirEntry[]>('list_project_dir', { cwd, dir })
  } catch {
    return null
  }
}

/** 读一个文件为预览文本；同样以 null 表达「没拿到」 */
export async function readProjectFile(cwd: string, path: string): Promise<ProjectFilePreview | null> {
  if (!canInvokeCommands() || !cwd || !path) return null
  try {
    return await invokeTauri<ProjectFilePreview>('read_project_file', { cwd, path })
  } catch {
    return null
  }
}

/**
 * 写回项目内文件（md 编辑保存）。
 *
 * 与 readProjectFile 的沉默失败不同，失败必须带原因：用户刚敲完内容，
 * 「没保存上但不说为什么」比报错更糟。不可用的运行时也返回空原因，
 * 由调用方补一句通用文案。
 */
export async function writeProjectFile(
  cwd: string,
  path: string,
  content: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!canInvokeCommands() || !cwd || !path) return { ok: false, reason: '' }
  try {
    await invokeTauri('write_project_file', { cwd, path, content })
    return { ok: true }
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
  }
}
