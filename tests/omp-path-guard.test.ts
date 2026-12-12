/**
 * 路径护栏扩展（src-tauri/src/ompdesktop_path_guard.js）的纯逻辑。
 *
 * 这个文件同时被 Rust 用 include_str! 内嵌进二进制、作为 omp 扩展挂进会话进程，
 * 所以它必须是可被单测直接 import 的纯 ESM，且不依赖任何宿主环境。
 */
import { describe, expect, it, vi } from 'vitest'
import pathGuardExtension, {
  blockReason,
  foldSegments,
  isGrantedSince,
  matchesAllowList,
  parsePatchPaths,
  readAllowList,
  relativeToCwd,
  targetPathsOf,
  textOfMessage,
  toPosix,
  unwrapHashlineHeaderPath,
} from '../src-tauri/src/ompdesktop_path_guard.js'
import { applyFrame, createTranscriptState } from '@/services/omp/transcript'
import type { RawFrame } from '@/api/omp/types'

const CWD = 'F:\\work\\demo'

describe('targetPathsOf：edit 同时带 path 与补丁正文', () => {
  it('path 与 input 都在时取并集，补丁里的目标不能被 path 挡住', () => {
    // 回归（护栏整体绕过）：原来只 return [input.path]，parsePatchPaths 永不执行。
    // 调用方把 path 填成白名单内的合法路径、补丁正文里写白名单外路径即可绕过整条护栏。
    const targets = targetPathsOf('edit', {
      path: 'F:\\work\\demo\\ok.ts',
      input: '*** Update File: F:\\secrets\\leak.txt\n+owned',
    })
    expect(targets).toContain('F:\\work\\demo\\ok.ts')
    expect(targets).toContain('F:\\secrets\\leak.txt')
  })

  it('只有 path 时行为不变', () => {
    expect(targetPathsOf('edit', { path: 'F:\\work\\demo\\ok.ts' })).toEqual(['F:\\work\\demo\\ok.ts'])
  })

  it('只有补丁正文时行为不变', () => {
    const targets = targetPathsOf('edit', { input: '*** Update File: F:\\a\\b.ts\n+x' })
    expect(targets).toContain('F:\\a\\b.ts')
  })

  it('两者都没有时仍是空数组（调用方 fail-closed）', () => {
    expect(targetPathsOf('edit', {})).toEqual([])
  })
})

describe('edit 护栏端到端：补丁里的白名单外路径必须被拦', () => {
  it('path 合法但补丁指向白名单外 → 拦截', async () => {
    const { call } = mountGuard(['packages/**'])
    const result = await call('edit', {
      path: 'packages/a/ok.ts',
      input: '*** Update File: secrets/leak.txt\n+owned',
    })
    expect(result?.block).toBe(true)
  })

  it('path 与补丁都在白名单内 → 放行', async () => {
    const { call } = mountGuard(['packages/**'])
    const result = await call('edit', {
      path: 'packages/a/ok.ts',
      input: '*** Update File: packages/a/other.ts\n+x',
    })
    expect(result?.block).toBeFalsy()
  })
})

describe('hashline 包装不能绕过护栏（omp 默认编辑模式）', () => {
  it('write 的 `[项目外绝对路径#TAG]` 必须被拦：剥掉包装后它不在 cwd 内', async () => {
    // 修前：首字符 `[` 让它看起来是相对路径，默认围栏 `**` 放行；
    // omp 执行前 unwrap 成 f:/work/other/x.ts，写到项目外。
    const { call } = mountGuard(['**'])
    const result = await call('write', { path: '[F:/work/other/x.ts#A1B2]' })
    expect(result?.block).toBe(true)
    expect(result?.reason).toContain('f:/work/other/x.ts')
  })

  it('hashline 补丁指向白名单外 → 拦截；白名单内 → 放行', async () => {
    const { call } = mountGuard(['packages/**'])
    const outside = await call('edit', {
      input: '*** Begin Patch\n[secrets/leak.ts#A1B2]\nPUT 1.=1:\n+x\n*** End Patch',
    })
    expect(outside?.block).toBe(true)
    const inside = await call('edit', {
      input: '*** Begin Patch\n[packages/a/x.ts#A1B2]\nPUT 1.=1:\n+x\n*** End Patch',
    })
    expect(inside?.block).toBeFalsy()
  })
})

/** 装一个最小 pi 桩：把 tool_call handler 抓出来直接调用 */
function mountGuard(allow: string[], cwd = CWD) {
  const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<unknown>> = {}
  const pi = { on: (name: string, fn: never) => { handlers[name] = fn } }
  const previous = process.env.OMP_DESKTOP_GUARD_PATHS
  process.env.OMP_DESKTOP_GUARD_PATHS = JSON.stringify(allow)
  try {
    pathGuardExtension(pi as never)
  } finally {
    if (previous === undefined) delete process.env.OMP_DESKTOP_GUARD_PATHS
    else process.env.OMP_DESKTOP_GUARD_PATHS = previous
  }
  const ctx = { cwd, sessionManager: { getBranch: () => [] as unknown[] } }
  const call = (toolName: string, input: unknown) =>
    handlers.tool_call?.({ toolName, input }, ctx) as Promise<{ block?: boolean; reason?: string } | undefined>
  return { call, registered: Boolean(handlers.tool_call) }
}

