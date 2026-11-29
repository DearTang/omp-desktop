/**
 * ompDesktop 路径护栏（以 omp 扩展形式加载）
 *
 * 用途：把「本会话只许改某些目录」从一句系统提示词，变成真的会被拦下的规则。
 * 由宿主应用通过 `--extension=<绝对路径>` 挂进来，**不写用户的 ~/.omp 目录**；
 * 允许路径经环境变量 `OMP_DESKTOP_GUARD_PATHS`（JSON 字符串数组）传入，
 * 为空则整个扩展不注册任何 handler（等于没装）。
 *
 * 覆盖范围与已知边界（产品文案里也照实说，别含糊）：
 * - 覆盖：write(path) / edit(path，或 apply_patch 等自由文本模式的补丁标记) / ast_edit(paths[])
 * - 不覆盖：bash（输入只有一个 command 自由串，可靠解析 shell 做不到）、
 *          以及 learn / manage_skill / rewind 这类没有路径字段但会改文件的工具
 * - 抽不出目标路径时 **fail-closed 拦截**：护栏解析不了等于没护栏，宁可拦下让人说明
 *
 * 放行语义：**只放行紧接着的那一次**。被拦 → 记下 pending → 用户在对话里说一句
 * 「允许修改」→ 模型重试同一路径时放行一次并清空 pending → 再碰同一路径重新拦。
 *
 * 拦下时的 `reason` 会被原样变成工具错误文本喂给模型（agent-loop 的 catch 分支），
 * 所以它**是写给模型的指令**，不是给人看的日志——用户看到的转述由模型转述。
 */

const GUARD_ENV = 'OMP_DESKTOP_GUARD_PATHS'

/** 用户放行时说的话里认这个词 */
const GRANT_PHRASE = '允许修改'

/* ------------------------------------------------------------------ *
 * 纯逻辑（导出以便单测直接跑这个文件）
 * ------------------------------------------------------------------ */

/**
 * 把路径统一成正斜杠、小写盘符、去掉 ./ 前缀。
 *
 * 两处 Windows 特有的形态在这里一并处理：
 * - `\\?\` 扩展路径前缀（`\\?\C:\x`）：剥掉前缀再归一，否则它会被当成
 *   相对路径，`foldSegments` 产出的 `/?/C:/x` 匹配不上任何白名单——
 *   合法路径被误拦（fail-closed，方向安全但体验差）。
 * - NTFS 备用数据流（`file.txt:hidden`）：冒号后的流名必须去掉。
 *   ADS 的目标仍是 `file.txt` 本身，保留冒号会让同一文件被当成两个路径。
 */
