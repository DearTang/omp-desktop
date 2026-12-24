/**
 * 助手消息 Markdown 渲染：markdown-it + highlight.js（核心+常用语言）+ DOMPurify。
 * 全部依赖动态加载，落在懒加载 chunk，不占入口 gzip 预算。
 */
import type MarkdownIt from 'markdown-it'
import type { Token } from 'markdown-it'
import { escapeHtml } from '@/utils/html'

/** JS 字符串按 UTF-16 码元估算常驻内存（V8 的 one-byte/two-byte 取上界）。 */
function stringMemoryBytes(text: string): number {
  return text.length * 2
}

/**
 * 正文里的「明确路径」识别（点击后在系统文件管理器中打开/定位，双击在
 * 「项目文件」里预览并定位行）。
 *
 * 三种锚点：Windows 盘符（`F:\a\b` / `F:/a/b`）、POSIX 绝对路径（`/usr/local`，
 * 至少两段）、家目录（`~/x`）。各带负向后行断言：
 * - 盘符分支排除字母数字前缀，避免把 `https://` 里的 `s://` 吞成盘符路径；
 * - POSIX 分支排除**一切 URL 合法字符**前缀（RFC3986 的 unreserved + reserved +
 *   `%`），避免匹配 URL 内部。只排 `:` 与 `/` 不够：`http://h:5173/#/a/b` 的
 *   fragment 前是 `#`、`http://h/?x=/a/b` 的查询值前是 `=`，都会把 URL 后半段
 *   误判成路径——渲染出来一个链接劈成两种颜色（正文色 + accent），看着就是
 *   「展示不完整」。反引号里的裸 URL 同理（code_inline 也走本函数）。
 *
 * 字符集只排空白与 Windows 非法字符，中文路径名可命中；行尾标点由
 * TRAILING_PUNCT 剥离（`F:\a\b。` → `F:\a\b`）。行号后缀 `:12` / `:12-34`
 * 由 splitPathAndLine 拆出，链接的显示文本保留行号，点击目标只带路径。
 */
// URL 合法字符（RFC3986 unreserved / reserved + %）：紧邻 `/` 的左边是这些字符
// 时，这段斜杠属于某个 URL 而不是文件系统路径。负向后行必须覆盖全集，否则
// `#/a/b`（fragment）、`=/a/b`（查询值）都会被当成 POSIX 路径。
const URL_CHAR = "[A-Za-z0-9\\-._~:/?#\\[\\]@!$&'()*+,;=%]"
const PATH_ANCHOR_RE = new RegExp(
  `(?<![A-Za-z0-9])[A-Za-z]:[\\\\/][^\\s<>"'|?*]+|(?<!${URL_CHAR})~?\\/[A-Za-z0-9._+-]+(?:\\/[A-Za-z0-9._+-]+)+(?::\\d+(?:-\\d+)?)?`,
  'g',
)

/** 行号后缀：`:12` 或 `:12-34`（只认行尾，路径中间的冒号不动） */
const LINE_SUFFIX_RE = /:(\d+)(?:-(\d+))?$/

/** 剥离后必须仍是完整路径（防止 `F:\.` 剥成裸盘符 `F` 之类的残根） */
const VALID_PATH_RE = /^(?:[A-Za-z]:[\\/].+|~?\/.+)$/

interface PathHit {
  /** 剥掉行号后的路径（点击目标） */
  path: string
  /** 1 基起始行；0 = 不带行号 */
  line: number
  /** 1 基结束行；没有区间时等于 line */
  endLine: number
}

/**
 * 从路径候选里拆出行号。剥离后必须仍是完整路径，否则原样返回：
 * `F:12` 这种不是路径，不能把最后的数字当行号吃掉。
 */
