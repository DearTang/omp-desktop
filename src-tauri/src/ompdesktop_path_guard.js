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
 * 放行语义：**一次拦截换一个范围，由用户在弹窗里选**。
 * - 仅本次：只放行紧接着的那一次（pending 用完即清）；
 * - 本会话此文件：同一路径在本会话内直接放行；
 * - 本会话所有项目外文件：cwd 之外的路径本会话内直接放行（自定义护栏限定的
 *   项目内路径仍按允许列表拦，不被这一项带上）；
 * - 拒绝：拦下，并进入「用户打字放行」兜底。
 *
 * 确认通道按可用性降级：
 * - **select 弹窗**（主通道）：`ctx.ui.select` 下发 `extension_ui_request`，
 *   宿主渲染成选项卡片。仅 `--mode rpc-ui` 且未传 `--no-ui` 时存在。
 * - **confirm 弹窗**（老宿主只有它时）：答「是」等价于「仅本次」。
 * - **打字放行**（兜底）：用户在对话里回复「允许修改 <path>」，模型重试即通过。
 *
 * 文案只出**一种语言**：宿主经 `OMP_DESKTOP_GUARD_LOCALE` 传界面语言，
 * 缺省中文。中英并排会让用户只看懂一半，也把弹窗撑高。
 *
 * 拦下时的 `reason` 会被原样变成工具错误文本喂给模型（agent-loop 的 catch 分支），
 * 所以它**是写给模型的指令**，不是给人看的日志——用户看到的转述由模型转述。
 */

const GUARD_ENV = 'OMP_DESKTOP_GUARD_PATHS'

/** 宿主界面语言（`zh-CN` / `en`）；缺失或空串按中文 */
const GUARD_LOCALE_ENV = 'OMP_DESKTOP_GUARD_LOCALE'

/** 用户放行时说的话里认这个词 */
const GRANT_PHRASE = '允许修改'

/**
 * 弹窗确权的等待上限（毫秒）。
 *
 * 用户可能离开座位，60 秒太容易误拒；但也不能无限等——agent loop 挂在
 * 这一个 tool_call 上，等太久整个回合都停着。超时在 omp 侧解析为默认值
 * false（拒绝），并回落「模型转述 + 打字放行」通道，功能不中断。
 */
const GUARD_CONFIRM_TIMEOUT_MS = 120_000

/* ------------------------------------------------------------------ *
 * 文案（单语）
 * ------------------------------------------------------------------ */

/**
 * 每个范围一项，顺序即弹窗里的显示顺序：从窄到宽。
 * 「所有项目外文件」的 label 以 `⚠` 开头——宿主按这个前缀把它标红（见
 * UiRequestDialog 的 is-warning），不靠颜色也有一眼可辨的警告符号。
 *
 * **选项必须是纯字符串，不能带 description 的对象**：宿主的 parseUiRequest
 * 对对象选项取 `value: str(raw,'value','id','name')`，没有这些键就是空串，
 * 而应答回发的正是 option.value——对象选项会让四个范围全部落空，用户选了
 * 任何一项都变成拒绝（2026-11-30 delegate 审查实证）。描述因此并进
 * dialogMessage，逐行跟在对应选项后面。
 */
