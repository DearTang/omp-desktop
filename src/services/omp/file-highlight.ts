/**
 * 文件预览的语法高亮：整块高亮后按行拆开。
 *
 * 复用 markdown 正文已有的 hljs 语言包清单（typescript / javascript / python /
 * json / bash / yaml / xml / markdown），不新增依赖、不引入全量 hljs。
 *
 * 整块高亮再拆行，是为了在行号槽与行内容一一对齐的前提下，让跨行 token
 * （块注释、模板字符串）的着色不断开——逐行高亮时块注释的中间行不着色，
 * 方法的视觉边界就没了。拆行时把上一行没闭合的 `<span>` 在下一行重开。
 *
 * 编辑态每敲一个键都要重算，而整块高亮的成本随全文增长（2500 行约 120ms）：
 * 草稿超过 EDIT_BLOCK_MAX_LINES 行时退回逐行高亮 + 按行内容缓存，只重算
 * 内容变过的行。
 */

/** 与 markdown.ts 的 loadRenderer 收窄同款：只用 highlight 与 registerLanguage 两个签名 */
interface HljsLike {
  highlight: (code: string, options: { language: string }) => { value: string }
  registerLanguage: (name: string, fn: unknown) => void
}

let hljs: HljsLike | null = null
let loading: Promise<boolean> | null = null

/**
 * 语言包清单 = `services/omp/markdown.ts` 的 loadRenderer 那份 + 文件查看常见语言
 * （rust / toml / go / java / c / cpp / csharp / css / scss / less / sql / dockerfile /
 * makefile / powershell / diff）。hljs core 是模块单例，两边注册的语言互相可见。
 */
async function loadHighlight(): Promise<boolean> {
  if (hljs) return true
  if (loading) return loading
  loading = Promise.all([
    import('highlight.js/lib/core'),
    import('highlight.js/lib/languages/typescript'),
    import('highlight.js/lib/languages/javascript'),
    import('highlight.js/lib/languages/python'),
    import('highlight.js/lib/languages/json'),
    import('highlight.js/lib/languages/bash'),
    import('highlight.js/lib/languages/yaml'),
    import('highlight.js/lib/languages/xml'),
    import('highlight.js/lib/languages/markdown'),
    import('highlight.js/lib/languages/rust'),
    import('highlight.js/lib/languages/ini'),
    import('highlight.js/lib/languages/go'),
    import('highlight.js/lib/languages/java'),
    import('highlight.js/lib/languages/c'),
    import('highlight.js/lib/languages/cpp'),
    import('highlight.js/lib/languages/csharp'),
    import('highlight.js/lib/languages/css'),
    import('highlight.js/lib/languages/scss'),
    import('highlight.js/lib/languages/less'),
    import('highlight.js/lib/languages/sql'),
    import('highlight.js/lib/languages/dockerfile'),
    import('highlight.js/lib/languages/makefile'),
    import('highlight.js/lib/languages/powershell'),
    import('highlight.js/lib/languages/diff'),
    import('highlight.js/styles/github-dark.css'),
  ])
    .then(([core, ts, js, python, json, bash, yaml, xml, markdown, rust, ini, go, java, c, cpp, csharp, css, scss, less, sql, dockerfile, makefile, powershell, diff]) => {
      const instance = core.default as unknown as HljsLike
      instance.registerLanguage('typescript', ts.default)
      instance.registerLanguage('javascript', js.default)
      instance.registerLanguage('python', python.default)
      instance.registerLanguage('json', json.default)
      instance.registerLanguage('bash', bash.default)
      instance.registerLanguage('shell', bash.default)
      instance.registerLanguage('yaml', yaml.default)
      instance.registerLanguage('xml', xml.default)
      instance.registerLanguage('html', xml.default)
      instance.registerLanguage('markdown', markdown.default)
      instance.registerLanguage('rust', rust.default)
      instance.registerLanguage('ini', ini.default)
      instance.registerLanguage('go', go.default)
      instance.registerLanguage('java', java.default)
      instance.registerLanguage('c', c.default)
      instance.registerLanguage('cpp', cpp.default)
      instance.registerLanguage('csharp', csharp.default)
      instance.registerLanguage('css', css.default)
      instance.registerLanguage('scss', scss.default)
      instance.registerLanguage('less', less.default)
      instance.registerLanguage('sql', sql.default)
      instance.registerLanguage('dockerfile', dockerfile.default)
      instance.registerLanguage('makefile', makefile.default)
      instance.registerLanguage('powershell', powershell.default)
      instance.registerLanguage('diff', diff.default)
      hljs = instance
      return true
    })
    .catch(() => {
      hljs = null
      return false
    })
  return loading
}