function splitPathAndLine(candidate: string): PathHit {
  const match = LINE_SUFFIX_RE.exec(candidate)
  if (!match) return { path: candidate, line: 0, endLine: 0 }
  const path = candidate.slice(0, match.index)
  if (!VALID_PATH_RE.test(path)) return { path: candidate, line: 0, endLine: 0 }
  const line = Number(match[1])
  const endLine = match[2] ? Number(match[2]) : line
  if (!Number.isSafeInteger(line) || line <= 0) return { path: candidate, line: 0, endLine: 0 }
  return { path, line, endLine: endLine >= line ? endLine : line }
}

/**
 * 单个路径候选的链接标签：显示原文（含行号），点击目标只带路径。
 * 属性值用全量转义（含引号）：行内代码的内容不受 PATH_ANCHOR_RE 字符集保护。
 */
function pathAnchor(candidate: string): string {
  const hit = splitPathAndLine(candidate)
  const lineAttr = hit.line > 0 ? ` data-open-line="${hit.line}"` : ''
  const endAttr = hit.endLine > hit.line ? ` data-open-end-line="${hit.endLine}"` : ''
  return `<a data-open-path="${escapeHtml(hit.path)}"${lineAttr}${endAttr}>${escapeHtmlText(candidate)}</a>`
}

/** 路径末尾的悬挂标点：中文路径后常跟全角标点，需剥掉再判有效性 */
const TRAILING_PUNCT: Record<string, true> = {
  '.': true,
  ',': true,
  ';': true,
  ':': true,
  '!': true,
  '?': true,
  ')': true,
  ']': true,
  '}': true,
  "'": true,
  '"': true,
  '\\': true,
  '/': true,
  '，': true,
  '。': true,
  '；': true,
  '：': true,
  '！': true,
  '？': true,
  '）': true,
  '】': true,
  '》': true,
  '”': true,
  '’': true,
  '、': true,
  '…': true,
}

/**
 * 把文本中的明确路径包成 `<a data-open-path="...">`，其余部分 HTML 转义。
 * 挂在 markdown-it 的 text / code_inline 规则上：链接（URL）与代码块（fence）
 * 各有自己的 token，不会被本函数碰到。
 */
export function linkifyPaths(text: string): string {
  let out = ''
  let last = 0
  for (const match of text.matchAll(PATH_ANCHOR_RE)) {
    const start = match.index
    let candidate = match[0]
    while (candidate.length > 1 && TRAILING_PUNCT[candidate[candidate.length - 1]]) {
      candidate = candidate.slice(0, -1)
    }
    if (!VALID_PATH_RE.test(candidate)) continue
    out += escapeHtmlText(text.slice(last, start))
    out += pathAnchor(candidate)
    last = start + candidate.length
  }
  return out + escapeHtmlText(text.slice(last))
}

/**
 * 行内代码里的一整段内容是否**整体**当路径：`F:\a b\c.txt` 这种名字带空格的路径，
 * 正文正则（PATH_ANCHOR_RE 用空白作边界）只会链接前一半，点击打开的是不存在的目录。
 * 行内代码的边界由反引号给出，没有歧义，所以这里整段成链。
 *
 * 但「命令 + 路径」的写法（`cd F:\a\b`）不能整段成链：只要有任意一个空格分词
 * 自己就像路径起点（盘符 / `/` / `~/`），说明整段是命令行，回落逐段识别。
 * 整段成链后路径是否真的存在由 Rust 侧校验（不存在就 toast「路径不存在」），
 * 所以反引号里多带了字（`…file.exe and also`）不会误开目录，只是点不出东西。
 */
const SEGMENT_PATH_START_RE = /^(?:[A-Za-z]:[\\/]|~?\/)/

export function linkifyInlineCode(code: string): string {
  const candidate = code.trim()
  const wholeIsPath =
    VALID_PATH_RE.test(candidate) &&
    !candidate.includes('\n') &&
    !candidate.split(/\s+/).slice(1).some((segment) => SEGMENT_PATH_START_RE.test(segment))
  if (!wholeIsPath) return linkifyPaths(code)
  return pathAnchor(candidate)
}

let renderer: ((text: string) => string) | null = null
let rendering: Promise<(text: string) => string> | null = null