const GUARD_TEXTS = {
  zh: {
    options: {
      once: '仅允许本次',
      file: '本会话允许修改此文件',
      outside: '⚠ 本会话允许操作所有项目外文件',
      deny: '拒绝',
    },
    optionOrder: ['once', 'file', 'outside', 'deny'],
    optionDescriptions: {
      once: '只放行这一次；同一路径下次修改会重新询问。',
      file: '本会话内同一路径不再询问。',
      outside: '谨慎选择：本会话内所有项目外路径都不再询问。',
      deny: '拦住本次修改，模型会收到拦截原因。',
    },
    dialogTitle: (relPath, outside) =>
      outside ? `允许修改项目外文件「${relPath}」？` : `允许修改「${relPath}」？`,
    dialogMessage: (relPath, allow, outside) =>
      [
        targetSentence(relPath, outside, true),
        // 默认围栏的项目内通配是 `**`，直接展示会让用户以为是某个叫 `**` 的目录
        `当前允许范围：${allow.map((p) => (p === '**' ? '本项目目录内（**）' : p)).join('、') || '无'}`,
        '',
        '请选择放行范围：',
        ...GUARD_TEXTS.zh.optionOrder.map(
          (name) => `· ${GUARD_TEXTS.zh.options[name]} —— ${GUARD_TEXTS.zh.optionDescriptions[name]}`,
        ),
      ].join('\n'),
    blockReason: (relPath, allow) => [
      `护栏拦截：「${relPath}」不在本会话允许修改的范围内。`,
      `当前允许范围：${allow.join('、') || '无'}`,
      '',
      '如果这一步不是完成用户请求的必需步骤，请停下来向用户说明，不要继续尝试。',
      '',
      '确实需要修改时，让用户在确认弹窗里选择放行范围（仅本次 / 本会话此文件 / ' +
        '本会话所有项目外文件）；宿主没有弹窗时，用户回复「允许修改 ' +
        relPath +
        '」，然后你重试同一个操作即可通过一次。',
    ].join('\n'),
    unparsedTarget: (toolName) => `${toolName} 调用的目标路径（未能识别）`,
  },
  en: {
    options: {
      once: 'Allow once',
      file: 'Allow this file for this session',
      outside: '⚠ Allow all files outside the project for this session',
      deny: 'Deny',
    },
    optionOrder: ['once', 'file', 'outside', 'deny'],
    optionDescriptions: {
      once: 'Allow only this change; the same path asks again next time.',
      file: 'Stop asking for this path for the rest of the session.',
      outside: 'Choose carefully: no outside-project path asks again this session.',
      deny: 'Block this change; the model receives the block reason.',
    },
    dialogTitle: (relPath, outside) =>
      outside ? `Allow editing the non-project file "${relPath}"?` : `Allow editing "${relPath}"?`,
    dialogMessage: (relPath, allow, outside) =>
      [
        targetSentence(relPath, outside, false),
        `Currently allowed: ${allow.map((p) => (p === '**' ? 'the project directory (**)' : p)).join(', ') || '(none)'}`,
        '',
        'Pick a scope:',
        ...GUARD_TEXTS.en.optionOrder.map(
          (name) => `· ${GUARD_TEXTS.en.options[name]} — ${GUARD_TEXTS.en.optionDescriptions[name]}`,
        ),
      ].join('\n'),
    blockReason: (relPath, allow) => [
      `Path guard blocked: "${relPath}" is outside this session's allowed write scope.`,
      `Currently allowed: ${allow.join(', ') || '(none)'}`,
      '',
      'If this step is not strictly required to fulfill the user request, stop and explain instead of retrying.',
      '',
      'If the change is really wanted, ask the user to pick a scope in the confirmation dialog ' +
        '(once / this file for the session / all outside-project files for the session); without a dialog, ' +
        'reply 「允许修改 ' +
        relPath +
        '」 and retry the same operation exactly once.',
    ].join('\n'),
    unparsedTarget: (toolName) => `the target path of the ${toolName} call (unrecognized)`,
  },
}

/** 弹窗正文第一句：点明「项目外文件」还是「项目内但不在允许列表」 */
function targetSentence(relPath, outside, zh) {
  if (zh) {
    return outside
      ? `「${relPath}」是项目外文件，不在本会话允许修改的范围内。`
      : `「${relPath}」不在本会话允许修改的范围内（未列入本会话的允许范围）。`
  }
  return outside
    ? `"${relPath}" is a non-project file and outside this session's allowed write scope.`
    : `"${relPath}" is not in this session's allowed write scope.`
}

/** 语言代码 → 文案表；只有 en 走英文，其余一律中文（产品默认） */
function guardTexts(locale) {
  return /^en\b/i.test(String(locale || '').trim()) ? GUARD_TEXTS.en : GUARD_TEXTS.zh
}