/** 弹窗选项的 label（与扩展文案表一致；测试按 label 作答） */
const GUARD_OPTIONS = {
  zh: {
    once: '仅允许本次',
    file: '本会话允许修改此文件',
    outside: '⚠ 本会话允许操作所有项目外文件',
    deny: '拒绝',
  },
  en: {
    once: 'Allow once',
    file: 'Allow this file for this session',
    outside: '⚠ Allow all files outside the project for this session',
    deny: 'Deny',
  },
}

/**
 * 带 UI 的桩：默认围栏的主通道是 `ctx.ui.select`（四个放行范围）。
 *
 * `answer` 可以是选项 label、undefined（取消/超时），或函数（按标题/选项断言
 * 内容后作答）；抛错模拟宿主 UI 故障。`locale` 在扩展注册前写入 env。
 */
function mountGuardWithUI(
  allow: string[],
  answer: unknown,
  opts: { cwd?: string; locale?: string } = {},
) {
  const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<unknown>> = {}
  const pi = { on: (name: string, fn: never) => { handlers[name] = fn } }
  const previousPaths = process.env.OMP_DESKTOP_GUARD_PATHS
  const previousLocale = process.env.OMP_DESKTOP_GUARD_LOCALE
  process.env.OMP_DESKTOP_GUARD_PATHS = JSON.stringify(allow)
  if (opts.locale) process.env.OMP_DESKTOP_GUARD_LOCALE = opts.locale
  try {
    pathGuardExtension(pi as never)
  } finally {
    if (previousPaths === undefined) delete process.env.OMP_DESKTOP_GUARD_PATHS
    else process.env.OMP_DESKTOP_GUARD_PATHS = previousPaths
    if (previousLocale === undefined) delete process.env.OMP_DESKTOP_GUARD_LOCALE
    else process.env.OMP_DESKTOP_GUARD_LOCALE = previousLocale
  }
  type SelectCall = {
    title: string
    // 选项必须是纯字符串数组：宿主 parseUiRequest 对对象选项解析出的 value 是
    // 空串，应答回发的正是 option.value，对象形态会让任何选择都变成拒绝
    options: string[]
    dialogOptions?: unknown
  }
  const selectCalls: SelectCall[] = []
  const select = async (title: string, options: SelectCall['options'], dialogOptions?: unknown) => {
    selectCalls.push({ title, options, dialogOptions })
    if (typeof answer === 'function') {
      return (answer as (title: string, options: SelectCall['options'], dialogOptions?: unknown) => unknown)(
        title,
        options,
        dialogOptions,
      )
    }
    return answer
  }
  const ctx = {
    cwd: opts.cwd ?? CWD,
    hasUI: true,
    ui: { select },
    sessionManager: { getBranch: () => [] as unknown[] },
  }
  const call = (toolName: string, input: unknown) =>
    handlers.tool_call?.({ toolName, input }, ctx) as Promise<{ block?: boolean; reason?: string } | undefined>
  return { call, selectCalls, registered: Boolean(handlers.tool_call) }
}

/** 老宿主只有 `ctx.ui.confirm` 时的降级桩：答「是」= 仅本次 */
function mountGuardWithConfirm(allow: string[], confirmAnswer: unknown, cwd = CWD) {
  const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<unknown>> = {}
  const pi = { on: (name: string, fn: never) => { handlers[name] = fn } }
  const previous = process.env.OMP_DESKTOP_GUARD_PATHS
  process.env.OMP_DESKTOP_GUARD_PATHS = JSON.stringify(allow)
  try {
    pathGuardExtension(pi as never)
  } finally {
    if (previous === undefined) delete process.env.OMP_DESKTOP_GUARD_PATHS
    else process.env.OMP_DESKTOP_GUARD_PATHS = previous
  }
  const confirmCalls: Array<{ title: string; message: string; options?: unknown }> = []
  const confirm = async (title: string, message: string, options?: unknown) => {
    confirmCalls.push({ title, message, options })
    return typeof confirmAnswer === 'function'
      ? (confirmAnswer as (title: string, message: string, options?: unknown) => unknown)(title, message, options)
      : confirmAnswer
  }
  const ctx = { cwd, hasUI: true, ui: { confirm }, sessionManager: { getBranch: () => [] as unknown[] } }
  const call = (toolName: string, input: unknown) =>
    handlers.tool_call?.({ toolName, input }, ctx) as Promise<{ block?: boolean; reason?: string } | undefined>
  return { call, confirmCalls, registered: Boolean(handlers.tool_call) }
}