/** 文件名 / 扩展名 → hljs 语言名。未命中返回空串（按纯文本渲染，不着色） */
export function highlightLanguageOf(path: string): string {
  const base = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1).toLowerCase()
  switch (base) {
    case 'dockerfile':
      return 'dockerfile'
    case 'makefile':
      return 'makefile'
  }
  const dot = base.lastIndexOf('.')
  if (dot < 0) return ''
  switch (base.slice(dot + 1)) {
    case 'ts':
    case 'tsx':
    case 'mts':
    case 'cts':
      return 'typescript'
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return 'javascript'
    case 'vue':
      return 'xml'
    case 'py':
      return 'python'
    case 'json':
    case 'jsonc':
      return 'json'
    case 'sh':
    case 'bash':
    case 'zsh':
      return 'bash'
    case 'yml':
    case 'yaml':
      return 'yaml'
    case 'html':
    case 'htm':
    case 'svg':
    case 'xml':
      return 'xml'
    case 'md':
    case 'markdown':
      return 'markdown'
    case 'css':
      return 'css'
    case 'scss':
      return 'scss'
    case 'less':
      return 'less'
    case 'rs':
      return 'rust'
    case 'toml':
      return 'ini'
    case 'go':
      return 'go'
    case 'java':
      return 'java'
    case 'c':
    case 'h':
      return 'c'
    case 'cpp':
    case 'hpp':
    case 'cc':
    case 'cxx':
      return 'cpp'
    case 'cs':
      return 'csharp'
    case 'sql':
      return 'sql'
    case 'ps1':
    case 'psm1':
      return 'powershell'
    case 'diff':
    case 'patch':
      return 'diff'
    default:
      return ''
  }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * 触发语言包加载（幂等）。返回是否就绪；未就绪时调用方应回落纯文本。
 * 组件挂载即调，与首次渲染并行，避免「先看到纯文本再跳成高亮」。
 */
export async function ensureFileHighlight(): Promise<boolean> {
  return loadHighlight()
}

/** 草稿超过这个行数就不再整块高亮（每键全量重算会卡输入） */
export const EDIT_BLOCK_MAX_LINES = 500

const lineCache = new Map<string, string>()

/** 逐行高亮并缓存：同一行内容（同语言）只算一次 */
function highlightLineCached(line: string, language: string): string {
  const instance = hljs
  if (!line || !instance || !language) return escapeHtml(line)
  const key = `${language}\n${line}`
  const hit = lineCache.get(key)
  if (hit !== undefined) return hit
  let html: string
  try {
    const value = instance.highlight(line, { language }).value
    // hljs 的单行输出不含换行；万一带了（异常文法）就退回转义，别让 DOM 错位
    html = value.includes('\n') ? escapeHtml(line) : value
  } catch {
    html = escapeHtml(line)
  }
  if (lineCache.size >= 20_000) lineCache.clear()
  lineCache.set(key, html)
  return html
}

/**
 * 把整块高亮的 HTML 按换行拆成等长的行数组：行尾闭合所有未闭合的 `<span>`，
 * 下一行开头原样重开，跨行 token 的颜色因此延续到下一行。
 * 换行数与行数对不上（异常输出）返回 null，由调用方回落逐行。
 */
function splitHighlighted(html: string, count: number): string[] | null {
  const out: string[] = []
  const open: string[] = []
  let current = ''
  for (const part of html.split(/(<span[^>]*>|<\/span>)/)) {
    if (part.startsWith('<span')) {
      open.push(part)
      current += part
    } else if (part === '</span>') {
      open.pop()
      current += part
    } else {
      const segments = part.split('\n')
      for (let index = 0; index < segments.length; index += 1) {
        if (index > 0) {
          out.push(current + '</span>'.repeat(open.length))
          current = open.join('')
        }
        current += segments[index] ?? ''
      }
    }
  }
  out.push(current + '</span>'.repeat(open.length))
  return out.length === count ? out : null
}

/**
 * 高亮若干行。返回与 `lines` 等长的 HTML 数组（每项是**单行**内容，
 * 已转义，可直接进 `v-html` 或拼进行号槽）。
 *
 * 语言未登记时整段回落转义纯文本；整块解析抛错或行数对不上时回落逐行。
 * 预览是次要界面，不值得为它弹错。
 */
export function highlightLines(lines: readonly string[], language: string): string[] {
  if (!lines.length) return []
  const instance = hljs
  if (!instance || !language) return lines.map(escapeHtml)
  try {
    const html = instance.highlight(lines.join('\n'), { language }).value
    return splitHighlighted(html, lines.length) ?? lines.map((line) => highlightLineCached(line, language))
  } catch {
    return lines.map((line) => highlightLineCached(line, language))
  }
}

/**
 * 编辑态草稿的高亮：每键重算，文件大时改走逐行缓存。
 *
 * shortcut: 大于 EDIT_BLOCK_MAX_LINES 行的草稿跨行 token 断色，需要连续着色时改为按安全行边界做增量整块高亮。
 */
export function highlightDraft(lines: readonly string[], language: string): string[] {
  return lines.length > EDIT_BLOCK_MAX_LINES
    ? lines.map((line) => highlightLineCached(line, language))
    : highlightLines(lines, language)
}