export function toPosix(p) {
  if (typeof p !== 'string') return ''
  let out = p.replace(/\\/g, '/').trim()
  // 扩展路径前缀：\\?\C:\x → C:/x；\\?\UNC\server\share → //server/share
  // 注意反斜杠转正斜杠后是 `//?/`（两个斜杠），不是 `/?/`。
  let unc = false
  if (out.startsWith('//?/')) {
    out = out.slice(4)
    if (out.startsWith('UNC/')) {
      out = '//' + out.slice(4)
      unc = true
    }
  }
  out = out.replace(/^\.\//, '')
  if (/^[A-Za-z]:\//.test(out)) out = out[0].toLowerCase() + out.slice(1)
  // 压缩连续斜杠。UNC 的前导 `//` 是语义的一部分（表示「服务器/共享」），
  // 压成 `/` 会把 UNC 路径变成普通绝对路径——两者在 Windows 上不是一回事。
  out = unc ? '//' + out.slice(2).replace(/\/+/g, '/') : out.replace(/\/+/g, '/')
  // 备用数据流：只留盘符里的那个冒号（`c:/x` 保留），其余截断
  const drive = out.match(/^([A-Za-z]:\/)(.*)$/)
  if (drive) {
    const colon = drive[2].indexOf(':')
    out = colon >= 0 ? drive[1] + drive[2].slice(0, colon) : drive[1] + drive[2]
  }
  return out
}

/**
 * 词法折叠 `.` / `..`，不依赖文件系统（路径归一是纯字符串运算）。
 *
 * 不折叠会让 `packages/a/../../../x` 以 `packages/` 前缀通过 `packages/**` 白名单，
 * 而工具真正落盘的位置在允许目录之外——白名单形同虚设。
 * 绝对路径的 `..` 钳在根上（POSIX 语义），相对路径的 `..` 保留为前导段。
 */
export function foldSegments(p) {
  const drive = p.match(/^([A-Za-z]:)(?=\/|$)/)
  const rest = drive ? p.slice(drive[1].length) : p
  const rooted = Boolean(drive) || rest.startsWith('/')
  const out = []
  for (const seg of rest.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop()
      else if (!rooted) out.push('..')
      continue
    }
    out.push(seg)
  }
  const joined = out.join('/')
  if (drive) return `${drive[1]}/${joined}`
  return rooted ? `/${joined}` : joined
}

/** 相对 cwd 归一；绝对路径则算出相对 cwd 的部分，cwd 之外的退化成绝对串 */
export function relativeToCwd(p, cwd) {
  const norm = foldSegments(toPosix(p))
  if (!norm) return ''
  const base = foldSegments(toPosix(cwd || '')).replace(/\/+$/, '')
  // 两侧都小写比较：toPosix 只小写盘符，cwd 里的用户名等仍可能含大写
  // （C:/Users/Argus/proj）。左边单独 toLowerCase 会让所有含大写的 cwd 失配，
  // 相对白名单整体失效 → 合法写入全被 fail-closed 拦下。
  if (base && norm.toLowerCase().startsWith(base.toLowerCase() + '/')) return norm.slice(base.length + 1)
  if (base && norm.toLowerCase() === base.toLowerCase()) return ''
  return norm
}

/**
 * 单个模式 → 是否匹配。
 * - `a/**`  前缀匹配 a 下整棵子树（结尾的 `/**` 不参与 glob 编译）
 * - `a`     视作目录，匹配 a 本身与其下所有文件
 * - 其它     走 glob：`*` 不跨 `/`，`**` 跨层级
 *
 * `relPath` 是相对 cwd 的形式；绝对路径模式（`C:/x/**`，项目的附加工作区目录）
 * 由调用方在 `matchesAllowList` 里改用绝对路径比对，不走这条相对通道。
 *
 * `ignoreCase` 默认 false（大小写敏感）：调用方只对绝对模式放宽——Windows
 * 路径大小写不区分，而相对模式的目标路径本来就是 cwd 之内的同一形态。
 */
export function patternMatches(pattern, relPath, ignoreCase = false) {
  const p = toPosix(pattern).replace(/\/+$/, '')
  if (!p || !relPath) return false
  if (p.endsWith('/**')) {
    const dir = p.slice(0, -3).replace(/\/+$/, '')
    // 光一个 `**` 就是全放行
    if (!dir) return true
    // ignoreCase 由调用方给（matchesAllowList 只对绝对模式传 true）：
    // Windows 路径大小写不区分，而 toPosix 只把**模式**的盘符小写化，
    // 目标路径里的盘符可能还是大写——直接 === 会让绝对模式（附加工作区
    // 目录）整条匹配不上。相对模式的目标路径本来就是 cwd 之内的同一形态，
    // 与 globToRegExp 分支的默认（敏感）保持一致。
    const left = ignoreCase ? relPath.toLowerCase() : relPath
    const right = ignoreCase ? dir.toLowerCase() : dir
    return left === right || left.startsWith(`${right}/`)
  }
  return globToRegExp(p, ignoreCase).test(relPath)
}

/**
 * glob → 正则。结尾挂 `(?:/.*)?`，让裸目录名覆盖整棵子树，
 * 同时避免 `packages/ab` 被 `packages/a` 误匹配。
 *
 * `ignoreCase` 只给绝对路径模式用（盘符大小写不敏感，见 matchesAllowList）；
 * 相对模式的目标路径本来就是 cwd 之内的同一形态，保持大小写敏感。
 */
export function patternToRegExp(pattern, ignoreCase = false) {
  return globToRegExp(toPosix(pattern).replace(/\/+$/, ''), ignoreCase)
}

function globToRegExp(p, ignoreCase = false) {
  let re = ''
  for (let i = 0; i < p.length; i += 1) {
    const ch = p[i]
    if (ch === '*') {
      if (p[i + 1] === '*') {
        i += 1
        if (p[i + 1] === '/') i += 1
        re += '(?:.*/)?'
      } else {
        re += '[^/]*'
      }
    } else if ('.\\+^$|()[]{}'.includes(ch)) {
      re += `\\${ch}`
    } else {
      re += ch
    }
  }
  return new RegExp(`^${re}(?:/.*)?$`, ignoreCase ? 'i' : undefined)
}

const matcherCache = new Map()

/** 模式是否是绝对路径（`C:/x`、`/x`、`//server/share`）——决定它比对哪种形式的路径 */
function isAbsolutePattern(pattern) {
  return /^[A-Za-z]:\//.test(pattern) || pattern.startsWith('/')
}

/**
 * 允许列表判定。
 *
 * `relPath` 仍是相对 cwd 的形式；`absPath`（可省）是归一后的绝对形式。
 * 两类模式各走各的通道：相对模式只与 `relPath` 比，绝对模式只与 `absPath` 比。
 * 混在一起比会让 `packages/a` 意外匹配到 `c:/.../packages/a` 之外的路径，
 * 也会让 `C:/x/**` 永远匹配不上（相对形式里没有盘符）。
 */
export function matchesAllowList(relPath, allow, absPath) {
  if (!relPath && !absPath) return false
  if (!Array.isArray(allow) || allow.length === 0) return false
  for (const pattern of allow) {
    if (typeof pattern !== 'string' || !pattern.trim()) continue
    const p = toPosix(pattern).replace(/\/+$/, '')
    const target = isAbsolutePattern(p) ? absPath : relPath
    if (!target) continue
    if (p.endsWith('/**')) {
      // 大小写口径与下面 glob 分支同源：只对绝对模式放宽
      if (patternMatches(p, target, isAbsolutePattern(p))) return true
      continue
    }
    let re = matcherCache.get(pattern)
    if (!re) {
      // 绝对模式加 `i` 标志：Windows 路径大小写不区分，而 glob 编译自
      // toPosix 之后的模式（盘符已小写），目标路径的盘符可能还是大写。
      re = patternToRegExp(p, isAbsolutePattern(p))
      matcherCache.set(pattern, re)
    }
    if (re.test(target)) return true
  }
  return false
}

/** 从 apply_patch / hashline / sloppy 这类自由文本补丁里抽目标文件 */
export function parsePatchPaths(text) {
  if (typeof text !== 'string' || !text) return []
  const out = []
  const push = (m) => {
    const v = m[1].trim()
    if (v) out.push(v)
  }
  for (const m of text.matchAll(/^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$/gm)) push(m)
  for (const m of text.matchAll(/^\*\*\*\s+Move\s+to:\s*(.+)$/gm)) push(m)
  return out
}

/**
 * 工具 → 目标路径列表。
 * 返回 `null` 表示**该工具不在护栏覆盖范围**（放行，不拦）；返回数组表示在覆盖范围，
 * 数组为空表示**抽不出路径**（调用方须 fail-closed 拦截）。
 */
export function targetPathsOf(toolName, input) {
  if (!input || typeof input !== 'object') return []
  switch (toolName) {
    case 'write': {
      if (typeof input.path === 'string' && input.path) return [input.path]
      return []
    }
    case 'edit': {
      // 两条来源都要收，取并集：只认 path 时，调用方可以把 path 填成白名单内的
      // 合法路径，同时在 input 的补丁正文里写 `*** Update File: <白名单外路径>`，
      // 整条护栏就被绕过了（补丁正文里的目标此前从不被检查）。
      const targets = []
      if (typeof input.path === 'string' && input.path) targets.push(input.path)
      // apply_patch / hashline / sloppy：整段补丁塞在一个 input 字符串里
      if (typeof input.input === 'string') targets.push(...parsePatchPaths(input.input))
      return targets
    }
    case 'ast_edit': {
      if (Array.isArray(input.paths)) return input.paths.filter((p) => typeof p === 'string' && p)
      return []
    }
    default:
      return null
  }
}

/** 用户消息取纯文本 */
export function textOfMessage(message) {
  if (!message || message.role !== 'user') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && part.type === 'text')
    .map((part) => part.text || '')
    .join('\n')
}