/** 读宿主传进来的界面语言；缺失时退回中文 */
function guardLocaleOf(env = typeof process !== 'undefined' ? process.env : {}) {
  const raw = env[GUARD_LOCALE_ENV]
  return typeof raw === 'string' && raw.trim() ? raw.trim() : 'zh'
}

/* ------------------------------------------------------------------ *
 * 纯逻辑（导出以便单测直接跑这个文件）
 * ------------------------------------------------------------------ */

/** hashline 文件头的快照标记：`#` + 4 位十六进制（omp 的 HL_FILE_HASH_SEP + HL_FILE_HASH_LENGTH） */
const HASHLINE_TAG_RE = /#[0-9A-Fa-f]{4}$/

/**
 * 剥掉 hashline 的 `[path#TAG]` 包装，返回文件系统路径。
 *
 * hashline 模式（omp 的默认编辑模式）下，`read` 输出的文件头与 `write`/`edit`
 * 的 `path` 都可能是 `[PATH#TAG]` 形态，omp 执行前自己 unwrap——但扩展收到的是
 * **原始参数**，不剥就会把 `[f:/outside/x.ts#A1B2]` 当成项目内的相对路径
 * （首字符是 `[`，不是盘符），`**` 放行，实际落盘却在项目外：护栏被绕过。
 *
 * 只认严格形态 `[path]` / `[path#XXXX]`：形状不符（选择器、非 4 位 tag、
 * 无 tag 却含 `#`）原样返回，避免把合法文件名改成别的路径。
 */
export function unwrapHashlineHeaderPath(raw) {
  if (typeof raw !== 'string') return raw
  const trimmed = raw.trimEnd()
  if (trimmed.length < 3 || trimmed[0] !== '[' || trimmed[trimmed.length - 1] !== ']') return raw
  const inner = trimmed.slice(1, -1)
  const tag = HASHLINE_TAG_RE.exec(inner)
  const path = tag ? inner.slice(0, tag.index) : inner
  if (!path || (!tag && path.includes('#'))) return raw
  return path
}

/**
 * hashline **补丁头**里的路径：去 tag、去成对引号。
 * 与 `unwrapHashlineHeaderPath` 分开是因为补丁头允许引号（omp 的 header 解析
 * 会剥成对引号），而工具参数里的 `path` 不会带引号。
 */
