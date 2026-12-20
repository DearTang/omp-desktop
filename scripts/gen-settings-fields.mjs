/**
 * 生成设置页字段元数据表：src/config/settings-fields.json
 *
 * 输入：Vue 设置页源码（src/views/settings/**）的字段行与分区标签。
 * 输出：字段元数据表（域 → 子页 → 字段），供字段级搜索与 GPUI 版迁移共用。
 *
 * 用法：node scripts/gen-settings-fields.mjs
 *      node scripts/gen-settings-fields.mjs --check   只校验是否与源码同步（CI 用）
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SETTINGS_DIR = join(ROOT, 'src/views/settings')
const OUT_FILE = join(ROOT, 'src/config/settings-fields.json')

/* ---------- 读取语言包 ---------- */

function loadDict(file) {
  const raw = readFileSync(file, 'utf8')
  const body = raw.replace(/export default/, 'return')
  return new Function(body)()
}

const zh = loadDict(join(ROOT, 'src/languages/modules/zh.ts'))
const en = loadDict(join(ROOT, 'src/languages/modules/en.ts'))

function lookup(dict, key) {
  if (!key) return undefined
  let node = dict
  for (const part of key.split('.')) {
    if (node == null) return undefined
    node = node[part]
  }
  return typeof node === 'string' ? node : undefined
}

/* ---------- 抽取源码里的字段行与分区标签 ---------- */

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (name.endsWith('.vue')) out.push(p)
  }
  return out
}

function rel(file) {
  return file.replace(/\\/g, '/').replace(`${ROOT.replace(/\\/g, '/')}/`, '')
}

const sourceRows = []
/** 面板型条目：label 渲染在面板标题（cap-title / block-title / plugin-title / :title）里 */
const sourceAnchors = new Map()

function addAnchor(key, file, line) {
  const list = sourceAnchors.get(key) ?? []
  list.push({ file, line })
  sourceAnchors.set(key, list)
}