/**
 * 拦截后用户是否已放行。
 *
 * branch 是 `ctx.sessionManager.getBranch()`，**从叶到根**（index 0 = 最新一条）。
 * 所以「拦截之后新增的条目」是 slice(0, len - 拦截时记录的 len)。
 */
export function isGrantedSince(branch, pending, phrase = GRANT_PHRASE) {
  if (!pending || !Array.isArray(branch)) return false
  const newer = branch.slice(0, Math.max(0, branch.length - pending.branchLen))
  return newer.some((entry) => {
    if (!entry || entry.type !== 'message') return false
    return textOfMessage(entry.message).includes(phrase)
  })
}

/** 拦截时给模型的话：说清发生了什么、让模型转述、以及用户要怎么说 */
export function blockReason(relPath, allow) {
  return [
    `护栏拦截：「${relPath}」不在本会话允许修改的范围内。`,
    `Path guard blocked: "${relPath}" is outside this session's allowed write scope.`,
    `当前允许：${allow.join('、') || '(无)'}`,
    '',
    '请原样把上面这句话转述给用户，并补充：如果确实需要修改该文件，请用户在对话中回复「允许修改 ' +
      relPath +
      '」，然后你重试同一个操作即可通过一次。',
    'Relay the block to the user and ask them to reply 「允许修改 ' +
      relPath +
      '」 if the change is really wanted; retrying the same operation right after that reply is allowed exactly once.',
  ].join('\n')
}

