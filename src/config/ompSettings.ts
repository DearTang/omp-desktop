/**
 * omp 全局配置（`~/.omp/agent/config.yml`）的可选值清单。
 *
 * 取值来源：omp 官方设置参考 docs/settings.md ——
 * modelRoles 角色名、symbolPreset / memory.backend / tools.approvalMode 枚举、
 * providers.webSearchOrder 的搜索 Provider id 列表。
 */
export const OMP_MODEL_ROLES = ['default', 'smol', 'slow', 'vision', 'plan', 'commit', 'tiny', 'task', 'advisor'] as const
export type OmpModelRole = (typeof OMP_MODEL_ROLES)[number]

export const OMP_SYMBOL_PRESETS = ['unicode', 'nerd', 'ascii'] as const
export type OmpSymbolPreset = (typeof OMP_SYMBOL_PRESETS)[number]

export const OMP_MEMORY_BACKENDS = ['off', 'local', 'hindsight', 'mnemopi'] as const
export type OmpMemoryBackend = (typeof OMP_MEMORY_BACKENDS)[number]

export const OMP_APPROVAL_MODES = ['always-ask', 'write', 'yolo'] as const
export type OmpApprovalMode = (typeof OMP_APPROVAL_MODES)[number]

export const OMP_ROLE_STORAGE = ['global', 'project'] as const
export type OmpRoleStorage = (typeof OMP_ROLE_STORAGE)[number]

/** `providers.webSearchOrder` / `webSearchExclude` 可用的搜索 Provider id */
export const OMP_WEB_SEARCH_PROVIDERS = [
  'perplexity',
  'gemini',
  'anthropic',
  'codex',
  'xai',
  'zai',
  'exa',
  'tinyfish',
  'jina',
  'kagi',
  'tavily',
  'firecrawl',
  'brave',
  'kimi',
  'parallel',
  'synthetic',
  'ollama',
  'searxng',
  'startpage',
  'duckduckgo',
  'ecosia',
  'google',
  'mojeek',
  'public',
] as const

/** omp 内置主题默认值（未配置时使用） */
export const OMP_DEFAULT_THEME_DARK = 'titanium'
export const OMP_DEFAULT_THEME_LIGHT = 'light'

type OmpI18nKey =
  | 'omp.roleDefault'
  | 'omp.roleSmol'
  | 'omp.roleSlow'
  | 'omp.roleVision'
  | 'omp.rolePlan'
  | 'omp.roleCommit'
  | 'omp.roleTiny'
  | 'omp.roleTask'
  | 'omp.roleAdvisor'
  | 'omp.symbolUnicode'
  | 'omp.symbolNerd'
  | 'omp.symbolAscii'
  | 'omp.memoryOff'
  | 'omp.memoryLocal'
  | 'omp.memoryHindsight'
  | 'omp.memoryMnemopi'
  | 'omp.approvalAlwaysAsk'
  | 'omp.approvalWrite'
  | 'omp.approvalYolo'
  | 'omp.roleStorageGlobal'
  | 'omp.roleStorageProject'
  | 'omp.outputLangZh'
  | 'omp.outputLangEn'

/** 模型角色 → i18n 标签键 */
export const OMP_ROLE_LABEL_KEYS: Record<OmpModelRole, OmpI18nKey> = {
  default: 'omp.roleDefault',
  smol: 'omp.roleSmol',
  slow: 'omp.roleSlow',
  vision: 'omp.roleVision',
  plan: 'omp.rolePlan',
  commit: 'omp.roleCommit',
  tiny: 'omp.roleTiny',
  task: 'omp.roleTask',
  advisor: 'omp.roleAdvisor',
}

export const OMP_SYMBOL_LABEL_KEYS: Record<OmpSymbolPreset, OmpI18nKey> = {
  unicode: 'omp.symbolUnicode',
  nerd: 'omp.symbolNerd',
  ascii: 'omp.symbolAscii',
}

export const OMP_MEMORY_LABEL_KEYS: Record<OmpMemoryBackend, OmpI18nKey> = {
  off: 'omp.memoryOff',
  local: 'omp.memoryLocal',
  hindsight: 'omp.memoryHindsight',
  mnemopi: 'omp.memoryMnemopi',
}

export const OMP_APPROVAL_LABEL_KEYS: Record<OmpApprovalMode, OmpI18nKey> = {
  'always-ask': 'omp.approvalAlwaysAsk',
  write: 'omp.approvalWrite',
  yolo: 'omp.approvalYolo',
}

export const OMP_ROLE_STORAGE_LABEL_KEYS: Record<OmpRoleStorage, OmpI18nKey> = {
  global: 'omp.roleStorageGlobal',
  project: 'omp.roleStorageProject',
}