function hashlineHeaderPath(body) {
  let trimmed = body.trim()
  if (!trimmed) return ''
  const tag = HASHLINE_TAG_RE.exec(trimmed)
  let path = tag ? trimmed.slice(0, tag.index) : trimmed
  if (path.length >= 2) {
    const quote = path[0]
    if ((quote === '"' || quote === "'") && path[path.length - 1] === quote) path = path.slice(1, -1)
  }
  // 与 omp 的 header 解析一致：无 4 位 tag 时整段就是路径，`#` 可以是文件名的一部分
  return path
}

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
  // （C:/Users/Example/proj）。左边单独 toLowerCase 会让所有含大写的 cwd 失配，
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
  // 光一个 `**` = 本通道内全放行（默认围栏用它表达「项目目录内都能写」）。
  // 必须单独判：`'**'.endsWith('/**')` 是 false，会落到 glob 分支编译出
  // `^(?:.*/)?(?:/.*)?$`——那条正则要求路径里至少有一个 `/`，于是
  // `src/deep/x.ts`、`x.ts` 这类正常相对路径全部匹配不上，默认围栏会把
  // cwd 内的写入也 fail-closed 拦光。
  //
  // 它只在**调用方给的通道内**全放行：相对目标放行，cwd 之外的绝对目标
  // 由绝对模式（项目根、`--add-dir` 目录）放行——放进绝对通道会让
  // `f:/other/proj/x.ts` 也匹配上，默认围栏当场失效（见 matchesAllowList）。
  //
  // `..` 开头的目标不放行：`foldSegments` 对相对路径的 `..` 保留为前导段
  // （POSIX 语义，无法在词法层判定它相对于谁），所以 `../other/x.ts` 在
  // 形式上仍是「相对路径」但已经逃出 cwd。`**` 放行它等于围栏可被一行
  // `../` 绕过。
  if (p === '**') return !relPath.startsWith('../') && relPath !== '..'
  if (p.endsWith('/**')) {
    const dir = p.slice(0, -3).replace(/\/+$/, '')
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

/** 模式是否是绝对路径（`C:/x`、`/x`、`//server/share`）——决定它比对哪种形式的路径 */
function isAbsolutePattern(pattern) {
  return /^[A-Za-z]:\//.test(pattern) || pattern.startsWith('/')
}

/**
 * 目标是否在 cwd 之外：绝对形式（`relativeToCwd` 的退化分支），或以 `..`
 * 开头的相对逃逸（`foldSegments` 对相对路径保留前导 `..`）。
 * 「本会话允许所有项目外文件」只对这一类目标生效。
 */
function isOutsideCwd(relPath) {
  return isAbsolutePattern(relPath) || relPath === '..' || relPath.startsWith('../')
}

/**
 * 会话级放行的身份键：相对路径按 cwd 折成绝对形式，再统一大小写口径。
 *
 * 不按工具传来的原始写法记：模型重试时可能这次写 `F:/other/x.ts`、下次写
 * `../other/x.ts`，两者是同一个文件。Windows（盘符 / UNC）大小写不敏感，
 * 其余平台保持原样。
 */
function sessionKeyOf(rawPath, cwd) {
  const folded = foldSegments(toPosix(rawPath))
  if (!folded) return ''
  const base = foldSegments(toPosix(cwd || ''))
  const absolute =
    isAbsolutePattern(folded) || !base ? folded : foldSegments(`${base}/${folded}`)
  return /^[a-z]:\//i.test(absolute) || absolute.startsWith('//')
    ? absolute.toLowerCase()
    : absolute
}

/**
 * 允许列表判定。
 *
 * `relPath` 仍是相对 cwd 的形式；`absPath`（可省）是归一后的绝对形式。
 * 两类模式各走各的通道：相对模式只与 `relPath` 比，绝对模式只与 `absPath` 比。
 * 混在一起比会让 `packages/a` 意外匹配到 `c:/.../packages/a` 之外的路径，
 * 也会让 `C:/x/**` 永远匹配不上（相对形式里没有盘符）。
 *
 * `relPath` 是绝对串说明目标在 cwd **之外**（`relativeToCwd` 的退化分支）：
 * 此时相对模式一律不参与——否则 `**` 会把 `f:/other/proj/x.ts` 也放行，
 * 默认围栏形同虚设。只有绝对模式（项目根、`--add-dir` 目录）能放行它。
 */
export function matchesAllowList(relPath, allow, absPath) {
  if (!relPath && !absPath) return false
  if (!Array.isArray(allow) || allow.length === 0) return false
  // 「目标在 cwd 外」的判据是 **relPath 本身是绝对串**（`relativeToCwd` 的
  // 退化分支：无法算出相对形式就原样返回绝对路径）。不能拿 `absPath !== relPath`
  // 判——cwd 内的目标两者本来就不同（一个是 `src/x.ts`、一个是 `f:/proj/src/x.ts`），
  // 那样会把 cwd 内的正常写入也当成「cwd 外」，相对模式全被跳过，
  // `**` 一个都放行不了。
  const outsideCwd = isAbsolutePattern(relPath)
  for (const pattern of allow) {
    if (typeof pattern !== 'string' || !pattern.trim()) continue
    const p = toPosix(pattern).replace(/\/+$/, '')
    if (outsideCwd && !isAbsolutePattern(p)) continue
    const target = isAbsolutePattern(p) ? absPath : relPath
    if (!target) continue
    // 一律走 patternMatches：它在内部处理 `**`（全放行）、`a/**`（子树）与
    // 普通 glob 三种形态。以前这里只对 `/**` 结尾的调 patternMatches、其余
    // 直连 globToRegExp，于是裸 `**` 被编译成 `^(?:.*/)?(?:/.*)?$`——
    // 匹配不上 `src/deep/x.ts`，默认围栏会把 cwd 内写入也 fail-closed 拦光。
    if (patternMatches(p, target, isAbsolutePattern(p))) return true
    continue
  }
  return false
}

/** 从 apply_patch / hashline / @@:open 这类自由文本补丁里抽目标文件 */
export function parsePatchPaths(text) {
  if (typeof text !== 'string' || !text) return []
  const out = []
  const push = (m) => {
    const v = m[1].trim()
    if (v) out.push(v)
  }
  for (const m of text.matchAll(/^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$/gm)) push(m)
  for (const m of text.matchAll(/^\*\*\*\s+Move\s+to:\s*(.+)$/gm)) push(m)
  // 新版 omp edit 协议：行首（列 0）的 `@@:open <path>`；正文里的字面行以 `\` 转义，不会被匹配
  for (const m of text.matchAll(/^@@:open[ \t]+(.+)$/gm)) push(m)
  // hashline：文件头 `[PATH#TAG]` 独占一行，body 行一律以 `+` 开头，不会误判成头；
  // `MV DEST` 只在 hashline 节内出现——用 `*** ` 行重置，避免把 apply_patch
  // 的上下文行（例如 ` MV x`）误当成移动目标。
  let inHashline = false
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (line.startsWith('*** ')) {
      inHashline = false
      continue
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      const path = hashlineHeaderPath(line.slice(1, -1))
      if (path) out.push(path)
      inHashline = true
      continue
    }
    const trimmed = line.trim()
    if (inHashline && trimmed.startsWith('MV ')) {
      const path = hashlineHeaderPath(trimmed.slice(3))
      if (path) out.push(path)
    }
  }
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
      if (typeof input.path === 'string' && input.path) return [unwrapHashlineHeaderPath(input.path)]
      return []
    }
    case 'edit': {
      // 两条来源都要收，取并集：只认 path 时，调用方可以把 path 填成白名单内的
      // 合法路径，同时在 input 的补丁正文里写 `*** Update File: <白名单外路径>`，
      // 整条护栏就被绕过了（补丁正文里的目标此前从不被检查）。
      const targets = []
      // path 可能是 hashline 的 `[PATH#TAG]` 包装（omp 执行前自己剥，扩展拿到的是原文）
      if (typeof input.path === 'string' && input.path) targets.push(unwrapHashlineHeaderPath(input.path))
      // omp 对多文件 hashline 补丁补的派生字段（此时没有 path）
      if (Array.isArray(input.paths)) {
        for (const p of input.paths) {
          if (typeof p === 'string' && p) targets.push(unwrapHashlineHeaderPath(p))
        }
      }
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

/**
 * 拦截时给模型的话：说清发生了什么、让模型先判断是否必需、以及放行通道。
 *
 * 单语输出（`locale` 默认中文）：与弹窗同一份文案表。
 */
export function blockReason(relPath, allow, locale = 'zh') {
  return guardTexts(locale).blockReason(relPath, Array.isArray(allow) ? allow : [])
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

  const text = guardTexts(guardLocaleOf())
  /** 本会话已按「此文件」放行的路径键（sessionKeyOf 归一） */
  const sessionPaths = new Set()
  /** 用户选了「本会话允许操作所有项目外文件」 */
  let allowOutside = false
  /** @type {{ path: string, branchLen: number } | null} */
  let pending = null

  /**
   * 判放行 → 弹窗确权 → 返回拦截结果或 undefined。
   *
   * 放行通道，按优先级：
   * 1. **打字放行**：用户在拦截之后说过「允许修改 <path>」→ 放行一次；
   * 2. **本会话已放行**：同一路径（或已开「所有项目外文件」）直接通过，不再问；
   * 3. **select 弹窗**：四个范围选项（本次 / 本会话此文件 / 本会话所有项目外 /
   *    拒绝），超时或取消按拒绝处理；
   * 4. **confirm 弹窗**（老宿主）：答「是」等价于「仅本次」；
   * 5. **回落**：没有 UI（`--mode rpc` 老 omp、headless）时 block + 让模型
   *    转述、引导用户打字放行。
   */
  const deny = async (ctx, blockedPath, sessionKey, outside, reason) => {
    const branch = ctx && ctx.sessionManager && ctx.sessionManager.getBranch
      ? ctx.sessionManager.getBranch()
      : []
    // 打字放行只放行一次：清空 pending 后再碰同一路径重新走完整流程
    if (pending && pending.path === blockedPath && isGrantedSince(branch, pending)) {
      pending = null
      return undefined
    }
    // 本会话级别的放行：命中即通过，不再弹窗
    if (sessionKey && sessionPaths.has(sessionKey)) return undefined
    if (allowOutside && outside) return undefined

    // 弹窗确权：只在宿主真有 UI 时走。UI 缺失（老 omp 的 rpc 模式、headless）
    // 直接回落，不空等超时。
    const ui = ctx && ctx.ui
    const canPrompt = ui && ctx.hasUI !== false
    if (canPrompt && typeof ui.select === 'function') {
      try {
        const choice = await ui.select(
          `${text.dialogTitle(blockedPath, outside)}\n\n${text.dialogMessage(blockedPath, allow, outside)}`,
          // 选项必须是**纯字符串数组**：宿主 parseUiRequest 对对象选项解析出的
          // value 是空串（没有 value/id/name 键），而应答回发的正是 option.value，
          // 对象形态会让用户选任何范围都变成拒绝。label 与 value 同文，扩展侧
          // 的 `choice === options.xxx` 比对才成立。范围说明并进 title，因为
          // select 只有 (title, options, opts) 三个参数，没有正文位。
          text.optionOrder.map((name) => text.options[name]),
          { timeout: GUARD_CONFIRM_TIMEOUT_MS },
        )
        // choice 是宿主回发的 option.value：选项为纯字符串时它与 label 同文，
        // 因此直接与文案表比对即「用户选了这一项」。
        if (choice === text.options.once) return undefined
        if (choice === text.options.file) {
          if (sessionKey) sessionPaths.add(sessionKey)
          return undefined
        }
        if (choice === text.options.outside) {
          // 宽范围生效，但只对「项目外」类目标：当前这次若是项目内路径，
          // 选了它也不等于放行这次（继续走 block），避免范围语义被顺手绕过。
          allowOutside = true
          if (outside) return undefined
        }
        // 选「拒绝」/ 超时 / 取消：继续走 block
      } catch {
        // 弹窗本身失败（帧丢、宿主未应答）：按拒绝处理并回落，绝不因 UI 故障放行
      }
    } else if (canPrompt && typeof ui.confirm === 'function') {
      try {
        const ok = await ui.confirm(
          text.dialogTitle(blockedPath, outside),
          text.dialogMessage(blockedPath, allow, outside),
          { timeout: GUARD_CONFIRM_TIMEOUT_MS },
        )
        // 老宿主只有是/否：是 = 仅本次
        if (ok) return undefined
      } catch {
        // 同上：按拒绝处理
      }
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
    // 抽不出路径就没有「项目外文件」可言，不参与会话级放行。
    if (paths.length === 0) {
      const label = text.unparsedTarget(event.toolName)
      return deny(ctx, label, '', false, text.blockReason(label, allow))
    }

    const cwd = ctx && ctx.cwd ? ctx.cwd : ''
    // 两套形式都算：相对给 cwd 内的模式用，绝对给项目的附加工作区目录
    // （omp `--add-dir` 的根）用——那些目录在 cwd 之外，相对形式到不了。
    const rels = paths.map((p) => relativeToCwd(p, cwd))
    const abses = paths.map((p) => foldSegments(toPosix(p)))
    const keys = paths.map((p) => sessionKeyOf(p, cwd))
    const violated = paths.filter((_, i) => {
      if (matchesAllowList(rels[i], allow, abses[i])) return false
      if (allowOutside && isOutsideCwd(rels[i])) return false
      if (keys[i] && sessionPaths.has(keys[i])) return false
      return true
    })
    if (violated.length === 0) return undefined

    const index = paths.indexOf(violated[0])
    const blockedPath = rels[index] || violated[0]
    return deny(
      ctx,
      blockedPath,
      keys[index],
      isOutsideCwd(rels[index]),
      text.blockReason(blockedPath, allow),
    )
  })
}
