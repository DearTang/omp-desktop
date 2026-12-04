/**
 * 「这个 MCP 与引擎内建 browser 能力重叠吗」。
 *
 * 判定口径 = omp 自己的 `isBrowserMCPServer`（`src/mcp/config.ts`）**加上**
 * 它漏掉的那一个（chrome-devtools）。
 *
 * ## 为什么需要它
 *
 * omp 自带 browser 能力（`browser.enabled` 默认开，走 eval 的 Puppeteer prelude），
 * 而且它是**每项目一个共享浏览器**：`src/tools/browser/shared-daemon.ts` 写明
 * 「one broker-supervised Chrome per project directory — sessions and subagents
 * each open their own tabs in it」。
 *
 * 引擎本来会在「内建 browser 可用」时把浏览器类 MCP 直接过滤掉
 * （`filterBrowserMCPServers`），但那份名单只覆盖 puppeteer / playwright /
 * browserbase / browser-tools / browser-use 与几个包名正则——**chrome-devtools
 * 不在其中**。于是本机同时跑着两套浏览器能力：
 *
 * - 内建 browser：per-project 共享，会话与子智能体在同一浏览器里各开标签；
 * - 本机旧协议 chrome-devtools MCP：每个会话各起一份 stdio server，并各自拉起
 *   独立 Chrome，多开会话会重复占用内存。
 *
 * 确认 `browser.enabled=true` 时，桌面端默认集排除这里的重叠项，避免重复启动；
 * 无法确认浏览器可用性时不排除，用户仍可在单会话临时启用。引擎那份名单在上游，
 * 本仓库不改；这里只识别重叠，不改用户的 mcp.json。
 *
 * 上游较新 chrome-devtools 版本提供 `idleTimeout` 等参数，但桌面端当前未强制配置，
 * 本机旧协议版本的 `--help` 也没有该参数；不要假定 MCP 会按统一空闲策略回收进程。
 */

/**
 * 引擎自己认的浏览器类 MCP 服务器名（小写精确匹配）。
 *
 * 这是 omp `BROWSER_MCP_NAMES` 的原样抄写（`src/mcp/config.ts`）——引擎在
 * 「内建 browser 可用」时按这份名单把浏览器 MCP 过滤掉。
 */
const ENGINE_BROWSER_MCP_NAMES: Record<string, true> = {
  puppeteer: true,
  playwright: true,
  browserbase: true,
  'browser-tools': true,
  'browser-use': true,
  browser: true,
}

/**
 * 引擎名单**漏掉**、但功能上同样是浏览器自动化的服务器。
 *
 * chrome-devtools-mcp 提供的是 Chrome DevTools Protocol 一套（click / snapshot /
 * performance / network），与内建 browser 的 Puppeteer 能力重叠；引擎的名单没收录
 * 它，于是 `filterBrowserMCPServers` 不会把它过滤掉——两套浏览器在同一台机器上
 * 并存，各自拉自己的 Chrome。本仓库不能改引擎的名单，只能把这件事告诉用户。
 */
const EXTRA_BROWSER_MCP_NAMES: Record<string, true> = {
  'chrome-devtools': true,
}

/** 引擎认定的浏览器类 MCP 包名（对 command / args 匹配）。 */
const BROWSER_MCP_PKG_PATTERN =
  /@modelcontextprotocol\/server-puppeteer|@playwright\/mcp|@browserbasehq\/mcp-server-browserbase|@agentdeskai\/browser-tools-mcp|@agent-infra\/mcp-server-browser|puppeteer-mcp|playwright-mcp|pptr-mcp|browser-use-mcp|mcp-browser-use/i

/** 漏网服务器的包名（同样是对 command / args 匹配）。 */
const EXTRA_BROWSER_MCP_PKG_PATTERN = /chrome-devtools-mcp/i

/** 面板条目里够判定的字段（与 `McpServerEntry` 同名）。 */
export interface McpBrowserOverlapInput {
  name: string
  command?: string
  args?: string[]
}

/**
 * 该 MCP 是否与内建 browser 能力重叠。
 *
 * 口径与引擎一致：先看服务器名，再看启动命令/参数里的包名。
 * 引擎额外还认「托管 URL」（browserbase.com / browser-use.com），本仓库的条目
 * 结构里没有 url 字段参与判定，故不覆盖该分支。
 */
export function overlapsBuiltinBrowser(entry: McpBrowserOverlapInput): boolean {
  const name = entry.name.toLowerCase()
  if (ENGINE_BROWSER_MCP_NAMES[name] === true || EXTRA_BROWSER_MCP_NAMES[name] === true) return true
  if (entry.command && (BROWSER_MCP_PKG_PATTERN.test(entry.command) || EXTRA_BROWSER_MCP_PKG_PATTERN.test(entry.command))) {
    return true
  }
  if (entry.args?.some((arg) => BROWSER_MCP_PKG_PATTERN.test(arg) || EXTRA_BROWSER_MCP_PKG_PATTERN.test(arg))) {
    return true
  }
  return false
}