for (const file of walk(SETTINGS_DIR).sort()) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    // 面板标题（cap-title / plugin-title / :title / aria-label）
    const anchor = line.match(/class="(?:cap-title|plugin-title)"[^>]*>\s*\{\{ t\('([^']+)'/)
      ?? line.match(/^\s*:title="t\('([^']+)'/)
      ?? line.match(/^\s*label:\s*t\('([^']+)'\)/)
    if (anchor) addAnchor(anchor[1], rel(file), i + 1)
    if (!line.includes('class="field-label"')) continue
    const labelMatch = line.match(/class="field-label"[^>]*>([\s\S]*)$/)
    const labelRaw = (labelMatch?.[1] ?? '').trim()
    let keyMatch = labelRaw.match(/t\('([^']+)'/)
    // 标签文本常写在下一行（多行模板），向前找 3 行
    if (!keyMatch) {
      for (let j = i + 1; j < Math.min(i + 4, lines.length); j += 1) {
        const m = lines[j].match(/t\('([^']+)'/)
        if (m) {
          keyMatch = m
          break
        }
      }
    }
    if (!keyMatch) continue
    let descKey = null
    for (let j = i + 1; j < Math.min(i + 12, lines.length); j += 1) {
      const h = lines[j].match(/class="field-hint">\{\{ t\('([^']+)'/)
      if (h) {
        descKey = h[1]
        break
      }
    }
    let control = null
    for (let j = i + 1; j < Math.min(i + 12, lines.length); j += 1) {
      if (control === null) {
        const c = lines[j].match(/<My(Toggle|Select|Input|Slider|NumberField|Combobox|TextArea|Button|RadioGroup|Segmented|ColorField|TagInput)\b/)
        if (c) control = c[1]
      }
    }
    sourceRows.push({ key: keyMatch[1], file: rel(file), line: i + 1, descKey, control })
    addAnchor(keyMatch[1], rel(file), i + 1)
  }
}

/* ---------- 域与子页定义 ---------- */

const DOMAINS = [
  { id: 'general', labelKey: 'omp.settingsDomainGeneral', icon: 'Setting' },
  { id: 'appearance', labelKey: 'omp.settingsDomainAppearance', icon: 'Brush' },
  { id: 'model', labelKey: 'omp.settingsDomainModel', icon: 'Cpu' },
  { id: 'extensions', labelKey: 'omp.settingsDomainExtensions', icon: 'Grid' },
  { id: 'workspace', labelKey: 'omp.settingsDomainWorkspace', icon: 'Collection' },
  { id: 'data', labelKey: 'omp.settingsDomainData', icon: 'DataLine' },
]

const PAGES = [
  { id: 'general.language', domain: 'general', labelKey: 'omp.pageLanguage', icon: 'FolderOpened' },
  { id: 'general.startup', domain: 'general', labelKey: 'omp.pageStartup', icon: 'FolderOpened' },
  { id: 'general.runtime', domain: 'general', labelKey: 'omp.pageRuntime', icon: 'FolderOpened' },
  { id: 'general.network', domain: 'general', labelKey: 'omp.pageNetwork', icon: 'FolderOpened' },
  { id: 'general.notifications', domain: 'general', labelKey: 'omp.pageNotifications', icon: 'FolderOpened' },
  { id: 'general.shortcuts', domain: 'general', labelKey: 'omp.settingsShortcuts', icon: 'Menu' },
  { id: 'general.privacy', domain: 'general', labelKey: 'omp.pagePrivacy', icon: 'FolderOpened' },
  { id: 'general.diagnostics', domain: 'general', labelKey: 'omp.pageDiagnostics', icon: 'FolderOpened' },

  { id: 'appearance.theme', domain: 'appearance', labelKey: 'omp.pageTheme', icon: 'Brush' },
  { id: 'appearance.typography', domain: 'appearance', labelKey: 'omp.pageTypography', icon: 'Brush' },
  { id: 'appearance.layout', domain: 'appearance', labelKey: 'omp.pageLayout', icon: 'Brush' },
  { id: 'appearance.window', domain: 'appearance', labelKey: 'omp.pageWindow', icon: 'Brush' },
  { id: 'appearance.floating', domain: 'appearance', labelKey: 'omp.pageFloating', icon: 'Brush' },

  { id: 'model.providers', domain: 'model', labelKey: 'omp.pageProviders', icon: 'Cpu' },
  { id: 'model.defaults', domain: 'model', labelKey: 'omp.pageModelDefaults', icon: 'Cpu' },
  { id: 'model.reliability', domain: 'model', labelKey: 'omp.pageReliability', icon: 'Cpu' },
  { id: 'model.context', domain: 'model', labelKey: 'omp.pageContext', icon: 'Cpu' },
  { id: 'model.prompts', domain: 'model', labelKey: 'omp.pagePrompts', icon: 'Cpu' },
  { id: 'model.compaction', domain: 'model', labelKey: 'omp.pageCompaction', icon: 'Cpu' },

  { id: 'extensions.mcp', domain: 'extensions', labelKey: 'omp.settingsMcp', icon: 'Connection' },
  { id: 'extensions.skills', domain: 'extensions', labelKey: 'omp.settingsSkills', icon: 'Collection' },
  { id: 'extensions.plugins', domain: 'extensions', labelKey: 'omp.settingsPlugins', icon: 'Grid' },
  { id: 'extensions.commands', domain: 'extensions', labelKey: 'omp.pageCommands', icon: 'Tickets' },
  { id: 'extensions.tools', domain: 'extensions', labelKey: 'omp.settingsTools', icon: 'Tools' },
  { id: 'extensions.subagents', domain: 'extensions', labelKey: 'omp.settingsSubagents', icon: 'Ai' },

  { id: 'workspace.projects', domain: 'workspace', labelKey: 'omp.settingsProjects', icon: 'Collection' },
  { id: 'workspace.terminal', domain: 'workspace', labelKey: 'omp.settingsTerminal', icon: 'Terminal' },
  { id: 'workspace.remoteDev', domain: 'workspace', labelKey: 'omp.remoteDev.title', icon: 'Monitor' },
  { id: 'workspace.ompConfig', domain: 'workspace', labelKey: 'omp.settingsOmpConfig', icon: 'Setting' },
  { id: 'workspace.remoteAccess', domain: 'workspace', labelKey: 'omp.settingsRemote', icon: 'Iphone' },

  { id: 'data.usage', domain: 'data', labelKey: 'omp.settingsUsage', icon: 'DataLine' },
  { id: 'data.recycle', domain: 'data', labelKey: 'omp.pageRecycle', icon: 'TrashRecycle' },
  { id: 'data.configDir', domain: 'data', labelKey: 'omp.configDirTitle', icon: 'FolderOpened' },
  { id: 'data.appControl', domain: 'data', labelKey: 'omp.settingsAppControl', icon: 'Setting' },
  { id: 'data.about', domain: 'data', labelKey: 'omp.settingsAbout', icon: 'Document' },
]

/* ---------- 页内区块的中文名 ----------
 * group 存的是稳定 id；这里给每个 group 一个中文名，供页内小节标题与搜索路径使用。
 */
const GROUP_LABELS = {
  language: '语言', startup: '启动', sessions: '会话', ask: '提问', collaboration: '跨会话协作',
  limits: '上限', proxy: '网络代理', notice: '提醒', keys: '快捷键', telemetry: '使用统计',
  log: '日志', gc: '清理', theme: '主题', typography: '字体与透明度', layout: '布局',
  usage: '用量', material: '窗口材质', background: '背景', floatBall: '悬浮球', pet: '桌宠',
  provider: '供应商', quota: '配额', defaults: '默认值', retry: '自动重试', fallback: '降级链',
  switch: '自动切换', memory: '记忆', files: '上下文文件', prompts: '提示词', personas: '人格',
  compaction: '压缩', servers: 'MCP 服务器', skills: '技能', plugins: '插件', commands: '斜杠命令',
  hooks: '钩子', tools: '工具', subagents: '子智能体', projects: '项目', font: '字体',
  cursor: '光标', behavior: '行为', hosts: '远程主机', editor: '主机信息', file: '配置文件',
  approval: '工具审批', update: '更新', tasks: '子智能体', relay: '远程服务', sync: '同步',
  overview: '总览', recycle: '回收站', configDir: '配置目录', control: '接口开关', state: '运行状态',
  about: '关于',
}

/* ---------- 字段归属表 ----------
 * 每行：[page, group, labelKey, id, keywords, storage, dualSource?, descKey?, kind?]
 * labelKey 是设置项在 i18n 里的稳定标识；id 是新架构下的稳定字段 id。
 * kind 默认 'field'（表单字段，label 渲染在 field-label 里）；
 * kind='panel' 表示该条锚定的是整个面板，label 渲染在面板标题（如 cap-title）里。
 */

const FIELDS = [
  // ---- 通用 · 语言与输出 ----
  ['general.language', 'language', 'nav.language', 'general.language.ui', ['界面语言', 'language', 'locale', '简体中文'], 'localStorage'],
  ['general.language', 'language', 'omp.outputLangLabel', 'general.language.output', ['输出语言', 'output language', '回复语言'], 'localStorage', null, 'omp.outputLangDesc'],

  // ---- 通用 · 启动与窗口 ----
  ['general.startup', 'startup', 'omp.autostartLabel', 'general.startup.autostart', ['开机自启', 'autostart', '开机启动'], 'native'],
  ['general.startup', 'startup', 'omp.startupPickerToggle', 'general.startup.picker', ['启动时打开哪个会话', 'startup picker'], 'localStorage'],

  // ---- 通用 · 会话与并发 ----
  ['general.runtime', 'sessions', 'omp.onlyDesktopSessionsToggle', 'general.runtime.desktopOnly', ['只显示桌面端会话', 'desktop only'], 'localStorage'],
  ['general.runtime', 'sessions', 'omp.sessionIdleExitToggle', 'general.runtime.idleExit', ['会话超时自动退出', 'idle exit', '空闲退出'], 'localStorage'],
  ['general.runtime', 'sessions', 'omp.sessionIdleExitLabel', 'general.runtime.idleExitMinutes', ['空闲超时', 'idle timeout', '分钟'], 'localStorage'],
  ['general.runtime', 'ask', 'omp.askTimeoutToggle', 'general.runtime.askTimeout', ['提问超时', 'ask timeout', '自动作答'], 'localStorage'],
  ['general.runtime', 'ask', 'omp.askTimeoutLabel', 'general.runtime.askTimeoutMinutes', ['超时时长', 'timeout minutes'], 'localStorage'],
  ['general.runtime', 'collaboration', 'omp.crossSessionToggle', 'general.runtime.crossSession', ['跨项目会话协作', 'cross session', '跨会话'], 'localStorage'],
  ['general.runtime', 'collaboration', 'omp.crossSessionDefaultModeLabel', 'general.runtime.crossSessionMode', ['协作会话权限', 'collaboration mode'], 'localStorage'],
  ['general.runtime', 'limits', 'omp.maxLiveSessionsLabel', 'general.runtime.maxSessions', ['存活会话数上限', 'max live sessions', '并发上限'], 'localStorage'],
  ['general.runtime', 'limits', 'omp.maxLiveSessionsMemoryLabel', 'general.runtime.memoryThreshold', ['内存阈值', 'memory threshold'], 'localStorage'],

  // ---- 通用 · 网络与代理 ----
  ['general.network', 'proxy', 'omp.proxyToggle', 'general.network.enabled', ['代理', 'proxy', '网络代理'], 'native'],
  ['general.network', 'proxy', 'omp.proxySchemeLabel', 'general.network.scheme', ['代理协议', 'scheme', 'http', 'socks'], 'native'],
  ['general.network', 'proxy', 'omp.proxyHostLabel', 'general.network.host', ['代理地址', 'host', '服务器'], 'native'],
  ['general.network', 'proxy', 'omp.proxyPortLabel', 'general.network.port', ['代理端口', 'port'], 'native'],
  ['general.network', 'proxy', 'omp.proxyUsernameLabel', 'general.network.username', ['代理账号', 'username'], 'native'],
  ['general.network', 'proxy', 'omp.proxyPasswordLabel', 'general.network.password', ['代理密码', 'password'], 'native'],
  ['general.network', 'proxy', 'omp.proxyTest', 'general.network.test', ['测试连接', 'test connection', '连通性'], 'native'],

  // ---- 通用 · 通知与提醒 ----
  ['general.notifications', 'notice', 'omp.doneNoticeLabel', 'general.notifications.done', ['完成提醒', 'done notice', '完成通知'], 'localStorage'],

  // ---- 通用 · 快捷键 ----
  ['general.shortcuts', 'keys', 'omp.shortcutOpenPalette', 'general.shortcuts.search', ['搜索', 'search', 'ctrl+k', '命令面板'], 'localStorage', null, null, 'dynamic'],
  ['general.shortcuts', 'keys', 'omp.shortcutNewSession', 'general.shortcuts.newSession', ['新建会话', 'new session', 'ctrl+n'], 'localStorage', null, null, 'dynamic'],
  ['general.shortcuts', 'keys', 'omp.shortcutFontIncrease', 'general.shortcuts.fontIncrease', ['放大字号', 'font increase'], 'localStorage', null, null, 'dynamic'],
  ['general.shortcuts', 'keys', 'omp.shortcutFontDecrease', 'general.shortcuts.fontDecrease', ['缩小字号', 'font decrease'], 'localStorage', null, null, 'dynamic'],
  ['general.shortcuts', 'keys', 'omp.shortcutFontReset', 'general.shortcuts.fontReset', ['重置字号', 'font reset'], 'localStorage', null, null, 'dynamic'],

  // ---- 通用 · 隐私与遥测 ----
  ['general.privacy', 'telemetry', 'omp.telemetryToggle', 'general.privacy.telemetry', ['匿名使用统计', 'telemetry', '遥测', '隐私'], 'config.yml'],

  // ---- 通用 · 日志与诊断 ----
  ['general.diagnostics', 'log', 'omp.logRetentionLabel', 'general.diagnostics.logRetention', ['日志保留', 'log retention', '保留时长'], 'native'],
  ['general.diagnostics', 'gc', 'omp.gcScopeLabel', 'general.diagnostics.gcScope', ['清理范围', 'gc scope', '垃圾回收'], 'native'],
  ['general.diagnostics', 'gc', 'omp.gcPreview', 'general.diagnostics.gcPreview', ['预览', 'preview', '清理预览'], 'native'],

  // ---- 外观 · 主题与配色 ----
  ['appearance.theme', 'theme', 'settings.labelThemeMode', 'appearance.theme.mode', ['主题模式', 'theme mode', '深色', '浅色'], 'localStorage'],
  ['appearance.theme', 'theme', 'settings.labelAccent', 'appearance.theme.accent', ['主题色', 'accent', '强调色'], 'localStorage'],
  ['appearance.theme', 'theme', 'settings.labelAccentHue', 'appearance.theme.accentHue', ['色相', 'hue'], 'localStorage'],
  ['appearance.theme', 'theme', 'omp.labelProseTheme', 'appearance.theme.prose', ['正文字体风格', 'prose theme', '字体风格'], 'localStorage'],

  // ---- 外观 · 字体与密度 ----
  ['appearance.typography', 'typography', 'settings.labelUiOpacity', 'appearance.typography.opacity', ['界面不透明度', 'opacity', '透明度'], 'localStorage'],
  ['appearance.typography', 'typography', 'settings.labelPopupOpacity', 'appearance.typography.popupOpacity', ['弹窗不透明度', 'popup opacity'], 'localStorage'],
  ['appearance.typography', 'typography', 'settings.labelUiFontSize', 'appearance.typography.fontSize', ['界面字号', 'font size'], 'localStorage'],
  ['appearance.typography', 'typography', 'settings.labelMotion', 'appearance.typography.motion', ['界面动效', 'motion', '动画'], 'localStorage'],

  // ---- 外观 · 布局与信息 ----
  ['appearance.layout', 'layout', 'settings.labelSideWindowSplit', 'appearance.layout.split', ['主副窗口占比', 'split', '分屏'], 'localStorage'],
  ['appearance.layout', 'layout', 'omp.sessionInfoBarLabel', 'appearance.layout.infoBar', ['会话信息栏', 'info bar'], 'localStorage'],
  ['appearance.layout', 'usage', 'omp.todayUsageTitle', 'appearance.layout.usageWidget', ['今日用量', 'today usage', '用量卡'], 'localStorage'],
  ['appearance.layout', 'usage', 'omp.todayUsageTheme', 'appearance.layout.usageTheme', ['用量主题', 'usage theme'], 'localStorage'],

  // ---- 外观 · 窗口与背景 ----
  ['appearance.window', 'material', 'settings.labelWindowMaterial', 'appearance.window.material', ['背景材质', 'window material', 'mica'], 'native'],
  ['appearance.window', 'material', 'settings.labelWindowFrost', 'appearance.window.frost', ['磨砂强度', 'frost', '模糊'], 'native'],
  ['appearance.window', 'background', 'settings.labelBackgroundMode', 'appearance.window.backgroundMode', ['背景模式', 'background mode', '壁纸'], 'localStorage'],
  ['appearance.window', 'background', 'settings.labelBackgroundUrl', 'appearance.window.backgroundUrl', ['背景图', 'background url', '壁纸图片'], 'localStorage'],
  ['appearance.window', 'background', 'settings.labelBackgroundIntensity', 'appearance.window.backgroundIntensity', ['背景强度', 'background intensity'], 'localStorage'],

  // ---- 外观 · 悬浮球与桌宠 ----
  ['appearance.floating', 'floatBall', 'omp.floatBallLabel', 'appearance.floating.ball', ['悬浮球', 'floating ball', '桌面悬浮'], 'localStorage'],
  ['appearance.floating', 'floatBall', 'omp.quotaDisplayLabel', 'appearance.floating.quotaDisplay', ['配额展示口径', 'quota display'], 'localStorage'],
  ['appearance.floating', 'pet', 'omp.desktopPetLabel', 'appearance.floating.pet', ['桌宠', 'desktop pet', '宠物'], 'localStorage'],
  ['appearance.floating', 'pet', 'omp.desktopPetPickLabel', 'appearance.floating.petPick', ['选择宠物', 'pick pet'], 'localStorage'],

  // ---- 模型与对话 · 提供商与模型 ----
  ['model.providers', 'provider', 'omp.providerId', 'model.providers.id', ['供应商 ID', 'provider id'], 'models.yml'],
  ['model.providers', 'provider', 'omp.providerAlias', 'model.providers.alias', ['别名', 'alias'], 'models.yml'],
  ['model.providers', 'provider', 'omp.providerApi', 'model.providers.api', ['线协议', 'api protocol'], 'models.yml'],
  ['model.providers', 'provider', 'omp.providerBaseUrl', 'model.providers.baseUrl', ['接口地址', 'base url', 'endpoint'], 'models.yml'],
  ['model.providers', 'provider', 'omp.providerApiKey', 'model.providers.apiKey', ['api key', '密钥', 'token'], 'models.yml'],
  ['model.providers', 'provider', 'omp.zcodeChannelLabel', 'model.providers.channel', ['调用通道', 'channel', '线路'], 'models.yml'],
  ['model.providers', 'quota', 'omp.quotaQuery', 'model.providers.quota', ['配额', 'quota', '额度'], 'native', null, null, 'panel'],

  // ---- 模型与对话 · 默认值 ----
  ['model.defaults', 'defaults', 'omp.chatModeLabel', 'model.defaults.chatMode', ['对话模式', 'chat mode', 'agent', 'plan'], 'localStorage'],
  ['model.defaults', 'defaults', 'omp.smartPlanToggle', 'model.defaults.smartPlan', ['智能计划', 'smart plan'], 'localStorage'],
  ['model.defaults', 'defaults', 'omp.fastModeFeatureToggle', 'model.defaults.fastMode', ['极速模式', 'fast mode'], 'localStorage'],

  // ---- 模型与对话 · 可靠性 ----
  ['model.reliability', 'retry', 'omp.autoRetryToggle', 'model.reliability.retryEnabled', ['自动重试', 'auto retry', '重试'], 'config.yml', 'config.yml retry.*'],
  ['model.reliability', 'retry', 'omp.emptyTurnToggle', 'model.reliability.emptyTurn', ['空回合', 'empty turn', '自动催促'], 'config.yml'],
  ['model.reliability', 'retry', 'omp.autoRetryCodesLabel', 'model.reliability.retryCodes', ['错误码', 'error code', '429', '503'], 'config.yml'],
  ['model.reliability', 'retry', 'omp.autoRetryBlockLabel', 'model.reliability.blockKeywords', ['拦截关键字', 'block keyword', '不重试'], 'config.yml'],
  ['model.reliability', 'retry', 'omp.autoRetryAttemptsLabel', 'model.reliability.retryAttempts', ['最多重试次数', 'retry attempts'], 'config.yml'],
  ['model.reliability', 'retry', 'omp.autoRetryIntervalLabel', 'model.reliability.retryInterval', ['重试间隔', 'retry interval'], 'config.yml'],
  ['model.reliability', 'fallback', 'omp.autoRetryFallbackToggle', 'model.reliability.fallbackEnabled', ['自动降级', 'fallback', '降级链'], 'config.yml'],
  ['model.reliability', 'fallback', 'omp.autoRetryFallbackModeLabel', 'model.reliability.fallbackMode', ['降级方式', 'fallback mode'], 'config.yml'],
  ['model.reliability', 'fallback', 'omp.autoRetryRecoverToggle', 'model.reliability.fallbackRecover', ['降级后自动切回', 'recover', '切回原模型'], 'config.yml'],
  ['model.reliability', 'switch', 'omp.autoSwitchRuleName', 'model.reliability.switchRuleName', ['切换规则', 'rule name', '自动切换'], 'localStorage'],
  ['model.reliability', 'switch', 'omp.autoSwitchKind', 'model.reliability.switchKind', ['触发方式', 'trigger kind'], 'localStorage'],
  ['model.reliability', 'switch', 'omp.autoSwitchTime', 'model.reliability.switchTime', ['触发时间', 'trigger time'], 'localStorage'],
  ['model.reliability', 'switch', 'omp.autoSwitchWeekdays', 'model.reliability.switchWeekdays', ['生效日', 'weekdays', '星期'], 'localStorage'],
  ['model.reliability', 'switch', 'omp.autoSwitchFrom', 'model.reliability.switchFrom', ['源模型', 'from model'], 'localStorage'],
  ['model.reliability', 'switch', 'omp.autoSwitchTo', 'model.reliability.switchTo', ['切换到', 'to model'], 'localStorage'],

  // ---- 模型与对话 · 上下文与记忆 ----
  ['model.context', 'memory', 'omp.memoryToggle', 'model.context.memoryTools', ['记忆工具', 'memory', '禁用记忆'], 'localStorage', 'config.yml memory.backend'],
  ['model.context', 'files', 'omp.settingsContextFiles', 'model.context.files', ['上下文文件', 'context files', 'agents md'], 'native', null, null, 'panel'],

  // ---- 模型与对话 · 提示词与人格 ----
  ['model.prompts', 'prompts', 'omp.settingsPrompts', 'model.prompts.prompts', ['提示词', 'prompts', 'prompt 管理'], 'localStorage', null, null, 'panel'],
  ['model.prompts', 'personas', 'omp.personaPanelTitle', 'model.prompts.personas', ['人格', 'persona', '角色'], 'localStorage', null, null, 'panel'],

  // ---- 模型与对话 · 压缩 ----
  ['model.compaction', 'compaction', 'omp.compactSettingsLabel', 'model.compaction.thresholds', ['压缩阈值', 'compaction', 'context threshold'], 'localStorage', 'config.yml compaction.modelThresholds'],

  // ---- 扩展 · MCP / 技能 / 插件 / 命令 / 工具 / 子智能体 ----
  ['extensions.mcp', 'servers', 'omp.settingsMcp', 'extensions.mcp.servers', ['mcp', 'mcp 服务器', 'model context protocol'], 'mcp.json', null, null, 'panel'],
  ['extensions.skills', 'skills', 'omp.settingsSkills', 'extensions.skills.list', ['技能', 'skills', 'skill'], 'native', null, null, 'panel'],
  ['extensions.plugins', 'plugins', 'omp.settingsPlugins', 'extensions.plugins.list', ['插件', 'plugins', '扩展'], 'native', null, null, 'panel'],
  ['extensions.commands', 'commands', 'omp.settingsCommands', 'extensions.commands.list', ['斜杠命令', 'commands', '命令'], 'native', null, null, 'panel'],
  ['extensions.commands', 'hooks', 'omp.settingsHooks', 'extensions.commands.hooks', ['钩子', 'hooks', 'pre', 'post'], 'native', null, null, 'panel'],
  ['extensions.tools', 'tools', 'omp.settingsTools', 'extensions.tools.list', ['自定义工具', 'tools', '工具'], 'native', null, null, 'panel'],
  ['extensions.subagents', 'subagents', 'omp.settingsSubagents', 'extensions.subagents.list', ['子智能体', 'subagents', '子代理'], 'native', null, null, 'panel'],

  // ---- 工作区 · 项目 / 终端 / 远程开发 / omp 配置 / 远程访问 ----
  ['workspace.projects', 'projects', 'omp.settingsProjects', 'workspace.projects.list', ['项目', 'projects', '工程'], 'state.json', null, null, 'panel'],
  ['workspace.terminal', 'font', 'omp.terminalFontAuto', 'workspace.terminal.fontAuto', ['自动探测字体', 'auto font'], 'localStorage'],
  ['workspace.terminal', 'font', 'omp.terminalFontFamily', 'workspace.terminal.fontFamily', ['等宽字体', 'monospace font'], 'localStorage'],
  ['workspace.terminal', 'font', 'omp.terminalFontSize', 'workspace.terminal.fontSize', ['字号', 'font size'], 'localStorage'],
  ['workspace.terminal', 'cursor', 'omp.terminalCursorStyle', 'workspace.terminal.cursorStyle', ['光标样式', 'cursor style'], 'localStorage'],
  ['workspace.terminal', 'cursor', 'omp.terminalCursorBlink', 'workspace.terminal.cursorBlink', ['光标闪烁', 'cursor blink'], 'localStorage'],
  ['workspace.terminal', 'layout', 'omp.terminalLineHeight', 'workspace.terminal.lineHeight', ['行高', 'line height'], 'localStorage'],
  ['workspace.terminal', 'layout', 'omp.terminalLetterSpacing', 'workspace.terminal.letterSpacing', ['字间距', 'letter spacing'], 'localStorage'],
  ['workspace.terminal', 'layout', 'omp.terminalBgOpacity', 'workspace.terminal.bgOpacity', ['背景不透明度', 'background opacity'], 'localStorage'],
  ['workspace.terminal', 'behavior', 'omp.terminalScrollbackLabel', 'workspace.terminal.scrollback', ['回滚行数', 'scrollback'], 'localStorage'],
  ['workspace.terminal', 'behavior', 'omp.terminalShellLabel', 'workspace.terminal.shell', ['shell 路径', 'shell path', '终端'], 'localStorage'],
  ['workspace.remoteDev', 'hosts', 'omp.remoteDev.host', 'workspace.remoteDev.host', ['远程主机', 'remote host', 'ssh'], 'state.json'],
  ['workspace.remoteDev', 'hosts', 'omp.remoteDev.importSsh', 'workspace.remoteDev.importSsh', ['从 ssh 配置导入', 'import ssh'], 'state.json'],
  ['workspace.remoteDev', 'editor', 'omp.remoteDev.name', 'workspace.remoteDev.name', ['主机名称', 'host name'], 'state.json'],
  ['workspace.remoteDev', 'editor', 'omp.remoteDev.address', 'workspace.remoteDev.address', ['主机地址', 'host address'], 'state.json'],
  ['workspace.remoteDev', 'editor', 'omp.remoteDev.port', 'workspace.remoteDev.port', ['端口', 'port'], 'state.json'],
  ['workspace.remoteDev', 'editor', 'omp.remoteDev.user', 'workspace.remoteDev.user', ['用户名', 'user'], 'state.json'],
  ['workspace.remoteDev', 'editor', 'omp.remoteDev.key', 'workspace.remoteDev.key', ['私钥路径', 'private key'], 'state.json'],
  ['workspace.ompConfig', 'file', 'omp.configFileLabel', 'workspace.ompConfig.file', ['配置文件', 'config file', 'config.yml'], 'config.yml'],
  ['workspace.ompConfig', 'file', 'omp.configProjectLabel', 'workspace.ompConfig.project', ['项目配置', 'project config'], 'config.yml'],
  ['workspace.ompConfig', 'file', 'omp.configRoleStorage', 'workspace.ompConfig.roleStorage', ['角色写入位置', 'role storage'], 'config.yml'],
  ['workspace.ompConfig', 'theme', 'omp.configThemeDark', 'workspace.ompConfig.themeDark', ['暗色主题', 'dark theme'], 'config.yml'],
  ['workspace.ompConfig', 'theme', 'omp.configThemeLight', 'workspace.ompConfig.themeLight', ['亮色主题', 'light theme'], 'config.yml'],
  ['workspace.ompConfig', 'theme', 'omp.configSymbolPreset', 'workspace.ompConfig.symbolPreset', ['图标预设', 'symbol preset'], 'config.yml'],
  ['workspace.ompConfig', 'memory', 'omp.configMemoryBackend', 'workspace.ompConfig.memoryBackend', ['记忆后端', 'memory backend'], 'config.yml'],
  ['workspace.ompConfig', 'approval', 'omp.configApprovalMode', 'workspace.ompConfig.approvalMode', ['工具审批', 'approval mode', '权限'], 'config.yml', 'config.yml approvalMode'],
  ['workspace.ompConfig', 'update', 'omp.configMarketAutoUpdate', 'workspace.ompConfig.marketAutoUpdate', ['插件自动更新', 'market auto update'], 'config.yml'],
  ['workspace.ompConfig', 'startup', 'omp.configStartupQuiet', 'workspace.ompConfig.startupQuiet', ['静默启动', 'quiet startup'], 'config.yml'],
  ['workspace.ompConfig', 'startup', 'omp.configStartupSplash', 'workspace.ompConfig.startupSplash', ['启动动画', 'startup splash'], 'config.yml'],
  ['workspace.ompConfig', 'update', 'omp.configUpdateAuto', 'workspace.ompConfig.updateAuto', ['omp 后台自动更新', 'auto update'], 'config.yml'],
  ['workspace.ompConfig', 'tasks', 'omp.configTaskConcurrency', 'workspace.ompConfig.taskConcurrency', ['子智能体并发', 'task concurrency'], 'config.yml'],
  ['workspace.ompConfig', 'tasks', 'omp.configTaskPerCallModel', 'workspace.ompConfig.taskPerCallModel', ['子智能体单模型', 'per call model'], 'config.yml'],
  ['workspace.ompConfig', 'tasks', 'omp.configTaskMaxEffort', 'workspace.ompConfig.taskMaxEffort', ['思考档位上限', 'max effort'], 'config.yml'],
  ['workspace.ompConfig', 'memory', 'omp.configHindsightGlobalScope', 'workspace.ompConfig.hindsightScope', ['记忆全局作用域', 'global scope'], 'config.yml'],
  ['workspace.ompConfig', 'tools', 'omp.configBtwInject', 'workspace.ompConfig.btwInject', ['侧问可注入主会话', 'btw inject'], 'config.yml'],
  ['workspace.ompConfig', 'tools', 'omp.configPredictionAlternatives', 'workspace.ompConfig.predictionAlternatives', ['输入预测多候选', 'prediction alternatives'], 'config.yml'],
  ['workspace.ompConfig', 'tools', 'omp.configWebSearchEnabled', 'workspace.ompConfig.webSearch', ['网页搜索工具', 'web search'], 'config.yml'],
  ['workspace.remoteAccess', 'relay', 'omp.remoteRelayUrl', 'workspace.remoteAccess.relayUrl', ['远程服务地址', 'relay url', '远程地址'], 'state.json'],
  ['workspace.remoteAccess', 'relay', 'omp.remoteDeviceSecret', 'workspace.remoteAccess.secret', ['注册码', 'registration code'], 'state.json'],
  ['workspace.remoteAccess', 'relay', 'omp.remoteEnrollment', 'workspace.remoteAccess.enroll', ['设备登记', 'enrollment'], 'state.json'],
  ['workspace.remoteAccess', 'relay', 'omp.remoteCodeMode', 'workspace.remoteAccess.codeMode', ['验证码', 'verification code'], 'state.json'],
  ['workspace.remoteAccess', 'relay', 'omp.remoteRoomOptions', 'workspace.remoteAccess.roomOptions', ['房间选项', 'room options'], 'state.json'],
  ['workspace.remoteAccess', 'sync', 'omp.remoteModelsSyncEnabled', 'workspace.remoteAccess.modelsSync', ['模型同步', 'models sync'], 'state.json'],
  ['workspace.remoteAccess', 'sync', 'omp.remoteModelsSyncKey', 'workspace.remoteAccess.modelsSyncKey', ['同步密钥', 'sync key'], 'state.json'],
  ['workspace.remoteAccess', 'sync', 'omp.remoteModelsSyncLast', 'workspace.remoteAccess.modelsSyncLast', ['上次同步', 'last sync'], 'state.json'],
  ['workspace.remoteAccess', 'sync', 'omp.sessionSyncEnabled', 'workspace.remoteAccess.sessionSync', ['会话同步', 'session sync'], 'state.json'],
  ['workspace.remoteAccess', 'sync', 'omp.sessionSyncKey', 'workspace.remoteAccess.sessionSyncKey', ['同步密钥', 'sync key'], 'state.json'],
  ['workspace.remoteAccess', 'sync', 'omp.sessionSyncAuto', 'workspace.remoteAccess.sessionSyncAuto', ['自动同步', 'auto sync'], 'state.json'],
  ['workspace.remoteAccess', 'sync', 'omp.sessionSyncAction', 'workspace.remoteAccess.sessionSyncNow', ['手动同步', 'sync now'], 'state.json'],

  // ---- 数据与系统 ----
  ['data.usage', 'usage', 'omp.settingsUsage', 'data.usage.overview', ['用量统计', 'usage', 'token 统计', '今日用量'], 'native', null, null, 'panel'],
  ['data.recycle', 'recycle', 'omp.recycleBinEnabledLabel', 'data.recycle.enabled', ['回收站', 'recycle bin', '归档'], 'localStorage'],
  ['data.recycle', 'recycle', 'omp.recycleRetentionLabel', 'data.recycle.retention', ['保留时长', 'retention'], 'localStorage'],
  ['data.recycle', 'recycle', 'omp.autoArchiveToggle', 'data.recycle.autoArchive', ['自动归档', 'auto archive'], 'localStorage'],
  ['data.recycle', 'recycle', 'omp.autoArchiveIdleLabel', 'data.recycle.autoArchiveIdle', ['闲置周期', 'idle period'], 'localStorage'],
  ['data.recycle', 'recycle', 'omp.promptHistoryLabel', 'data.recycle.promptHistory', ['提问历史', 'prompt history', '历史条数'], 'localStorage'],
  ['data.configDir', 'configDir', 'omp.configDirLabel', 'data.configDir.location', ['存储位置', 'config dir', '配置目录'], 'state.json'],
  ['data.appControl', 'control', 'omp.appControlEnabled', 'data.appControl.enabled', ['应用控制接口', 'app control'], 'state.json'],
  ['data.appControl', 'control', 'omp.appControlWrite', 'data.appControl.write', ['允许写操作', 'write permission'], 'state.json'],
  ['data.appControl', 'control', 'omp.appControlAdmin', 'data.appControl.admin', ['允许系统级动作', 'admin action'], 'state.json'],
  ['data.appControl', 'state', 'omp.appControlSource', 'data.appControl.source', ['真相来源', 'source of truth'], 'state.json'],
  ['data.appControl', 'state', 'omp.appControlDir', 'data.appControl.dir', ['状态目录', 'state dir'], 'state.json'],
  ['data.about', 'about', 'omp.frameworkLabel', 'data.about.framework', ['界面框架', 'framework', 'myui'], 'native'],
]

/* ---------- 组装输出 ---------- */

const pageIds = new Set(PAGES.map((p) => p.id))
const domainIds = new Set(DOMAINS.map((d) => d.id))

const seenIds = new Set()
const fields = []
for (const [page, group, labelKey, id, keywords, storage, dualSource, descKey, kind] of FIELDS) {
  if (!pageIds.has(page)) throw new Error(`未知子页：${page}（字段 ${id}）`)
  if (seenIds.has(id)) throw new Error(`重复字段 id：${id}`)
  seenIds.add(id)
  const origins = (sourceAnchors.get(labelKey) ?? []).map((r) => ({ file: r.file, line: r.line }))
  const control = sourceRows.find((r) => r.key === labelKey)?.control ?? null
  fields.push({
    id,
    domain: page.split('.')[0],
    page,
    group,
    groupLabel: GROUP_LABELS[group] ?? group,
    labelKey,
    ...(descKey ? { descKey } : {}),
    keywords,
    storage,
    kind: kind ?? 'field',
    ...(control ? { control } : {}),
    ...(dualSource ? { dualSource } : {}),
    ...(origins.length ? { origins } : {}),
  })
}

const table = {
  $schema: 'ompDesktop 设置字段元数据表 v1',
  version: 1,
  note: '由 scripts/gen-settings-fields.mjs 从 Vue 设置页源码生成；字段 id 与 page 归属为人工设计，改归属要同时改脚本与本文件。',
  domains: DOMAINS.map((d) => ({
    ...d,
    label: { zh: lookup(zh, d.labelKey) ?? d.labelKey, en: lookup(en, d.labelKey) ?? d.labelKey },
  })),
  pages: PAGES.map((p) => ({
    ...p,
    label: { zh: lookup(zh, p.labelKey) ?? p.labelKey, en: lookup(en, p.labelKey) ?? p.labelKey },
  })),
  fields,
}

const json = `${JSON.stringify(table, null, 2)}\n`

if (process.argv.includes('--check')) {
  // 仓库 core.autocrlf=true：Windows 上 checkout 出来是 CRLF，比对时统一成 LF 再比。
  const current = readFileSync(OUT_FILE, 'utf8').replace(/\r\n/g, '\n')
  if (current !== json) {
    console.error('settings-fields.json 与源码/设计不一致，请运行 node scripts/gen-settings-fields.mjs')
    process.exit(1)
  }
  console.log('settings-fields.json 已同步')
} else {
  writeFileSync(OUT_FILE, json, 'utf8')
  console.log(`已写入 ${OUT_FILE}：${fields.length} 个字段 / ${PAGES.length} 个子页 / ${DOMAINS.length} 个域`)
}