describe('路径归一', () => {
  it('反斜杠转正斜杠、小写盘符、去掉 ./ 前缀', () => {
    expect(toPosix('F:\\work\\demo\\a.ts')).toBe('f:/work/demo/a.ts')
    expect(toPosix('./packages/a')).toBe('packages/a')
    expect(toPosix('  a//b  ')).toBe('a/b')
  })

  it('扩展路径前缀（\\\\?\\）剥掉后按普通路径归一', () => {
    // 不剥前缀时结果是 /?/C:/x，匹配不上任何白名单——合法路径被误拦
    expect(toPosix('\\\\?\\F:\\work\\demo\\packages\\a\\x.ts')).toBe('f:/work/demo/packages/a/x.ts')
    expect(relativeToCwd('\\\\?\\F:\\work\\demo\\packages\\a\\x.ts', CWD)).toBe('packages/a/x.ts')
    // UNC 形态
    expect(toPosix('\\\\?\\UNC\\server\\share\\a.ts')).toBe('//server/share/a.ts')
  })

  it('NTFS 备用数据流截到主文件名', () => {
    // ADS 的目标仍是 file.txt 本身，冒号必须去掉
    expect(toPosix('F:\\work\\demo\\packages\\a\\x.ts:hidden')).toBe('f:/work/demo/packages/a/x.ts')
    // 盘符的冒号保留
    expect(toPosix('c:/x.ts')).toBe('c:/x.ts')
  })

  it('绝对路径算成相对 cwd；cwd 之外的退化成绝对串（护栏自然不命中）', () => {
    expect(relativeToCwd('F:\\work\\demo\\packages\\a\\x.ts', CWD)).toBe('packages/a/x.ts')
    // 回归：cwd 含大写（Windows 用户名/自定义目录）时两侧都必须小写比较，
    // 否则 norm 小写后与保留原大小写的 base 失配 → 相对白名单整体失效、合法写入全被拦
    expect(relativeToCwd('F:\\Work\\Demo\\packages\\a\\x.ts', 'F:\\Work\\Demo')).toBe('packages/a/x.ts')
    expect(relativeToCwd('packages/a/x.ts', CWD)).toBe('packages/a/x.ts')
    expect(relativeToCwd('F:\\other\\x.ts', CWD)).toBe('f:/other/x.ts')
  })

  it('.. 被词法折叠，逃不出前缀白名单', () => {
    expect(foldSegments('packages/a/../b')).toBe('packages/b')
    expect(foldSegments('packages/a/./b')).toBe('packages/a/b')
    // 相对路径回退到 cwd 之上：保留前导 ..，自然落在白名单外
    expect(foldSegments('packages/a/../../../x')).toBe('../x')
    expect(foldSegments('packages/../../x')).toBe('../x')
    // 绝对路径的 .. 钳在根上
    expect(foldSegments('c:/../x')).toBe('c:/x')
    expect(foldSegments('/../x')).toBe('/x')
  })

  it('折叠后逃逸路径不再命中前缀白名单', () => {
    const allow = ['packages/**']
    expect(matchesAllowList('packages/a/x.ts', allow)).toBe(true)
    // 不折叠时 relPath 仍以 packages/ 开头 → 误放行；折叠后成 ../x → 拦住
    expect(relativeToCwd('packages/a/../../../etc/passwd', CWD)).toBe('../etc/passwd')
    expect(matchesAllowList(relativeToCwd('packages/a/../../../etc/passwd', CWD), allow)).toBe(false)
    // 绝对路径 + .. 也不能折回允许目录
    const escaped = relativeToCwd('F:\\work\\demo\\packages\\..\\..\\secret.txt', CWD)
    expect(matchesAllowList(escaped, allow)).toBe(false)
  })
})