async function loadRenderer(): Promise<(text: string) => string> {
  const [markdownItModule, domPurifyModule, hljsModule, ts, js, python, json, bash, yaml, xml, markdownLang, diff] =
    await Promise.all([
      import('markdown-it'),
      import('dompurify'),
      import('highlight.js/lib/core'),
      import('highlight.js/lib/languages/typescript'),
      import('highlight.js/lib/languages/javascript'),
      import('highlight.js/lib/languages/python'),
      import('highlight.js/lib/languages/json'),
      import('highlight.js/lib/languages/bash'),
      import('highlight.js/lib/languages/yaml'),
      import('highlight.js/lib/languages/xml'),
      import('highlight.js/lib/languages/markdown'),
      import('highlight.js/lib/languages/diff'),
    ])

  // 懒加载 chunk 内引入官方暗色高亮主题（代码块固定深底，深浅主题均可读）
  await import('highlight.js/styles/github-dark.css')

  const MarkdownItConstructor = markdownItModule.default
  const hljs = hljsModule.default
  hljs.registerLanguage('typescript', ts.default)
  hljs.registerLanguage('javascript', js.default)
  hljs.registerLanguage('python', python.default)
  hljs.registerLanguage('json', json.default)
  hljs.registerLanguage('bash', bash.default)
  hljs.registerLanguage('shell', bash.default)
  hljs.registerLanguage('yaml', yaml.default)
  hljs.registerLanguage('xml', xml.default)
  hljs.registerLanguage('html', xml.default)
  hljs.registerLanguage('markdown', markdownLang.default)
  hljs.registerLanguage('diff', diff.default)

  const md: MarkdownIt = new MarkdownItConstructor({
    html: false,
    linkify: true,
    breaks: true,
    highlight(code, lang) {
      const language = typeof lang === 'string' ? lang.split(/\s+/)[0].toLowerCase() : ''
      // 代码块高亮缓存：流式期间整条消息每 120ms 重解析一次，但已完成的代码块
      // 内容不变——按（语言+代码）缓存后，重解析只剩最后一个还在生长的块要真算，
      // 长回复的成本从二次方降回近线性。
      const key = `${language}\u0000${code}`
      const cached = highlightCache.get(key)
      if (cached !== undefined) return cached
      // 只返回**内容**：markdown-it 的 fence 规则自己会套上 <pre><code class="language-x">
      // （见 markdown-it/lib/renderer.mjs），这里再包一层 code 会产出嵌套的 <code>，
      // 切段时读到的 innerHTML 也就多带了一个元素。hljs / 转义的内容本身都已转义。
      let html: string
      if (language && hljs.getLanguage(language)) {
        try {
          html = hljs.highlight(code, { language }).value
        } catch {
          // 高亮失败回退到转义展示
          html = md.utils.escapeHtml(code)
        }
      } else {
        html = md.utils.escapeHtml(code)
      }
      // 字节预算：按实际常驻内存估算，高亮后的 HTML 膨胀也计入。
      const incoming = stringMemoryBytes(key) + stringMemoryBytes(html)
      if (incoming <= HIGHLIGHT_CACHE_BYTE_BUDGET) {
        if (highlightCache.size >= HIGHLIGHT_CACHE_LIMIT) evictOldestHighlight()
        while (highlightCacheBytes + incoming > HIGHLIGHT_CACHE_BYTE_BUDGET) {
          if (!evictOldestHighlight()) break
        }
        highlightCache.set(key, html)
        highlightCacheBytes += incoming
      }
      return html
    },
  })

  /**
   * linkify-it 的 URL 边界修正：`*` 是 RFC3986 合法子分隔符、CJK 字符在其
   * unicode 字符集内，于是 `**https://a/b**（release id …`（加粗 URL）与
   * `详见 https://a/b。`（中文紧跟 URL）会把尾随 `**`、全角标点乃至整段中文
   * 吞进链接（href 与显示文本都错）。这里把 linkify 产出的链接
   * （markup === 'linkify'，手写 `[text](url)` 不动）尾部这些字符裁掉，
   * 裁掉的部分还原成链接后的普通文本。
   *
   * ponytail: 判据是「第一个非 ASCII 字符处切断 + 尾随 `*` 裁掉」。中间含
   * 非 ASCII 的真链接（未编码的中文路径 URL）会被切断，其后段落还原成普通
   * 文本——比中文行文紧跟 URL 的频率低得多；真要支持时换成对 href 的
   * 域名/路径分段判定。仅裁尾部 `*`：URL 中部的 `*`（RFC3986 子分隔符）保留。
   */
  md.core.ruler.push('linkify_tail_trim', (state) => {
    for (const block of state.tokens) {
      const kids = block.type === 'inline' ? block.children : null
      if (!kids) continue
      for (let i = 0; i < kids.length; i++) {
        const open = kids[i]
        if (open.type !== 'link_open' || open.markup !== 'linkify') continue
        const text = kids[i + 1]
        if (!text || text.type !== 'text') continue
        let close = i + 2
        while (close < kids.length && kids[close].type !== 'link_close') close += 1
        if (close >= kids.length) continue

        const label = text.content
        let end = label.length
        for (let c = 0; c < label.length; c++) {
          if (label.charCodeAt(c) > 0x7e) {
            end = c
            break
          }
        }
        while (end > 0 && label[end - 1] === '*') end -= 1
        const tail = label.slice(end)
        if (!tail || !end) continue

        // href 是 label 过 normalizeLink 的产物，尾部对应同一段 tail；
        // 解码失败（异常 % 序列）就整段放弃，不留「显示对、打开错」的链接
        let keptHref: string
        try {
          const decoded = decodeURI(open.attrGet('href') ?? '')
          if (!decoded.endsWith(tail)) continue
          keptHref = decoded.slice(0, decoded.length - tail.length)
        } catch {
          continue
        }
        text.content = label.slice(0, end)
        open.attrSet('href', md.normalizeLink(keptHref))
        const restored = new state.Token('text', '', 0)
        restored.content = tail
        kids.splice(close + 1, 0, restored)
      }
    }
  })

  // 明确路径转可点击链接（点击后由消息组件交给系统文件管理器）。
  // 只作用于正文文本与行内代码 token：URL 已被 linkify 切成链接 token、
  // 围栏代码块走 fence 规则，都不会经过这里，正则也就不会碰高亮 HTML。
  md.renderer.rules.text = (tokens, idx) => linkifyPaths(tokens[idx].content)
  // 行内代码整段是路径时整体成链（名字带空格的路径才点得准，见 linkifyInlineCode）
  md.renderer.rules.code_inline = (tokens, idx) => `<code>${linkifyInlineCode(tokens[idx].content)}</code>`

  /**
   * `:::` 指令块（语法对齐 omp 的块：`:::name Title` 起一行，同样长度的冒号行收尾，
   * 内部照常是 Markdown；外层多用一个冒号即可嵌套，`::::tabs` 里放 `:::tab`）。
   * 模型只在桌面端自己注入的排版引导下才会写这些块——omp 在 rpc 模式下不提供。
   * 未闭合的块不匹配：流式输出到一半时按普通段落显示原文，收尾行到了自然成块。
   * 找收尾行时跳过围栏代码块，块里的日志片段若含 `:::` 行不会被误当成收尾。
   */
  md.block.ruler.before('fence', 'omp_directive_block', (state, startLine, endLine, silent) => {
    const open = /^(:{3,})\s*([A-Za-z][A-Za-z0-9-]*)(?:[ \t]+(.*?))?[ \t]*$/.exec(
      state.src.slice(state.bMarks[startLine]!, state.eMarks[startLine]!),
    )
    if (!open) return false
    if (silent) return true
    const markerLength = open[1]!.length
    let closeLine = -1
    let fence: { char: string; length: number } | null = null
    for (let line = startLine + 1; line < endLine && closeLine < 0; line++) {
      const text = state.src.slice(state.bMarks[line]!, state.eMarks[line]!)
      if (fence) {
        const closing = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(text)
        if (closing && closing[1]![0] === fence.char && closing[1]!.length >= fence.length) fence = null
        continue
      }
      const opening = /^\s{0,3}(`{3,}|~{3,})/.exec(text)
      if (opening) {
        fence = { char: opening[1]![0], length: opening[1]!.length }
        continue
      }
      const close = /^(:{3,})[ \t]*$/.exec(text)
      if (close && close[1]!.length === markerLength) closeLine = line
    }
    // 没有收尾行：交给段落规则按原文显示
    if (closeLine < 0) return false

    const kind = open[2]!.toLowerCase()
    const tag = kind === 'details' ? 'details' : 'div'
    const begin = state.push('directive_block_open', tag, 1)
    begin.block = true
    begin.markup = open[1]!
    begin.info = kind
    begin.map = [startLine, closeLine + 1]
    // 标题按行内 Markdown 解析（粗体、路径链接照常生效）；parse 把结果推进第 4 个参数，不返回
    const title = state.push('directive_block_title', '', 0)
    const titleTokens: Token[] = []
    title.content = open[3] ?? ''
    if (open[3]) state.md.inline.parse(open[3], state.md, state.env, titleTokens)
    title.children = titleTokens
    state.md.block.tokenize(state, startLine + 1, closeLine)
    state.line = closeLine + 1
    state.push('directive_block_close', tag, -1).block = true
    return true
  }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] })
  // 标题已经并入开启标签的输出，这个 token 自己不产出 HTML
  md.renderer.rules.directive_block_title = () => ''
  md.renderer.rules.directive_block_open = (tokens, idx, options, env, self) => {
    const kind = tokens[idx]!.info
    const titleToken = tokens[idx + 1]
    const title = titleToken?.type === 'directive_block_title' && titleToken.children?.length
      ? self.renderInline(titleToken.children, options, env)
      : ''
    if (tokens[idx]!.tag === 'details') {
      // 没写标题就没有可点的摘要，默认展开，否则内容根本看不到
      return `<details class="md-block md-block--details"${title ? '' : ' open'}>${title ? `<summary>${title}</summary>` : ''}`
    }
    return `<div class="md-block md-block--${kind}">${title ? `<div class="md-block__title">${title}</div>` : ''}`
  }

  const purify = domPurifyModule.default
  // 盘符绝对路径的本地图片（`F:/tmp/a.png`）必须原样通过净化：地址白名单只认协议与
  // 相对地址，`F:` 会被当成未知协议而整个删掉 src，消息里只剩替代文字的破图。
  // 单字母盘符不可能是可执行协议，所以对且仅对这一个属性跳过地址检查。
  purify.addHook('uponSanitizeAttribute', (node, hookEvent) => {
    if (
      node instanceof HTMLImageElement
      && hookEvent.attrName === 'src'
      && /^[a-z]:(?:[\\/]|%5c)/i.test(hookEvent.attrValue.trim())
    ) {
      hookEvent.forceKeepAttr = true
    }
  })
  // AI 输出中的链接统一新窗口打开：webview 内同窗导航会把整个应用替换掉
  purify.addHook('afterSanitizeAttributes', (node) => {
    if (node instanceof HTMLAnchorElement && node.getAttribute('href')) {
      node.setAttribute('target', '_blank')
      node.setAttribute('rel', 'noopener noreferrer')
    }
  })
  return (text: string) => purify.sanitize(md.render(text))
}

/** 代码块高亮缓存（见 highlight 回调注释）：键 = 语言 + NUL + 代码原文 */
const HIGHLIGHT_CACHE_LIMIT = 400
/**
 * 高亮缓存的字节预算（键 + 值合计）。
 *
 * 只限条数不够：一条 50KB 的代码块，高亮后的 HTML 轻易到几百 KB，400 条就能
 * 堆到百 MB——这是 2026-11-25 主窗口 renderer V8 OOM（堆 2406MB）的贡献项之一。
 */
const HIGHLIGHT_CACHE_BYTE_BUDGET = 32 * 1024 * 1024
const highlightCache = new Map<string, string>()
/** 当前已缓存的字节数（键 + 值）；增量维护，淘汰时减去 */
let highlightCacheBytes = 0

/** 淘汰最旧的一条高亮缓存（返回是否真的删掉了） */
function evictOldestHighlight(): boolean {
  const oldest = highlightCache.keys().next().value
  if (oldest === undefined) return false
  highlightCacheBytes -= stringMemoryBytes(oldest) + stringMemoryBytes(highlightCache.get(oldest) ?? '')
  highlightCache.delete(oldest)
  return true
}

/**
 * 渲染结果缓存：同一条文本重复渲染时直接复用。
 * 命中场景：切会话/切页回来（keep-alive 重建 MessageMarkdown）、窗口重排、
 * 同一消息的多次重渲染。流式期间文本每次都在变，命中不了，所以按容量淘汰，
 * 避免长会话把历史正文全留在内存里。
 *
 * 容量按**字符数**而不是条数：键就是正文本身，流式期间每 120ms 换一轮键，
 * 120 条上限下驻留的可能是 120 段接近完整长度的消息（几十 MB），
 * 而且会把真正该复用的历史条目挤掉。按总字符封顶才能真正兜住峰值内存。
 */
const CACHE_MEMORY_BUDGET = 8 * 1024 * 1024
const cache = new Map<string, MarkdownSegment[]>()
/** 当前已缓存的总内存估算（键 + 切段 HTML/代码，增量维护） */
let cacheBytes = 0

function segmentsMemoryBytes(segments: readonly MarkdownSegment[]): number {
  let total = 0
  for (const segment of segments) {
    if (segment.kind === 'code') {
      total += stringMemoryBytes(segment.language) + stringMemoryBytes(segment.label) + stringMemoryBytes(segment.dot)
      total += stringMemoryBytes(segment.code) + stringMemoryBytes(segment.highlighted)
    } else {
      total += stringMemoryBytes(segment.html)
    }
  }
  return total
}

/** 淘汰最旧的条目直到腾出 `incoming` 字节空间；整条超预算的直接不入缓存 */
function evictFor(incoming: number): void {
  if (incoming > CACHE_MEMORY_BUDGET) return
  while (cacheBytes + incoming > CACHE_MEMORY_BUDGET && cache.size > 0) {
    // Map 保持插入序：先删最早的一条（够用即可，无需精确 LRU）
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cacheBytes -= stringMemoryBytes(oldest) + segmentsMemoryBytes(cache.get(oldest) ?? [])
    cache.delete(oldest)
  }
}

/** 会话关闭 / 内存压力时释放全局渲染缓存。 */
export function clearMarkdownCaches(): void {
  cache.clear()
  cacheBytes = 0
  highlightCache.clear()
  highlightCacheBytes = 0
}

/** 每 tick 都要用，提到模块级免得反复分配 */
const utf8Encoder = new TextEncoder()

/**
 * 代码块折叠阈值。
 *
 * 12 行 / 3000 字节（此前 24 行 / 4000，与工具长输出同口径）。两者不该一样：
 * 工具超长输出有落盘兜底、界面上只留一个文件路径，展开与否无痛；
 * 正文代码块没有任何兜底，展开就是几十屏内容糊在消息流里、
 * 把这一轮的回答整体顶出视野。折叠得比工具更早。
 * 用户仍可随时手动展开。
 */
const FOLD_CODE_LINES = 12
const FOLD_CODE_BYTES = 3000

/** 语言展示名：只覆盖 highlight.js 实际注册的那几种，其余回落到原始 token */
const LANGUAGE_LABELS: Record<string, string> = {
  ts: 'TypeScript',
  tsx: 'TSX',
  js: 'JavaScript',
  jsx: 'JSX',
  py: 'Python',
  sh: 'Shell',
  bash: 'Shell',
  zsh: 'Shell',
  yml: 'YAML',
  yaml: 'YAML',
  html: 'HTML',
  xml: 'XML',
  md: 'Markdown',
  json: 'JSON',
  toml: 'TOML',
  sql: 'SQL',
  css: 'CSS',
  rs: 'Rust',
  go: 'Go',
  java: 'Java',
  c: 'C',
  cpp: 'C++',
  rb: 'Ruby',
  php: 'PHP',
}

/** 标题栏语言色点：按语言族取色，未命中走中性灰 */
const LANGUAGE_DOTS: Record<string, string> = {
  ts: 'blue', tsx: 'blue', js: 'yellow', jsx: 'yellow',
  py: 'green', rb: 'red', go: 'cyan', rs: 'orange',
  java: 'orange', c: 'purple', cpp: 'purple', php: 'purple',
  json: 'yellow', html: 'orange', xml: 'orange', css: 'blue',
  sh: 'green', bash: 'green', zsh: 'green', yml: 'purple', yaml: 'purple',
}

/** 从 markdown-it 产出的 `language-xxx` 类名里取语言标签（只吃安全字符） */
function codeBlockLanguage(pre: Element): string {
  const className = pre.querySelector('code')?.getAttribute('class') ?? ''
  return /language-([\w+#-]+)/.exec(className)?.[1]?.toLowerCase() ?? ''
}

/** 展示名：命中别名表就用友好名，否则原样显示语言 token */
function codeLanguageLabel(language: string): string {
  return LANGUAGE_LABELS[language] ?? language.toUpperCase()
}

/** 色点归属：语言族 key，组件按此上色 */
function codeLanguageDot(language: string): string {
  return LANGUAGE_DOTS[language] ?? 'plain'
}

/**
 * 可见行数：markdown-it 的 fence 规则保证内容以换行结尾，那一个换行不占一行。
 * 多数回该 1 会让行号槽尾部挂一个没有对应文本的编号、标题栏行数多报 1，
 * 还会让实际 24 行的块在第 23 行就被判折叠。
 */
function countVisibleLines(code: string): number {
  if (!code) return 0
  const count = code.split(/\r\n|\r|\n/).length
  return /\n$/.test(code) ? count - 1 : count
}

/** 一段代码块（供 MarkdownCodeBlock 渲染成编辑器式外壳） */
export interface CodeSegment {
  kind: 'code'
  /** 原始语言 token（`ts` / `python` / 空串），同时用于 hljs 类名 */
  language: string
  /** 标题栏展示名 */
  label: string
  /** 标题栏语言色点归属 */
  dot: string
  /** 原始代码（复制用） */
  code: string
  /** 行数（空代码块为 0） */
  lines: number
  /** UTF-8 字节数 */
  bytes: number
  /** 是否默认收起（超折叠阈值） */
  folded: boolean
  /** 已高亮的 `<code>` 内容 HTML */
  highlighted: string
}

/** 一段普通正文（散文 / 表格 / 列表 / 引用…） */
export interface HtmlSegment {
  kind: 'html'
  html: string
}

/** 段对象进缓存后全仓共享，只读；任何写路径都会静默污染所有命中同文本的消息 */
export type MarkdownSegment = Readonly<HtmlSegment> | Readonly<CodeSegment>

/**
 * 这一段代码块是不是可直接渲染的 SVG 图表。
 *
 * 只认围栏代码块（`markdown-it` 配了 `html:false`，正文里的裸 `<svg>` 本来
 * 就被转义成文本，不存在第二个入口）。语言标 `svg` 无条件认；模型常把 SVG
 * 标成 `xml` / `html` 或干脆不标语言，这时要求代码以 `<svg` 开头——普通的
 * XML/HTML 示例不会被误当成图表。
 */
export function isSvgChartSegment(segment: MarkdownSegment): segment is CodeSegment {
  if (segment.kind !== 'code') return false
  if (segment.language === 'svg') return true
  if (segment.language !== '' && segment.language !== 'xml' && segment.language !== 'html') return false
  return /^\s*<svg[\s>]/i.test(segment.code)
}

/**
 * 文本节点重新序列化回 HTML。
 *
 * 只用于**文本节点内容**这一个上下文（段内直接子节点），那里引号不需要转义；
 * 不要挪去属性值上下文用。与浏览器 innerHTML 的转义口径一致，U+00A0 这里保留
 * 字面量而不是编成 `&nbsp;`，回解析结果相同。
 */
function escapeHtmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * 把净化后的 HTML 切成「正文段 / 代码块段」交替的序列。
 *
 * 代码块此前只在超长时套一层 `<details>`，短块是个裸深色方块——正文里两种
 * 观感割裂。切成段之后由 MarkdownCodeBlock 统一渲染成编辑器式外壳（标题栏 +
 * 行号槽 + 复制/换行），长短块观感一致，折叠也变成外壳自己的状态而非 DOM 技巧。
 *
 * 入参**必须**是已净化的 HTML：本函数只重新序列化，不做任何净化，而产物会直接
 * 进 v-html。唯一生产调用方是 renderMarkdown，内部先过 DOMPurify。
 *
 * 只取**顶层** `<pre>`：列表项 / 引用里的缩进代码块仍留在正文段中，按正文样式
 * 呈现（markdown-it 的围栏代码块默认在顶层，命中不到是极少数情况）。
 */
export function splitMarkdown(html: string): MarkdownSegment[] {
  if (!html.includes('<pre')) return [{ kind: 'html', html }]
  const host = document.createElement('div')
  host.innerHTML = html

  const segments: MarkdownSegment[] = []
  let buffer = ''

  const flush = (): void => {
    // 块级元素之间的空白文本节点不产生任何渲染效果，丢掉免得空段变空 div
    if (!buffer.trim()) {
      buffer = ''
      return
    }
    segments.push({ kind: 'html', html: buffer })
    buffer = ''
  }

  for (const node of Array.from(host.childNodes)) {
    if (node instanceof HTMLPreElement) {
      const codeEl = node.querySelector('code')
      const code = codeEl?.textContent ?? node.textContent ?? ''
      const lines = countVisibleLines(code)
      const bytes = utf8Encoder.encode(code).byteLength
      flush()
      const language = codeBlockLanguage(node)
      segments.push({
        kind: 'code',
        language,
        label: codeLanguageLabel(language),
        dot: codeLanguageDot(language),
        code,
        lines,
        bytes,
        folded: lines > FOLD_CODE_LINES || bytes > FOLD_CODE_BYTES,
        highlighted: codeEl?.innerHTML ?? '',
      })
      continue
    }
    // 元素走浏览器自己的序列化（属性值转义完备）；其余（文本/注释）按文本转义
    buffer += node instanceof HTMLElement ? node.outerHTML : escapeHtmlText(node.textContent ?? '')
  }
  flush()
  return segments
}

export async function renderMarkdown(text: string): Promise<MarkdownSegment[]> {
  const cached = cache.get(text)
  if (cached !== undefined) return cached
  if (!renderer) {
    // 加载失败时重置缓存允许下次重试：否则一次离线首启会让 rejected promise
    // 永久固化，此后所有消息渲染全部失败
    rendering = rendering ?? loadRenderer().catch((error) => {
      rendering = null
      throw error
    })
    renderer = await rendering
  }
  // 切段结果进缓存：流式期间每 120ms 重渲染一次，重复解析整段 DOM 太贵。
  const segments = splitMarkdown(renderer(text))
  const incoming = stringMemoryBytes(text) + segmentsMemoryBytes(segments)
  evictFor(incoming)
  // 整条正文本身就超过预算（大到不值得缓存），直接返回不入缓存
  if (incoming <= CACHE_MEMORY_BUDGET) {
    cache.set(text, segments)
    cacheBytes += incoming
  }
  return segments
}