/* ------------------------------------------------------------------ *
 * 扩展入口
 * ------------------------------------------------------------------ */

/** 读允许列表；环境缺失/不是数组/为空都返回空数组（此时不注册任何 handler） */
export function readAllowList(env = typeof process !== 'undefined' ? process.env : {}) {
  const raw = env[GUARD_ENV]
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item) => typeof item === 'string' && item.trim())
  } catch {
    return []
  }
}

export default function pathGuardExtension(pi) {
  const allow = readAllowList()
  if (allow.length === 0) return

  /** @type {{ path: string, branchLen: number } | null} */
  let pending = null

  /** 记 pending → 判一次性放行 → 返回拦截结果或 undefined */
  const deny = (ctx, blockedPath, reason) => {
    const branch = ctx && ctx.sessionManager && ctx.sessionManager.getBranch
      ? ctx.sessionManager.getBranch()
      : []
    // 放行一次就作废：清空 pending 后再碰同一路径会重新被拦
    if (pending && pending.path === blockedPath && isGrantedSince(branch, pending)) {
      pending = null
      return undefined
    }
    pending = { path: blockedPath, branchLen: branch.length }
    return { block: true, reason }
  }

  pi.on('tool_call', async (event, ctx) => {
    const paths = targetPathsOf(event.toolName, event.input)
    // null = 不在覆盖范围（放行）
    if (paths === null) return undefined

    // 空数组 = 在覆盖范围内却抽不出目标路径。护栏解析不了等于没护栏，
    // 按 fail-closed 拦下让人说明，不能因为「没匹配到违规项」就放行。
    if (paths.length === 0) {
      return deny(
        ctx,
        `<${event.toolName}>`,
        blockReason(`<${event.toolName}> 的目标路径（无法从工具入参中解析）`, allow),
      )
    }

    const cwd = ctx && ctx.cwd ? ctx.cwd : ''
    // 两套形式都算：相对给 cwd 内的模式用，绝对给项目的附加工作区目录
    // （omp `--add-dir` 的根）用——那些目录在 cwd 之外，相对形式到不了。
    const rels = paths.map((p) => relativeToCwd(p, cwd))
    const abses = paths.map((p) => foldSegments(toPosix(p)))
    const violated = paths.filter((_, i) => !matchesAllowList(rels[i], allow, abses[i]))
    if (violated.length === 0) return undefined

    const blockedPath = rels[paths.indexOf(violated[0])] || violated[0]
    return deny(ctx, blockedPath, blockReason(blockedPath, allow))
  })
}