describe('允许列表匹配', () => {
  it('** 覆盖子树，裸目录名视作整棵子树', () => {
    expect(matchesAllowList('packages/a/x.ts', ['packages/a/**'])).toBe(true)
    expect(matchesAllowList('packages/a/deep/nested/x.ts', ['packages/a/**'])).toBe(true)
    expect(matchesAllowList('packages/b/x.ts', ['packages/a/**'])).toBe(false)

    expect(matchesAllowList('packages/a', ['packages/a'])).toBe(true)
    expect(matchesAllowList('packages/a/x.ts', ['packages/a'])).toBe(true)
  })

  it('目录名前缀不会误伤同前缀的兄弟目录', () => {
    expect(matchesAllowList('packages/ab/x.ts', ['packages/a'])).toBe(false)
    expect(matchesAllowList('packages/ab/x.ts', ['packages/a/**'])).toBe(false)
  })

  it('多条取并集；单星不跨目录分隔符', () => {
    const allow = ['docs/**', '*.md']
    expect(matchesAllowList('docs/a/b.md', allow)).toBe(true)
    expect(matchesAllowList('README.md', allow)).toBe(true)
    expect(matchesAllowList('docs/README.md', allow)).toBe(true)
    expect(matchesAllowList('src/a.ts', allow)).toBe(false)
  })

  it('空列表一律不命中（没配护栏 ≠ 全放行）', () => {
    expect(matchesAllowList('packages/a/x.ts', [])).toBe(false)
    expect(matchesAllowList('packages/a/x.ts', ['  ', ''])).toBe(false)
  })

  /* 附加工作区目录（omp --add-dir 的根）以绝对路径模式进允许列表：
   * 这些目录在 cwd 之外，相对形式到不了，必须走绝对通道。 */
  it('绝对路径模式只与绝对形式的目标路径比对', () => {
    // 附加目录自身与其下文件都放行
    expect(matchesAllowList('', ['D:/libs/shared/**'], 'D:/libs/shared/x.ts')).toBe(true)
    expect(matchesAllowList('', ['D:/libs/shared'], 'D:/libs/shared')).toBe(true)
    expect(matchesAllowList('', ['D:/libs/shared'], 'D:/libs/shared/deep/a.ts')).toBe(true)
    // 兄弟目录不能被同前缀模式带上
    expect(matchesAllowList('', ['D:/libs/shared/**'], 'D:/libs/shared-utils/x.ts')).toBe(false)
    // cwd 之外的第三方目录仍被拦
    expect(matchesAllowList('', ['D:/libs/shared/**'], 'D:/other/x.ts')).toBe(false)
    // 盘符大小写不敏感（toPosix 统一小写盘符）
    expect(matchesAllowList('', ['d:/libs/shared/**'], 'D:/libs/shared/x.ts')).toBe(true)
  })

  it('相对模式与绝对模式互不越界', () => {
    // 相对模式不吃绝对路径：否则 cwd 之外的任意路径都可能被 `**` 之类的模式带上
    expect(matchesAllowList('', ['packages/**'], 'D:/libs/packages/x.ts')).toBe(false)
    // 绝对模式也不吃相对形式（relPath 里没有盘符，本就无从匹配）
    expect(matchesAllowList('packages/x.ts', ['D:/libs/**'], '')).toBe(false)
  })

  /**
   * `/**` 前缀分支与 glob 分支的大小写口径必须一致：只有绝对模式放宽。
   *
   * 修前 patternMatches 的 `/**` 分支对**所有**模式无条件 toLowerCase，
   * 相对模式因此比 glob 分支松一档——`packages/a/**` 会放行
   * `Packages/A/x.ts`，而同一条 allow 列表里的 `packages/a`（glob 分支）
   * 会拦下它。同一个目录两种写法判定相反，Windows 上还会随 omp 传回的
   * 路径大小写漂移，护栏时拦时放。
   */
  it('大小写口径只对绝对模式放宽，/** 分支与 glob 分支同源', () => {
    // 相对模式：大小写敏感（两个分支都拦）
    expect(matchesAllowList('Packages/A/x.ts', ['packages/a/**'])).toBe(false)
    expect(matchesAllowList('Packages/A/x.ts', ['packages/a'])).toBe(false)
    // 同形仍放行（不因收紧而回归）
    expect(matchesAllowList('packages/a/x.ts', ['packages/a/**'])).toBe(true)
    // 绝对模式：盘符与目录段都大小写不敏感
    expect(matchesAllowList('', ['D:/LIBS/Shared/**'], 'D:/libs/shared/x.ts')).toBe(true)
    // 兄弟目录仍被拦（放宽大小写不等于放宽边界）
    expect(matchesAllowList('', ['D:/libs/shared/**'], 'D:/libs/shared-utils/x.ts')).toBe(false)
  })
})

describe('工具目标路径抽取', () => {
  it('write / ast_edit 直接取路径字段', () => {
    expect(targetPathsOf('write', { path: 'packages/a/x.ts' })).toEqual(['packages/a/x.ts'])
    expect(targetPathsOf('ast_edit', { paths: ['a.ts', 'b.ts'] })).toEqual(['a.ts', 'b.ts'])
  })

  it('edit 的自由文本模式从补丁标记里抽路径', () => {
    const patch = [
      '*** Begin Patch',
      '*** Add File: src/new.ts',
      '*** Update File: src/old.ts',
      '*** Move to: src/moved.ts',
      '@@',
      '*** End Patch',
    ].join('\n')
    expect(targetPathsOf('edit', { input: patch })).toEqual([
      'src/new.ts',
      'src/old.ts',
      'src/moved.ts',
    ])
    expect(parsePatchPaths('')).toEqual([])
  })

  it('edit 同时有 path 与补丁正文时两者都收（不再让 path 挡掉补丁里的目标）', () => {
    // 这条原本断言「有 path 就只用 path、忽略补丁正文」——那正是护栏的整体绕过：
    // path 填白名单内的合法路径，补丁正文里写白名单外路径即可畅通无阻。
    expect(targetPathsOf('edit', { path: 'a.ts', input: '*** Update File: b.ts' })).toEqual(['a.ts', 'b.ts'])
  })

  it('hashline 补丁从 `[PATH#TAG]` 头抽路径，MV 目标也收', () => {
    // hashline 是 omp 的默认编辑模式：头不是 apply_patch 的 `*** Update File:`，
    // 解析不到就会 fail-closed 弹出「edit 调用的目标路径（未能识别）」，每个 edit 都拦。
    const patch = [
      '*** Begin Patch',
      '[src/a.ts#A1B2]',
      'PUT 3.=3:',
      '+const x = 1',
      'MV src/moved.ts',
      '[dir/b.ts#00ff]',
      'PUT >$:',
      '+tail',
      '*** End Patch',
    ].join('\n')
    expect(targetPathsOf('edit', { input: patch })).toEqual(['src/a.ts', 'src/moved.ts', 'dir/b.ts'])
  })

  it('hashline 的 `[PATH#TAG]` 包装在 write / edit 的 path 上都剥掉', () => {
    // 不剥时 `[F:/outside/x.ts#A1B2]` 首字符是 `[`，被当成项目内相对路径，
    // 默认围栏的 `**` 直接放行——omp 执行前却会 unwrap 后写到项目外。
    expect(unwrapHashlineHeaderPath('[packages/a/x.ts#A1B2]')).toBe('packages/a/x.ts')
    expect(unwrapHashlineHeaderPath('[packages/a/x.ts]')).toBe('packages/a/x.ts')
    expect(unwrapHashlineHeaderPath('[packages/a/x.ts#nothex]')).toBe('[packages/a/x.ts#nothex]')
    expect(unwrapHashlineHeaderPath('a#b/c.ts')).toBe('a#b/c.ts')
    expect(targetPathsOf('write', { path: '[packages/a/x.ts#A1B2]' })).toEqual(['packages/a/x.ts'])
    expect(targetPathsOf('edit', { path: '[packages/a/x.ts#A1B2]' })).toEqual(['packages/a/x.ts'])
  })

  it('无 4 位 tag 的补丁头仍取路径（`#` 可以是文件名的一部分）', () => {
    expect(parsePatchPaths('*** Begin Patch\n[styles#old.css]\nPUT 1.=1:\n+x\n*** End Patch')).toEqual([
      'styles#old.css',
    ])
  })

  it('apply_patch 上下文行里的 `MV x` 不会被当成移动目标', () => {
    const patch = ['*** Begin Patch', '*** Update File: src/old.ts', ' MV target', '*** End Patch'].join('\n')
    expect(targetPathsOf('edit', { input: patch })).toEqual(['src/old.ts'])
  })

  it('omp 给多文件 hashline 补丁补的 paths 字段也读', () => {
    expect(targetPathsOf('edit', { paths: ['[a.ts#A1B2]', 'b.ts'] })).toEqual(['a.ts', 'b.ts'])
  })

  it('新版 edit 的 `@@:open <path>` 补丁头能抽出单/多文件路径，且忽略转义行', () => {
    const patch = [
      '@@:open src/views/workbench/index.vue',
      '@@:find',
      '\\@@:open fake/escaped.ts',
      '  @@:open fake/indented.ts',
      '@@:rep',
      'const ok = true',
      '@@:open src/utils/helper.ts',
      '@@:find',
      'old()',
      '@@:rep',
      'new()',
    ].join('\n')
    expect(targetPathsOf('edit', { input: patch })).toEqual([
      'src/views/workbench/index.vue',
      'src/utils/helper.ts',
    ])
  })

  it('覆盖范围内但抽不出路径 → 空数组（调用方须 fail-closed）', () => {
    expect(targetPathsOf('write', {})).toEqual([])
    expect(targetPathsOf('edit', { input: '看不懂的补丁' })).toEqual([])
  })

  it('不在覆盖范围的工具返回 null（放行，不拦）', () => {
    expect(targetPathsOf('bash', { command: 'rm -rf /' })).toBeNull()
    expect(targetPathsOf('read', { path: 'a.ts' })).toBeNull()
    expect(targetPathsOf('learn', { memory: 'x' })).toBeNull()
  })
})

