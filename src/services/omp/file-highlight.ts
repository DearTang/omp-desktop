/**
 * 文件预览的逐行语法高亮。
 *
 * 复用 markdown 正文已有的 hljs 语言包清单（typescript / javascript / python /
 * json / bash / yaml / xml / markdown），不新增依赖、不引入全量 hljs。
 *
 * 为什么逐行而不是整块高亮：预览正文带行号槽，且要支持「划选若干行拖进输入框」，
 * 行号必须与行内容一一对齐。hljs 的整块高亮会把跨行 token（块注释、模板字符串）
 * 的着色带进相邻行，逐行则每个 `<span>` 都在自己那行里——代价是跨行 token
 * 的颜色在换行处断开。
 *
 * shortcut: 跨行 token（块注释 / 模板字符串 / 正则字面量）着色在换行处断开，
 * 需要连续着色时改为整块高亮 + 自行按 \n 拆 span（要维护 token 归属行号）。
 */

/** 与 markdown.ts 的 loadRenderer 收窄同款：只用 highlight 与 registerLanguage 两个签名 */
interface HljsLike {
  highlight: (code: string, options: { language: string }) => { value: string }
  registerLanguage: (name: string, fn: unknown) => void
}

let hljs: HljsLike | null = null
let loading: Promise<boolean> | null = null

/** 语言包清单与 `services/omp/markdown.ts` 的 loadRenderer 保持同一份 */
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
    import('highlight.js/styles/github-dark.css'),
  ])
    .then(([core, ts, js, python, json, bash, yaml, xml, markdown]) => {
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
      hljs = instance
      return true
    })
    .catch(() => {
      hljs = null
      return false
    })
  return loading
}

/** 扩展名 → hljs 语言名。未命中返回空串（按纯文本渲染，不着色） */
export function highlightLanguageOf(path: string): string {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  switch (ext) {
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
      return 'xml'
    case 'md':
    case 'markdown':
      return 'markdown'
    case 'css':
    case 'scss':
    case 'less':
      return 'xml'
    case 'rs':
    case 'toml':
    case 'go':
    case 'java':
    case 'c':
    case 'h':
    case 'cpp':
    case 'hpp':
      return ''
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

/**
 * 逐行高亮。返回与 `lines` 等长的 HTML 数组（每项是**单行**内容，
 * 已转义，可直接进 `v-html` 或拼进行号槽）。
 *
 * 失败 / 语言未登记 / 单行解析抛错都回落该行的转义纯文本——
 * 预览是次要界面，不值得为它弹错。
 */
export function highlightLines(lines: readonly string[], language: string): string[] {
  const instance = hljs
  if (!instance || !language) return lines.map(escapeHtml)
  return lines.map((line) => {
    if (!line) return ''
    try {
      const value = instance.highlight(line, { language }).value
      // hljs 的单行输出不含换行；万一带了（异常文法）就退回转义，别让 DOM 错位
      return value.includes('\n') ? escapeHtml(line) : value
    } catch {
      return escapeHtml(line)
    }
  })
}
