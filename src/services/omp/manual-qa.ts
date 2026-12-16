/**
 * 「真机测试」这类**只在一个仓库里成立**的输入区入口：探测当前项目是否带清单。
 *
 * 判定依据是数据是否存在（`docs/manual-qa.json`），不是仓库路径：换机器、fork、
 * 远程端都成立，也不需要硬编码绝对路径。只列一层目录拿文件名，不读内容。
 *
 * 拿不到（运行时不可用 / 命令被拒 / IO 失败）按「不存在」处理——宁可少一个
 * 按钮，也不要给一个点了必然 ENOENT 的死入口。
 */
import { listProjectDir } from './file-tree'

const CHECKLIST = 'manual-qa.json'

/** 同一项目的探测结果在会话期间不变，缓存起来避免每次切换都列目录 */
const cache = new Map<string, Promise<boolean>>()

/**
 * 项目根下是否有真机测试清单。
 *
 * shortcut: 结果永久缓存，会话中新建清单需重载页面；清单本身随仓库存在，
 * 正常不会在运行期出现。
 */
export function manualQaChecklistPresent(cwd: string): Promise<boolean> {
  // 同一目录的两种分隔符写法要命中同一条缓存；仅 Windows 路径折叠大小写
  // （Linux/macOS 文件系统大小写敏感，/work/App 与 /work/app 是两个项目）
  const slashed = cwd.trim().replace(/\\/g, '/')
  if (!slashed) return Promise.resolve(false)
  const isWindows = /^[A-Za-z]:\//.test(slashed) || slashed.startsWith('//')
  const normalized = isWindows ? slashed.toLowerCase() : slashed
  const key = normalized.replace(/\/+$/, '') || '/'
  let pending = cache.get(key)
  if (!pending) {
    pending = listProjectDir(cwd, 'docs', 'file_probe_docs').then(
      (entries) => (entries ?? []).some((entry) => !entry.isDir && entry.name === CHECKLIST),
    )
    cache.set(key, pending)
  }
  return pending
}