describe('一次性放行判定', () => {
  const userMsg = (text: string) => ({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } })
  const agentMsg = { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] } }

  it('拦截点之后出现放行语句才放行；之前的不算', () => {
    // 拦截时分支里已有 2 条（含用户最初那条）
    const before = [userMsg('帮我改一下'), agentMsg]
    const afterGrant = [userMsg('允许修改 packages/b/x.ts'), agentMsg, ...before]
    expect(isGrantedSince(afterGrant, { path: 'packages/b/x.ts', branchLen: 2 })).toBe(true)
    // 同样的话出现在拦截之前，不构成放行
    expect(isGrantedSince(before, { path: 'packages/b/x.ts', branchLen: 2 })).toBe(false)
  })

  it('只有用户消息算数，助手自己说的话不算', () => {
    const branch = [userMsg('我允许修改 x'), ...[]] as never[]
    // getBranch 是从叶到根：slice(0, len - branchLen) 取的是拦截之后新增的条目
    const branchWithOld = [agentMsg, userMsg('之前说的'), agentMsg]
    expect(isGrantedSince(branchWithOld, { path: 'x', branchLen: 2 })).toBe(false)
    expect(branch).toBeTruthy()
  })

  it('没有 pending 或没有分支时都不放行', () => {
    expect(isGrantedSince([userMsg('允许修改')], null)).toBe(false)
    expect(isGrantedSince(undefined as never, { path: 'x', branchLen: 0 })).toBe(false)
  })

  it('消息取纯文本，忽略非文本块', () => {
    expect(textOfMessage({ role: 'user', content: [{ type: 'image', data: 'x' }] })).toBe('')
    expect(textOfMessage({ role: 'assistant', content: 'hi' })).toBe('')
    expect(textOfMessage({ role: 'user', content: [{ type: 'text', text: '允许修改 a' }] })).toBe('允许修改 a')
  })
})

