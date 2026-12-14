import { readFile, readdir, stat } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const distDir = new URL('../dist/', import.meta.url)
const indexHtml = await readFile(new URL('index.html', distDir), 'utf8')
const assetPaths = [...indexHtml.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map((match) => match[1])
const uniqueAssets = [...new Set(assetPaths)]

async function gzipSize(relativePath) {
  const content = await readFile(new URL(relativePath.replace(/^\//, ''), distDir))
  return gzipSync(content).byteLength
}

const entryGzip = (await Promise.all(uniqueAssets.map(gzipSize))).reduce((sum, size) => sum + size, 0)
const files = await readdir(new URL('assets/', distDir))
// ECharts 相关 chunk（主库 echarts-*.js、地理数据 echarts-geo-*.js、薄封装 ECharts-*.js）
// 按「合计」计量：rolldown 会在这些 chunk 之间搬运模块（某次改动后 geo 就被并进了主库，
// 主库 +15.6KB / geo −15.6KB，总量不变），取单个最大值会因此误报超预算；
// 合计只随真实体积变化，换个分法也不会翻车。
const echartsCandidates = files.filter((file) => /^echarts-.*\.js$/i.test(file))
const echartsGzip = (
  await Promise.all(echartsCandidates.map((file) => gzipSize(`assets/${file}`)))
).reduce((sum, size) => sum + size, 0)
const oversized = []
for (const file of files.filter((name) => name.endsWith('.js'))) {
  const info = await stat(join(fileURLToPath(new URL('assets/', distDir)), file))
  if (info.size > 600_000) oversized.push(`${file} (${info.size} B)`)
}

const mockChunks = files.filter((name) => /^mock-.*\.js$/i.test(name))
const leakedMaps = files.filter((name) => name.endsWith('.map'))

const metadata = JSON.parse(await readFile(new URL('version.json', distDir), 'utf8'))
const validMetadata = ['buildId', 'semver', 'buildTime'].every((key) => typeof metadata[key] === 'string' && metadata[key])

const limits = {
  // v0.2.1：新增收缩菜单 tooltip（可访问性）与全局背景设置后约 93.3KB；
  // 旧值 91_000 仅剩 194B 余量，任何补丁升级都会误报，故放宽到 96KB。
  // v0.11.0：统一界面案例（unified-ui）新增设置页/更新中心/媒体页及其
  // cases.unified.* 双语文案进入入口 chunk（约 +5KB），实测 98.6KB，放宽到 104KB。
  // ompDesktop 改版：入口壳层由 AppShell 换为 ZCode 式 WorkbenchShell
  // （侧栏任务列表/搜索/Agent 管理入口），实测 105.6KB，放宽到 108KB。
  // Agent 能力条目页改版：omp.* 双语新增约 90 键（子智能体/MCP/技能/扩展
  // 页文案随语言包进入口 chunk），实测 108.8KB，放宽到 110KB。
  // v0.14.0：会话工作台新增上下文容量面板（omp.* 双语 17 键，约 0.45KB），
  // 叠加项目类型/回收站文案后实测 111.1KB，放宽到 112KB。
  // omp 安装/更新检查：omp.* 新增 36 键（安装状态、渠道、安装/更新引导），
  // 中英两套语言包同在入口 chunk，实测 112.4KB，放宽到 114KB。
  // omp 静默更新 + 项目名展示：omp.* 再增 19 键（立即更新/更新结果提示/选择项目），
  // 实测 113.7KB 仅剩 321B 余量，放宽到 116KB。
  // OMP 配置面板：把 ~/.omp/agent/config.yml 常用设置搬进设置中心，
  // omp.* 再增 59 键（模型角色/界面/行为/搜索 Provider 标签，中英各一套），
  // 实测 116.2KB，放宽到 118KB。
  // 输入区增强：待提交队列 / 图片粘贴 / 快捷键说明 / 斜杠命令来源分组，
  // omp.* 再增 35 键（中英各一套），实测 119.6KB，放宽到 120KB。
  // 斜杠命令二级提示：/mcp 子命令清单 + 中文用法（omp.* 双语 42 键），
  // 实测 120.6KB，放宽到 122KB。
  // 二级提示扩展：memory/session/fast 三组用法（omp.* 双语 24 键）+ 技能命令兜底，
  // 实测 122.0KB，放宽到 124KB。
  // myui 切包消费（v0.16.0）：MyUI 改为 Gitee git 依赖，dist 为单文件 ESM（无 src），
  // 摇树失效——全量组件 + 52 个 EP 组件及其样式进入初始依赖图，
  // 入口实测 356.7KB，放宽到 360KB。待 myui 产物支持按模块摇树
  // （preserveModules 或 files 带 src）后应回落到 ~130KB 并收回此放宽。
  // 终端美化：terminalThemes 预设与 useTerminalAppearance 进初始依赖图，
  // 叠加 omp.* 双语新增 ~45 键（终端面板 + compact 用法 + 快捷操作），
  // 实测 364.1KB，放宽到 370KB（同随 myui 摇树修复一并收回）。
  // myui/styles 组件库 CSS 引入（.my-icon/.my-result-state 等样式缺失修复，
  // 缺失时空态 SVG 图标会被拉伸成巨幅图形）+ omp.* 双语新增 ~40 键
  // （工具调用动词文案/侧栏置顶折叠），实测 371.6KB，放宽到 376KB。
  // 设置页排版重构（左侧分组菜单 + 页标题）与任务面板/二级命令/会话状态等
  // 累积文案（omp.* 双语再加 ~120 键，随语言包进入初始依赖图），
  // 实测 391.4KB，放宽到 396KB（仍受 myui 单文件产物无法摇树影响）。
  // 插件管理 + 能力资源按类型拆分：新增插件面板（已安装/市场）与
  // 「斜杠命令」「钩子」「工具」三个面板，omp.* 双语净增约 112 键
  // （含移除的「扩展」面板 12 键），实测 396.5KB，放宽到 400KB
  // （面板本身走路由懒加载，增量全在入口的两套语言包）。
  // 使用统计面板重做（时间范围 / Token 活动热力图 / 分模型·供应商·项目用量）：
  // 面板、热力图、环形图均走路由懒加载，入口只多出 omp.* 双语 53 键（≈1.4KB）；
  // 实测入口 427.5KB，超支主体为既有未发布改动的叠加——入口大头是 myui 单文件
  // 产物无条件拉进的 EP 组件（gzip：button 34.1 / date-picker 29.6 / runtime-core
  // 27.1 / tag 19.7 / message 11.9 / select 10.7 / slider 9.2 KB），
  // 故放宽到 430KB；待 myui 产物支持按模块摇树后应回落到 ~300KB 并收回此处放宽。
  // 桌宠窗口（petdex 像素桌宠）：本体走路由懒加载 + 独立资源，入口只多出
  // 设置开关文案、路由项与状态桥接线（omp.* 双语 ~5 键 + 少量代码），
  // 实测 430.1KB 超支 108B，放宽到 432KB（同样受 myui 摇树问题牵制）。
  entryGzip: 432_000,
  // 口径改为「echarts-* 合计」后实测 230.4KB
  // （主库 194.6 + 地理数据 34.8 + 薄封装 1.0；旧口径取单块最大值 188.9KB）
  echartsGzip: 232_000,
}

console.log(`entry gzip: ${entryGzip} B / ${limits.entryGzip} B`)
console.log(`ECharts gzip: ${echartsGzip} B / ${limits.echartsGzip} B`)

if (!validMetadata) throw new Error('dist/version.json 字段不完整')
if (entryGzip > limits.entryGzip) throw new Error(`入口资源超预算：${entryGzip} B`)
if (echartsGzip > limits.echartsGzip) throw new Error(`ECharts 超预算：${echartsGzip} B`)
if (oversized.length) throw new Error(`存在超过 600 KB 的 JS chunk：${oversized.join(', ')}`)
// mock 只服务 pnpm dev 的浏览器预览。bridge.ts 的 loadMock 用 import.meta.env.DEV
// 做编译期守卫，生产构建应当把它整块摇掉；chunk 一旦重新出现，说明守卫失效。
if (leakedMaps.length) {
  throw new Error(`dist/assets 中残留未归档的 SourceMap 文件：${leakedMaps.slice(0, 5).join(', ')}`)
}
if (mockChunks.length) {
  throw new Error(
    `浏览器预览用的 mock 被打进了生产产物：${mockChunks.join(', ')}。` +
      '请检查 bridge.ts 的 loadMock 是否仍用 import.meta.env.DEV 做编译期守卫。',
  )
}