/* ---------- 会话输出语言 ---------- */

/** 会话输出语言（默认中文）：注入 omp system prompt 的 User Instructions 块 */
export const OMP_OUTPUT_LANGUAGES = ['zh', 'en'] as const
export type OmpOutputLanguage = (typeof OMP_OUTPUT_LANGUAGES)[number]

/** 兼容异常持久化值：回落默认中文 */
export function normalizeOutputLanguage(value: unknown): OmpOutputLanguage {
  return value === 'en' ? 'en' : 'zh'
}

/**
 * 输出语言 → 会话启动时 `--append-system-prompt` 注入的指令文本。
 * omp 本身没有输出语言配置（personality 只是沟通风格），该标志是原生
 * system prompt 追加通道：用户消息零污染、每轮持续生效，优于拼正文前缀
 * （模式指令那套需要签名记账 + 展示剥离）。文案按目标语言自述，
 * 与界面语言无关；切换设置只对新会话生效（system prompt 启动后不可变）。
 *
 * 文案是强约束写法（最高优先级 + 明确禁令）：单句弱指令在 flash 档模型上
 * 遵循度不足（实测 system prompt 注入完好、模型仍回英文），必须点名
 * 「无论用户用什么语言提问」与「禁止用英文书写解释」才压得住。
 * 保持单行——注入文本经 Windows `cmd /C` 转发，命令行内嵌换行是 cmd 解析的边缘行为。
 */
const OUTPUT_LANGUAGE_APPEND_PROMPTS: Record<OmpOutputLanguage, string> = {
  zh: '语言要求（最高优先级，覆盖此前一切指引）：无论用户用什么语言提问，你的全部回复必须使用简体中文；说明、分析、总结、计划与讨论一律用中文书写；代码、命令、文件路径与专有名词保持原文；除此之外禁止用英文书写任何解释性文字。',
  en: 'Language requirement (highest priority, overriding all prior guidance): regardless of the language the user writes in, write every reply in English; explanations, analysis, summaries, plans and discussions must all be in English; keep code, commands, file paths and proper nouns as-is; do not write explanatory prose in any other language.',
}

export function outputLanguageAppendPrompt(language: unknown): string {
  return OUTPUT_LANGUAGE_APPEND_PROMPTS[normalizeOutputLanguage(language)]
}

/**
 * 提问方式 → 会话启动时追加的系统提示。
 *
 * 背景：`rpc-ui` 会话已注册 ask 工具（引擎实测 dumpTools 含 ask），弹窗链路
 * （set_ask_dialog → extension_ui_request/ask → UiRequestDialog）也通了，
 * 但模型只在系统提示里看到一行 `Ask: \`ask\`` 的路由名，遇到「该由用户拍板的选择」
 * 仍倾向在正文里列 Q1…Qn 让用户手打答案——实测一次需求梳理会话问了 18 个编号问题、
 * ask 调用 0 次。这段把「可枚举决策走工具」写成硬约束。
 *
 * 「没有 ask 工具就忽略」是给旧版 omp 的兜底：`--mode rpc` 回落路径里 ask 根本没注册，
 * 不点名会让模型调用不存在的工具。
 */
const ASK_TOOL_APPEND_PROMPTS: Record<OmpOutputLanguage, string> = {
  zh: '提问方式：需要用户在若干互斥方案中拍板、且选项可枚举时，必须调用 ask 工具一次提交全部问题（每题 2–5 个短选项，用 description 写明取舍，用 recommended 标出推荐项），不要在回复正文里罗列编号问题让用户手打答案；能从代码或工具里查到的事实自己查，不要问用户。若本会话工具集里没有 ask 工具，本条不适用。',
  en: 'Asking the user: when the user must decide between mutually exclusive, enumerable options, call the ask tool and submit every question in one call (2-5 short options per question, tradeoffs in each option description, recommended index on the preferred one); do not list numbered questions in your reply for the user to type answers to. Look up any fact you can get from code or tools yourself instead of asking. If this session has no ask tool, ignore this instruction.',
}

export function askToolAppendPrompt(language: unknown): string {
  return ASK_TOOL_APPEND_PROMPTS[normalizeOutputLanguage(language)]
}

/** 输出语言选项的 i18n 键（走全局键类型，键名 typo 编译期即暴露） */
export const OMP_OUTPUT_LANGUAGE_LABEL_KEYS: Record<OmpOutputLanguage, OmpI18nKey> = {
  zh: 'omp.outputLangZh',
  en: 'omp.outputLangEn',
}