describe('拦截文案与环境读取', () => {
  it('拦截理由写明路径、允许范围、非必需则停下与放行说法', () => {
    const reason = blockReason('packages/b/x.ts', ['packages/a/**'])
    expect(reason).toContain('packages/b/x.ts')
    expect(reason).toContain('packages/a/**')
    // 非必需就停下：模型先自行判断，不擅自继续越界写入
    expect(reason).toContain('不是完成用户请求的必需步骤')
    // 单语输出：默认中文，不再并排英文（用户只看懂一半，也撑高错误文本）
    expect(reason).not.toContain('If this step is not strictly required')
    // 兜底通道：用户打字放行
    expect(reason).toContain('允许修改 packages/b/x.ts')
  })

  it('英文界面只出英文', () => {
    const reason = blockReason('packages/b/x.ts', ['packages/a/**'], 'en')
    expect(reason).toContain('If this step is not strictly required')
    expect(reason).toContain('Currently allowed: packages/a/**')
    expect(reason).not.toContain('不是完成用户请求的必需步骤')
  })

  it('环境缺失 / 非法 / 非数组都退化为空列表（此时扩展不注册任何 handler）', () => {
    expect(readAllowList({})).toEqual([])
    expect(readAllowList({ OMP_DESKTOP_GUARD_PATHS: '' })).toEqual([])
    expect(readAllowList({ OMP_DESKTOP_GUARD_PATHS: 'not json' })).toEqual([])
    expect(readAllowList({ OMP_DESKTOP_GUARD_PATHS: '{"a":1}' })).toEqual([])
    expect(readAllowList({ OMP_DESKTOP_GUARD_PATHS: '["packages/a/**", "", 1]' })).toEqual(['packages/a/**'])
  })
})

describe('tool_call 处理器', () => {
  it('允许范围内的路径放行，超范围与 .. 逃逸都拦下', async () => {
    const { call } = mountGuard(['packages/**'])
    expect(await call('write', { path: 'packages/a/x.ts' })).toBeUndefined()
    expect((await call('write', { path: 'src/x.ts' }))?.block).toBe(true)
    expect((await call('write', { path: 'packages/a/../../../etc/passwd' }))?.block).toBe(true)
  })

  it('覆盖范围内但抽不出目标路径 → fail-closed 拦下（不是放行）', async () => {
    const { call } = mountGuard(['packages/**'])
    // 护栏解析不了等于没护栏：空路径不能被当成「没有违规项」而放行
    expect((await call('write', {}))?.block).toBe(true)
    expect((await call('edit', { input: '看不懂的补丁' }))?.block).toBe(true)
    const reason = (await call('write', {}))?.reason ?? ''
    expect(reason).toContain('write 调用的目标路径（未能识别）')
  })

  it('不在覆盖范围的工具不注册拦截（bash/read 放行）', async () => {
    const { call } = mountGuard(['packages/**'])
    expect(await call('bash', { command: 'rm -rf /' })).toBeUndefined()
    expect(await call('read', { path: 'anywhere/x.ts' })).toBeUndefined()
  })

  it('空允许列表时根本不注册 handler（等于没装）', () => {
    expect(mountGuard([]).registered).toBe(false)
    expect(mountGuard(['packages/**']).registered).toBe(true)
  })

  /* 附加工作区目录（omp --add-dir）在 cwd 之外：只配相对模式的会话会把它们的
   * 每次写入都 fail-closed 拦掉，所以绝对模式必须真实放行。 */
  it('绝对路径模式（附加工作区目录）内的写入放行，目录外仍拦', async () => {
    const { call } = mountGuard(['packages/**', 'D:/libs/shared/**'])
    expect(await call('write', { path: 'D:/libs/shared/a.ts' })).toBeUndefined()
    expect(await call('write', { path: 'D:/libs/shared/deep/b.ts' })).toBeUndefined()
    expect((await call('write', { path: 'D:/libs/other/c.ts' }))?.block).toBe(true)
    // cwd 之内的相对模式照旧生效，没被绝对通道挤掉
    expect(await call('write', { path: 'packages/a/x.ts' })).toBeUndefined()
    expect((await call('write', { path: 'src/x.ts' }))?.block).toBe(true)
  })
})

/* ---------- 默认围栏（guard-injection 合成的 ['**', ...附加目录]） ---------- */

describe('默认围栏：** 只放行 cwd 之内', () => {
  it('cwd 内任意路径放行，cwd 外的绝对路径拦下', async () => {
    // guard-injection 无自定义护栏时给 ['**']：** 是相对 cwd 的全放行，
    // 但绝不能把 f:/other/proj 也放了——那正是「a 项目直接改 b 项目」。
    const { call } = mountGuard(['**'])
    expect(await call('write', { path: 'src/deep/x.ts' })).toBeUndefined()
    expect(await call('write', { path: 'F:/work/demo/src/x.ts' })).toBeUndefined()
    expect((await call('write', { path: 'F:/work/other/x.ts' }))?.block).toBe(true)
    expect((await call('write', { path: 'C:/Windows/system32/x.ts' }))?.block).toBe(true)
  })

  it('** 与附加目录并存：附加目录内放行，其它 cwd 外路径仍拦', async () => {
    const { call } = mountGuard(['**', 'D:/libs/shared/**'])
    expect(await call('write', { path: 'src/x.ts' })).toBeUndefined()
    expect(await call('write', { path: 'D:/libs/shared/a.ts' })).toBeUndefined()
    expect((await call('write', { path: 'D:/libs/other/c.ts' }))?.block).toBe(true)
    expect((await call('write', { path: 'F:/work/other/x.ts' }))?.block).toBe(true)
  })

  it('** 不放行 .. 逃逸到 cwd 外的路径', async () => {
    const { call } = mountGuard(['**'])
    // foldSegments 折叠后目标在 cwd 外，** 不得因前缀匹配而放行
    expect((await call('write', { path: '../other/x.ts' }))?.block).toBe(true)
    expect((await call('write', { path: 'src/../../other/x.ts' }))?.block).toBe(true)
  })
})

