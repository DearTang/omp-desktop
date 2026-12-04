/**
 * 远程项目：登记在项目表里的键与路径规则（纯函数，store / 侧栏 / 工作台共用）。
 *
 * 键固定为 `remote:<主机id>:<服务器绝对路径>`，与远端会话列表回传的 cwd 同形，
 * 所以同一个项目的登记项和它的会话落在同一个侧栏分组里。
 */
export type RemoteBackend = 'omp' | 'hermes'

export const REMOTE_PROJECT_PREFIX = 'remote:'

export function isRemoteProjectKey(key: string): boolean {
  return key.startsWith(REMOTE_PROJECT_PREFIX)
}

export function remoteProjectKey(hostId: string, workspace: string): string {
  return `${REMOTE_PROJECT_PREFIX}${hostId}:${workspace}`
}

/**
 * 解析远程项目键。主机 id 允许含冒号（后端的安全字符表放行 `:`），而路径必以
 * `/` 或 `~` 开头，所以分隔符取第一个后面跟着 `/` 或 `~` 的冒号。
 */
export function parseRemoteProjectKey(key: string): { hostId: string; workspace: string } | null {
  const match = /^remote:(.+?):(?=[~/])/.exec(key)
  return match ? { hostId: match[1], workspace: key.slice(match[0].length) } : null
}

/** 远端路径的合法形态，与后端 `normalize_remote_path` 同口径：`~`、`~/…` 或绝对路径。 */
export function isRemotePathLike(value: string): boolean {
  return value === '~' || value.startsWith('~/') || value.startsWith('/')
}

/** 目录名：登记远程项目时给项目兜一个默认显示名。 */
export function remotePathBasename(path: string): string {
  return path.replace(/\/+$/, '').split('/').filter(Boolean).pop() || path
}

/**
 * 工具卡 / 正文里的文件路径 → 工作区相对路径（远端读取与 diff 的唯一口径）。
 *
 * 路径可能来自 AI 输出：相对（`src/a.ts`）、带工作区前缀的绝对
 * （`/srv/app/src/a.ts`）或越界绝对。这里只做口径转换；越出工作区时返回
 * null（对话框按「不在项目目录」提示），真正的安全校验仍在后端
 * （逐级 O_NOFOLLOW + realpath 前缀检查）。
 */
export function remoteRelativePath(workspace: string, path: string): string | null {
  const raw = path.trim()
  if (!raw) return null
  const base = workspace.trim().replace(/\/+$/, '')
  // 相对路径原样交给后端（`..` 越界由后端 validate_relative 拒绝）
  if (!raw.startsWith('/') && !raw.startsWith('~/')) {
    return raw.startsWith('./') ? raw.slice(2) : raw
  }
  // 工作区还是未展开的 `~/x`：前端不知道远端 HOME，无法可靠比较前缀
  if (!base.startsWith('/')) return null
  if (raw === base || raw === `${base}/`) return ''
  const prefix = `${base}/`
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : null
}

/**
 * 两个远端路径是否指向同一目录。
 *
 * shortcut: 这里只有字符串、不知道远端 HOME，`~/a` 只能按「以 /a 结尾的绝对路径」去比，
 * `/opt/a` 这类同名不同目录会被误判。只用于登记项目时归并旧版本留下的会话；
 * 登记后的路径都是后端解析过的绝对路径，走的是字符串相等。
 */
export function sameRemotePath(a: string, b: string): boolean {
  const x = a.trim().replace(/\/+$/, '') || '/'
  const y = b.trim().replace(/\/+$/, '') || '/'
  if (x === y) return true
  const tailOf = (value: string) => (/^~\/.+/.test(value) ? value.slice(1) : '')
  const tailX = tailOf(x)
  const tailY = tailOf(y)
  if (tailX && tailY) return tailX === tailY
  if (tailX) return y.endsWith(tailX)
  if (tailY) return x.endsWith(tailY)
  return false
}