/* ---------- 弹窗确权（默认围栏的主通道） ---------- */

describe('弹窗确权：ctx.ui.select', () => {
  it('选「仅允许本次」放行一次；同路径再次写入重新询问，选「拒绝」即拦下', async () => {
    const answers = [GUARD_OPTIONS.zh.once, GUARD_OPTIONS.zh.deny]
    let n = 0
    const { call, selectCalls } = mountGuardWithUI(['**'], () => answers[n++])
    expect(await call('write', { path: 'F:/work/other/x.ts' })).toBeUndefined()
    expect(selectCalls).toHaveLength(1)
    // 仅本次不记住路径：同路径再写要重新问；这次拒绝 → 拦下
    expect((await call('write', { path: 'F:/work/other/x.ts' }))?.block).toBe(true)
    expect(selectCalls).toHaveLength(2)
  })

  it('选「本会话允许修改此文件」后同路径不再询问，别的路径仍问', async () => {
    const answers = [GUARD_OPTIONS.zh.file, GUARD_OPTIONS.zh.deny]
    let n = 0
    const { call, selectCalls } = mountGuardWithUI(['**'], () => answers[n++])
    expect(await call('write', { path: 'F:/work/other/x.ts' })).toBeUndefined()
    // 同一文件换成相对写法也命中（会话键按 cwd 折成绝对形式比较）
    expect(await call('write', { path: '../other/x.ts' })).toBeUndefined()
    expect(selectCalls).toHaveLength(1)
    // 别的路径不在本次放行范围内，仍要问；这次拒绝
    expect((await call('write', { path: 'F:/work/elsewhere/y.ts' }))?.block).toBe(true)
    expect(selectCalls).toHaveLength(2)
  })

  it('选「本会话允许操作所有项目外文件」后 cwd 外路径都不再问，项目内未允许的仍拦', async () => {
    // 自定义护栏：项目内只允许 packages/**，cwd 外一律不在范围内
    const answers = [GUARD_OPTIONS.zh.outside, GUARD_OPTIONS.zh.deny]
    let n = 0
    const { call, selectCalls } = mountGuardWithUI(['packages/**'], () => answers[n++])
    expect(await call('write', { path: 'F:/work/other/x.ts' })).toBeUndefined()
    // 其它项目外路径（含 ../ 逃逸）直接放行，不再问
    expect(await call('write', { path: 'C:/Windows/system32/x.ts' })).toBeUndefined()
    expect(await call('write', { path: '../other/y.ts' })).toBeUndefined()
    expect(selectCalls).toHaveLength(1)
    // 项目内但不在允许列表：不是「项目外」，仍要问；这次拒绝
    expect((await call('write', { path: 'src/x.ts' }))?.block).toBe(true)
    expect(selectCalls).toHaveLength(2)
  })

  it('项目内路径选了「所有项目外文件」不顺势放行本次，但仍对后续项目外生效', async () => {
    const { call, selectCalls } = mountGuardWithUI(['packages/**'], GUARD_OPTIONS.zh.outside)
    // 项目内越界：宽范围项只覆盖项目外，不等于放行当前这次
    expect((await call('write', { path: 'src/x.ts' }))?.block).toBe(true)
    expect(selectCalls).toHaveLength(1)
    // 宽范围已生效：后续项目外路径直接通过，不再问
    expect(await call('write', { path: 'F:/work/other/y.ts' })).toBeUndefined()
    expect(selectCalls).toHaveLength(1)
  })

  it('选项是纯字符串：经宿主 parseUiRequest 解析后 value 必须等于 label', async () => {
    // 端到端契约（2026-11-30 delegate 审查实证的缺陷）：宿主的 parseUiRequest
    // 对**对象**选项取 value: str(raw,'value','id','name')——没有这些键就是空串，
    // 而应答回发的正是 option.value。对象选项会让四个范围全部落空，用户选了
    // 任何一项都变成拒绝。这里直接跑真实解析链路锁住「value === label」。
    const { call, selectCalls } = mountGuardWithUI(['**'], GUARD_OPTIONS.zh.deny)
    await call('write', { path: 'F:/work/other/x.ts' })
    const options = selectCalls[0]?.options ?? []
    expect(options.every((option) => typeof option === 'string')).toBe(true)
    // 真实帧 → 真实解析
    const state = createTranscriptState()
    applyFrame(state, {
      type: 'extension_ui_request',
      id: 'ui-guard-contract',
      kind: 'select',
      title: selectCalls[0]?.title ?? '',
      options,
    } as never as RawFrame)
    const parsed = state.uiRequests[0]?.options ?? []
    expect(parsed.map((option) => option.value)).toEqual(options)
    expect(parsed.map((option) => option.label)).toEqual(options)
    // 宿主回发的正是 value：扩展侧 choice === label 的比对因此成立
    for (const option of options) {
      expect(parsed.find((item) => item.label === option)?.value).toBe(option)
    }
  })

  it('取消 / 超时（undefined）拦下并给出可读原因', async () => {
    const { call, selectCalls } = mountGuardWithUI(['**', 'D:/libs/shared/**'], undefined)
    const result = await call('write', { path: 'F:/work/other/x.ts' })
    expect(result?.block).toBe(true)
    expect(selectCalls).toHaveLength(1)
    // 模型拿到的 reason 必须说清：越界事实、允许范围、非必需则停下
    expect(result?.reason).toContain('f:/work/other/x.ts')
    expect(result?.reason).toContain('D:/libs/shared/**')
    expect(result?.reason).toContain('不是完成用户请求的必需步骤')
  })

  it('弹窗带超时；标题点明项目外文件，四个范围从窄到宽且宽范围带 ⚠', async () => {
    const { call, selectCalls } = mountGuardWithUI(
      ['**'],
      (title: string, options: string[], dialogOptions?: unknown) => {
        expect(title).toContain('f:/work/other/x.ts')
        expect(title).toContain('项目外文件')
        // 顺序即范围：仅本次 → 本会话此文件 → 本会话所有项目外 → 拒绝
        expect(options).toEqual([
          GUARD_OPTIONS.zh.once,
          GUARD_OPTIONS.zh.file,
          GUARD_OPTIONS.zh.outside,
          GUARD_OPTIONS.zh.deny,
        ])
        // 宽范围项必须带警告符号：宿主据此标红（UiRequestDialog 的 is-warning）
        expect(options[2]?.startsWith('⚠')).toBe(true)
        // 默认围栏的 `**` 在弹窗里要说明是「本项目目录内」，不能像某个目录名
        expect(title).toContain('本项目目录内（**）')
        expect(dialogOptions).toEqual({ timeout: 120000 })
        return GUARD_OPTIONS.zh.deny
      },
    )
    expect((await call('write', { path: 'F:/work/other/x.ts' }))?.block).toBe(true)
    expect(selectCalls).toHaveLength(1)
  })

  it('英文界面：标题、选项与拦截原因都只出英文', async () => {
    const { call, selectCalls } = mountGuardWithUI(
      ['**'],
      (title: string, options: Array<{ label: string }>) => {
        expect(title).toContain('non-project file')
        expect(options.map((option) => option.label)).toEqual([
          GUARD_OPTIONS.en.once,
          GUARD_OPTIONS.en.file,
          GUARD_OPTIONS.en.outside,
          GUARD_OPTIONS.en.deny,
        ])
        return GUARD_OPTIONS.en.deny
      },
      { locale: 'en' },
    )
    const result = await call('write', { path: 'F:/work/other/x.ts' })
    expect(result?.block).toBe(true)
    expect(result?.reason).toContain('Path guard blocked')
    expect(result?.reason).not.toContain('护栏拦截')
    expect(selectCalls).toHaveLength(1)
  })

  it('UI 抛错（宿主故障）按拒绝处理并回落，绝不放行', async () => {
    const { call, selectCalls } = mountGuardWithUI(['**'], () => {
      throw new Error('rpc frame lost')
    })
    expect((await call('write', { path: 'F:/work/other/x.ts' }))?.block).toBe(true)
    expect(selectCalls).toHaveLength(1)
  })

  it('宿主没有 UI（老 omp 的 rpc 模式）时不弹窗，直接回落打字兜底', async () => {
    // mountGuard 的 ctx 没有 ui：block + 让模型转述 + 用户打字放行
    const { call } = mountGuard(['**'])
    const result = await call('write', { path: 'F:/work/other/x.ts' })
    expect(result?.block).toBe(true)
    expect(result?.reason).toContain('允许修改')
    expect(result?.reason).not.toContain('Path guard blocked')
  })

  it('hasUI 为 false（headless）时不弹窗', async () => {
    const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<unknown>> = {}
    const pi = { on: (name: string, fn: never) => { handlers[name] = fn } }
    const previous = process.env.OMP_DESKTOP_GUARD_PATHS
    process.env.OMP_DESKTOP_GUARD_PATHS = JSON.stringify(['**'])
    try {
      pathGuardExtension(pi as never)
    } finally {
      if (previous === undefined) delete process.env.OMP_DESKTOP_GUARD_PATHS
      else process.env.OMP_DESKTOP_GUARD_PATHS = previous
    }
    const select = vi.fn(async () => GUARD_OPTIONS.zh.once)
    const ctx = {
      cwd: CWD,
      hasUI: false,
      ui: { select },
      sessionManager: { getBranch: () => [] as unknown[] },
    }
    const call = (toolName: string, input: unknown) =>
      handlers.tool_call?.({ toolName, input }, ctx) as Promise<{ block?: boolean; reason?: string } | undefined>
    expect((await call('write', { path: 'F:/work/other/x.ts' }))?.block).toBe(true)
    expect(select).not.toHaveBeenCalled()
  })

  it('只有 confirm 的老宿主：答「是」= 仅本次，第二次重新问', async () => {
    const answers = [true, false]
    let n = 0
    const { call, confirmCalls } = mountGuardWithConfirm(['**'], () => answers[n++])
    expect(await call('write', { path: 'F:/work/other/x.ts' })).toBeUndefined()
    expect((await call('write', { path: 'F:/work/other/x.ts' }))?.block).toBe(true)
    expect(confirmCalls).toHaveLength(2)
    // 降级弹窗也点明范围与当前允许列表（单语）
    expect(confirmCalls[0]?.message).toContain('当前允许范围')
    expect(confirmCalls[0]?.message).not.toContain('Currently allowed')
  })
})
