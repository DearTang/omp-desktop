/**
 * omp 全局配置（`~/.omp/agent/config.yml`）的可选值清单。
 *
 * 取值来源：omp 官方设置参考 docs/settings.md ——
 * modelRoles 角色名、symbolPreset / memory.backend / tools.approvalMode 枚举。
 */
export const OMP_MODEL_ROLES = ['default', 'smol', 'slow', 'vision', 'plan', 'commit', 'tiny', 'task', 'advisor', 'designer'] as const
export type OmpModelRole = (typeof OMP_MODEL_ROLES)[number]

/** 子代理模型全局策略：custom = 按各子代理单独配置 / follow-main = 全部同主模型 / fixed = 全部统一指定模型 */
export type SubagentModelPolicy = 'custom' | 'follow-main' | 'fixed'

/** 单子代理下拉选项中的哨兵值：表示该子代理动态跟随当前会话主模型 */
export const SUBAGENT_FOLLOW_MAIN_VALUE = '__follow_main__'

export function normalizeSubagentModelPolicy(value: unknown): SubagentModelPolicy {
  if (value === 'follow-main' || value === 'fixed') return value
  return 'custom'
}

/**
 * 计算某个会话应当写入 `--config` overlay 的 `task.agentModelOverrides`。
 *
 * 约定键 `"*"` 由 Rust 侧展开为当前工作区全部已发现子智能体（内置 + 插件 + 项目 + 用户）。
 * 全局策略优先（方案 A）：
 * - follow-main：全部子代理跟随当前会话主模型；
 * - fixed：全部子代理统一使用指定模型（支持具体 selector 或 @role）；
 * - custom：仅把单子代理标记为「同主模型」的条目映射到当前主模型，其余走 config.yml 静态配置。
 */
export function resolveSubagentModelOverrides(
  policy: unknown,
  fixedModel: string,
  followMainNames: readonly string[],
  sessionModel: string,
): Record<string, string> {
  const mode = normalizeSubagentModelPolicy(policy)
  const main = sessionModel.trim()
  if (mode === 'follow-main') {
    return main ? { '*': main } : {}
  }
  if (mode === 'fixed') {
    const target = fixedModel.trim()
    return target ? { '*': target } : {}
  }
  if (!main || !followMainNames.length) return {}
  const overrides: Record<string, string> = {}
  for (const raw of followMainNames) {
    const name = raw.trim()
    if (name) overrides[name] = main
  }
  return overrides
}

export const OMP_SYMBOL_PRESETS = ['unicode', 'nerd', 'ascii'] as const
export type OmpSymbolPreset = (typeof OMP_SYMBOL_PRESETS)[number]

export const OMP_MEMORY_BACKENDS = ['off', 'local', 'hindsight', 'mnemopi'] as const
export type OmpMemoryBackend = (typeof OMP_MEMORY_BACKENDS)[number]

export const OMP_APPROVAL_MODES = ['always-ask', 'write', 'yolo'] as const
export type OmpApprovalMode = (typeof OMP_APPROVAL_MODES)[number]

/**
 * `marketplace.autoUpdate`：插件自动更新策略。
 *
 * `notify` 是 omp 默认值，但**只写 debug log、TUI 不显示**（omp 官方
 * marketplace 文档明示），所以「不设置」与「设置成 notify」在用户视角无差别；
 * `off` 关掉启动时的市场刷新与版本检查，`auto` 在启动时直接升级。
 */
export const OMP_MARKETPLACE_AUTO_UPDATE = ['off', 'notify', 'auto'] as const
export type OmpMarketplaceAutoUpdate = (typeof OMP_MARKETPLACE_AUTO_UPDATE)[number]

export const OMP_ROLE_STORAGE = ['global', 'project', 'session'] as const
export type OmpRoleStorage = (typeof OMP_ROLE_STORAGE)[number]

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
  | 'omp.roleDesigner'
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
  | 'omp.marketAutoUpdateOff'
  | 'omp.marketAutoUpdateNotify'
  | 'omp.marketAutoUpdateAuto'
  | 'omp.roleStorageGlobal'
  | 'omp.roleStorageProject'
  | 'omp.roleStorageSession'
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
  designer: 'omp.roleDesigner',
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

export const OMP_MARKETPLACE_AUTO_UPDATE_LABEL_KEYS: Record<OmpMarketplaceAutoUpdate, OmpI18nKey> = {
  off: 'omp.marketAutoUpdateOff',
  notify: 'omp.marketAutoUpdateNotify',
  auto: 'omp.marketAutoUpdateAuto',
}

export const OMP_ROLE_STORAGE_LABEL_KEYS: Record<OmpRoleStorage, OmpI18nKey> = {
  global: 'omp.roleStorageGlobal',
  project: 'omp.roleStorageProject',
  session: 'omp.roleStorageSession',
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
 *
 * 2026-11-05 补两条实测缺口（扫真实会话 JSONL 取证，不是推测）：
 * 1. **进度旁白**是最大的漏口。一个回合里 65 个正文块有 63 个是英文旁白
 *    （`Now update …` / `Let me check …`），只有最后那条总结是中文——
 *    模型把「回复」理解成最终答复，把工具调用前后的过渡句当成内部草稿。
 *    因此必须把旁白与 thinking 一并点名，且说明「不要用英文打草稿」。
 * 2. 上下文里堆满英文代码 / 日志 / 工具输出时，模型会以「上下文是英文」为由
 *    切回英文。明确「上下文语言不构成改用英文的理由」才压得住。
 * 末尾加发送前自检：把「语言正确」从隐性期望变成一次显式动作，弱模型上有效。
 *
 * 保持单行——注入文本经 Windows `cmd /C` 转发，命令行内嵌换行是 cmd 解析的边缘行为。
 */
const OUTPUT_LANGUAGE_APPEND_PROMPTS: Record<OmpOutputLanguage, string> = {
  zh: '语言要求（最高优先级，覆盖此前一切指引，本会话每一轮都生效）：无论用户用什么语言提问，你的全部输出一律使用简体中文——包括最终回复、每次调用工具前后写下的进度旁白（例如「现在检查 X」这类过渡句）、思考过程（thinking）、说明、分析、总结、计划、讨论、提问与待办条目；禁止用英文书写这些内容，也不要用英文打草稿。上下文里出现的英文代码、报错日志、命令输出与英文文档，不构成改用英文的理由：代码、命令、文件路径、专有名词与直接引用的原文保持原样，其余说明文字一律用简体中文。每次发出回复前自检一遍：若正文或思考中出现非中文的句子，先改写成中文再发出。',
  en: 'Language requirement (highest priority, overriding all prior guidance, in force on every turn of this session): regardless of the language the user writes in, write all of your output in English — including the final reply, the progress notes you write before and after each tool call (short lines such as "Let me check X"), your thinking process, explanations, analysis, summaries, plans, discussions, questions and todo items; never write these in another language and never draft them in another language first. Code, error logs, command output and documents in other languages do not justify switching: keep code, commands, file paths, proper nouns and verbatim quotes as-is, and write everything else in English. Before sending each reply, re-read it: rewrite any non-English sentence, in the reply or in your thinking, into English first.',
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
 *
 * 「提问时机」写在这里而不是只写在档位指令里，是**覆盖面的考虑**：
 * 档位指令只在非 edit 档下发（`pendingModeDirectiveKeys` 里 `mode !== 'edit'` 才 push），
 * 自动编辑档 + 智能计划关闭的会话根本收不到任何档位指令——阶段规则若只挂在
 * 指令里，这些会话仍会随时弹窗。system prompt 是每会话必达的通道，规则放这里
 * 才能覆盖所有档位。档位指令里的同款措辞是**加强**（消息里离模型更近）。
 */
const ASK_TOOL_APPEND_PROMPTS: Record<OmpOutputLanguage, string> = {
  zh: '提问方式：可枚举的取舍走 ask 工具，且只在设计阶段调用——即尚未产出实施计划之前，把待拍板的问题一次问完（每题 2–5 个短选项，用 description 写明取舍，用 recommended 标出推荐项），不要在回复正文里罗列编号问题让用户手打答案；即使已加载的技能（例如 grilling、tdd、prototype、code-review、wizard、diagnosing-bugs、domain-modeling 等）示例了纯文本编号问卷（如 Q1/Q2）或口头确认，只要本会话有 ask 工具，一律改用 ask 表单承载每轮提问，多轮访谈类技能（如 grilling）在设计阶段允许按决策树轮次多次调用 ask（每轮只提交当前前沿待决问题）；一旦计划已获确认、或本就是无需计划的简单任务而你开始执行，即进入执行阶段：此后禁止调用 ask，遇到取舍自行决定并在最终说明里列出。能从代码或工具里查到的事实自己查，不要问用户。若当前对话模式另有明确限定，以该限定为准。若本会话工具集里没有 ask 工具，本条不适用。',
  en: 'Asking the user: enumerable trade-offs go through the ask tool, and only during the design phase — before an implementation plan exists, submit all pending questions in one call (2-5 short options per question, tradeoffs in each option description, recommended index on the preferred one); do not list numbered questions in your reply for the user to type answers to. Even when a loaded skill (such as grilling, tdd, prototype, code-review, wizard, diagnosing-bugs, or domain-modeling) shows plain-text numbered questions (like Q1/Q2) or verbal confirmations, always use the ask form instead whenever the ask tool is available; multi-round interview skills such as grilling may call ask once per design-tree round during the design phase, submitting only the current frontier questions in each call. Once the plan is confirmed, or once you start a simple task that needs no plan, you are in the execution phase: do not call the ask tool from then on — decide trade-offs yourself and list them in the final summary. Look up any fact you can get from code or tools yourself instead of asking. If the current conversation mode states otherwise, follow that. If this session has no ask tool, ignore this instruction.',
}

export function askToolAppendPrompt(language: unknown): string {
  return ASK_TOOL_APPEND_PROMPTS[normalizeOutputLanguage(language)]
}

/**
 * 设计质疑闸门 → 会话启动时追加的系统提示。
 *
 * 背景：功能越堆越多，用户记不住自己定过的设计原则，agent 不问就照做，
 * 于是同一类信息开出第二种呈现位置、同一需求出现两套写法。这段把
 * 「何时必须停下来问」写成硬约束；权威清单在 docs/12-design-review.md
 * （命中触发清单 = 新提示 / 新页面 / 新依赖 / 改规范 / 与规则冲突 / 需求含糊 /
 * 破坏兼容）。
 *
 * 文案形态与 askToolAppendPrompt 同构：强约束措辞 + 具体触发枚举 + 没有 ask
 * 工具时自我失效（旧版 omp 回落 rpc 时 ask 未注册，不点名会诱导调用不存在的
 * 工具）。保持单行——注入文本经 Windows `cmd /C` 转发，命令行内嵌换行是 cmd
 * 解析的边缘行为。
 *
 * 「设计阶段」限定同样必要：这道闸门问的是**动手前**的取舍，而执行阶段
 * （已出计划并获确认）不该再回头改设计。规则同样写进 system prompt 而非只挂
 * 档位指令——档位指令在自动编辑档 + 智能计划关闭时根本不下发（覆盖面缺口，
 * 见 askToolAppendPrompt 的同段说明）。
 */
const CHALLENGE_GATE_APPEND_PROMPTS: Record<OmpOutputLanguage, string> = {
  zh: '设计质疑闸门（动手前必查）：命中任一条件时把疑点提出来，且只在设计阶段用 ask 工具一次问完——即尚未产出实施计划之前；一旦计划已获确认、或本就是无需计划的简单任务而你开始执行，即进入执行阶段：此后禁止调用 ask，遇到取舍自行决定并在最终说明里列出。触发条件：新增或改动任何用户可见提示、新增页面或面板、引入新依赖或新的系统提示词注入、修改 AGENTS.md 或 docs/ 下的规范、需求与既有规则冲突、需求含糊到无法判定验收、删除或重命名既有导出符号。不要替用户拍板，也不要以「授权已覆盖」为由跳过；能从代码或文档里查到的事实自己查，不要问用户。若当前对话模式另有明确限定，以该限定为准。若本会话工具集里没有 ask 工具，本条不适用。',
  en: 'Design challenge gate (check before acting): when a request matches any of these, raise the doubts and settle them with the ask tool in one call — but only during the design phase, before an implementation plan exists. Once the plan is confirmed, or once you start a simple task that needs no plan, you are in the execution phase: do not call the ask tool from then on — decide trade-offs yourself and list them in the final summary. Triggers: adding or changing any user-visible notice, adding a page or panel, introducing a new dependency or a new system-prompt injection, editing AGENTS.md or the docs/ specifications, a request that conflicts with an existing rule, a requirement too vague to verify, or deleting/renaming an existing exported symbol. Never decide for the user and never skip this citing "authorization already granted"; look up any fact you can get from code or docs yourself instead of asking. If the current conversation mode states otherwise, follow that. If this session has no ask tool, ignore this instruction.',
}

export function challengeGateAppendPrompt(language: unknown): string {
  return CHALLENGE_GATE_APPEND_PROMPTS[normalizeOutputLanguage(language)]
}

/**
 * 交付物验收闭环 → 会话启动时追加的系统提示。
 *
 * 背景：实测两个同类任务（单文件 HTML/SVG 动画），另一款 harness 的产出
 * 明显更好，差异不在模型也不在文风，而在**有没有把「看实物」变成硬约束**。
 * 它系统性地走「渲染 → 看 → 修」；本侧 113 轮的会话里模型截图 5 次、
 * 在页面里跑了 62 次探针，却把同一项脚掌偏差反复量到 turn 354，最终
 * 自述 "I've been repeatedly measuring the same thing — a loop"。
 *
 * 所以这段写三件事：
 * 1. 视觉产物（页面 / 动画 / 图表 / 幻灯片 / UI）必须渲染后亲眼确认，
 *    不能只靠几何推算宣告完成；
 * 2. 看不了图（无视觉能力或渲染环境缺失）时改用程序化探针，并如实说明
 *    「未做视觉确认」——实测另一款 harness 的最终回复正是这么写的，
 *    可信度远高于 silently 假定正确；
 * 3. 反测量循环：同一指标连续 3 次读数无变化即停止，那说明它已稳定，
 *    剩下的偏差是几何固有量（如脚掌长度），不是待修缺陷。
 *
 * 单行：注入文本经 Windows `cmd /C` 转发（同 outputLanguageAppendPrompt）。
 */
const VERIFICATION_LOOP_APPEND_PROMPTS: Record<OmpOutputLanguage, string> = {
  zh: '交付验收闭环：产物是页面、动画、图表、幻灯片或任何用户将要观看的视觉内容时，必须先渲染再亲眼确认（浏览器打开、截图、或读取渲染结果），不得只凭几何推算与代码审阅就宣告完成；完成验收并把关键截图落盘后，在最终回复中用 Markdown 图片语法（![说明](图片路径)）直接展示关键结果截图供用户查验，确认后只修真实缺陷，不追逐无关差异。若当前模型无法查看图像、或本机没有可用渲染环境，改用程序化探针验证（DOM 审计、几何量扫描、功能用例），并在最终说明里如实写明「未做视觉确认」与已完成的替代验证，不要默默假定产物正确。同一指标连续 3 次读数无变化即停止测量——那说明它已稳定，剩余偏差通常是几何固有量（例如脚掌长度导致的偏心），不是待修缺陷；发现自己在重复测量同一件事时立刻停下。',
  en: 'Verification loop before delivering: when the deliverable is something the user will watch — a page, animation, chart, slide deck or any visual output — render it first and confirm with your own eyes (open it in a browser, take a screenshot, or read the rendered result); do not declare it done from geometry and code review alone. Once visual verification succeeds and key screenshots are saved to disk, embed the key screenshot(s) in your final reply using Markdown image syntax (![caption](image-path)) so the user can inspect the outcome directly. After confirming, fix only real defects and do not chase unrelated differences. If you cannot view images, or no renderer is available on this machine, verify with programmatic probes instead (DOM audit, geometric sweep, functional cases) and state plainly in your final message that visual confirmation was not performed and what you verified instead — never silently assume the output is correct. Stop measuring once the same metric reads the same value three times in a row: that means it is stable, and the remaining offset is usually an intrinsic geometric quantity (for example the eccentricity caused by foot length), not a defect to fix. If you notice you are re-measuring the same thing, stop immediately.',
}

export function verificationLoopAppendPrompt(language: unknown): string {
  return VERIFICATION_LOOP_APPEND_PROMPTS[normalizeOutputLanguage(language)]
}

/**
 * 最终回复的表达约定 → 会话启动时追加的系统提示。
 *
 * 背景：同源实测——另一款 harness 的 system prompt 专门禁掉了
 * 「A → B → fails」这类箭头链与自造简写，并要求首句直接给结论；
 * 它的最终回复因此明显更易读。本侧的 Personality 段虽要求 terse，
 * 但没划出「压缩到看不懂」的边界，模型仍会输出箭头链与指代不明的编号。
 *
 * 三条约束：首句给结论；正文写完整句子（禁箭头链、禁自造标签交叉引用）；
 * 本轮全部结论必须在最后一条文本消息里，工具调用之后的补充文本可能不展示。
 */
const COMMUNICATION_APPEND_PROMPTS: Record<OmpOutputLanguage, string> = {
  zh: '表达约定：最终回复的第一句直接给出结论或结果（用户只想知道「发生了什么 / 做出来了什么」），支撑细节与推理放在之后。正文用完整句子书写，不要用「A → B → 失败」这类箭头链、不要用自造简写或编号标签让读者回头对照，需要说明的概念就地写全。当前界面原生将 ```svg 代码块直接渲染为矢量图并支持 Markdown 本地图片预览：讲解多模块架构、状态流转、排障链路或复杂实施计划时，按需附一张简洁清晰的 ```svg 流程图或结构图帮助理解，简单单点问答无需画图。本轮的全部答案、结论与交付说明必须写在最后一条文本消息里，且其后不再有工具调用——工具调用之间穿插的文本可能不会展示给用户；中途出现的重要信息要在最终消息里重述。',
  en: 'Communication style: open your final message with the outcome or result — the thing the user would ask for if they wanted the short version — and put supporting detail and reasoning after it. Write in complete sentences: no arrow chains such as "A → B → fails", no shorthand or numbered labels you invented that force the reader to look back, and spell out any concept where it is needed. This client natively renders fenced ```svg code blocks as vector diagrams and previews local Markdown images: when explaining multi-module architecture, state flows, troubleshooting chains, or complex implementation plans, include a clean ```svg diagram when helpful (skip diagrams for simple single-point answers). Everything the user needs from this turn — answers, findings, conclusions and deliverables — must be in your final text message, with no tool calls after it, because text between tool calls may not be shown; restate anything important that only appeared mid-turn.',
}

export function communicationAppendPrompt(language: unknown): string {
  return COMMUNICATION_APPEND_PROMPTS[normalizeOutputLanguage(language)]
}

/**
 * 回复排版引导：`:::` 指令块 + diff 围栏。
 *
 * 块语法对齐 omp（`:::name Title` … `:::`，内部照常 Markdown），渲染在
 * `services/omp/markdown.ts`。omp 自己只在 TUI 下把这套语法写进系统提示词
 * （`renderBlocks` 跟随 `tuiTranscript`，rpc 宿主为 false），所以要由桌面端自己教；
 * 与 ```svg 引导同一条注入通道。只教用得上的三种：要点提示块、折叠证据块、diff——
 * tabs / columns / cards 等桌面端没做专门样式，不引导就不会出现。
 *
 * 单行：与 communicationAppendPrompt 同一通道。
 */
const RICH_BLOCKS_APPEND_PROMPTS: Record<OmpOutputLanguage, string> = {
  zh: '回复排版：当前界面把 `:::名称 标题` 到 `:::` 之间的内容渲染为一个块，块内照常写 Markdown。说明、提示、重要、警告这类读者不能漏掉的要点，用 `:::note` / `:::tip` / `:::important` / `:::warning` 加标题来写，每条回复最多两三块，不要用来包普通正文；日志、完整清单这类会淹没结论的长证据放进 `:::details 标题` 折叠块；改动内容用 ```diff 围栏代码块展示。',
  en: 'Reply layout: this client renders the content between `:::name Title` and `:::` as one block, with Markdown inside as usual. Use `:::note` / `:::tip` / `:::important` / `:::warning` (each with a title) for points the reader must not miss — at most two or three per reply, never for routine prose. Put long evidence that would bury the answer (logs, full listings) in a folded `:::details Title` block, and show changes as a ```diff fenced block.',
}

export function richBlocksAppendPrompt(language: unknown): string {
  return RICH_BLOCKS_APPEND_PROMPTS[normalizeOutputLanguage(language)]
}

/**
 * 人格覆盖头 → 会话启动时追加的系统提示（与选中人格的正文拼成一段注入）。
 *
 * 覆盖头对齐 WorkBuddy 专家模板的 Role Override 语义（专家定义优先于一切已建立
 * 人设），但刻意**不写「最高优先级」**：omp 的内置系统提示词里有工具路由与安全
 * 约束，人格压不过它们才是对的。这里只要求「按该人格的视角与方法做事」，
 * 不要求「无视其余指令」。人格正文由用户或专家市场提供，头尾是应用自己的措辞。
 *
 * 单行：注入文本经 Windows `cmd /C` 转发，命令行内嵌换行是 cmd 解析的边缘行为。
 */
const PERSONA_APPEND_PROMPTS: Record<OmpOutputLanguage, string> = {
  zh: '以下是你在这个会话中的角色定义，请以该角色的专业视角与方法完成用户的任务；它只覆盖你的身份与工作方式，不覆盖你的工具能力、安全约束与既有规则。角色定义如下：',
  en: 'The following is your role definition for this session — approach the user’s tasks from that role’s professional perspective and methodology. It overrides only your identity and working style, not your tool capabilities, safety constraints or existing rules. Role definition:',
}

export function personaAppendPrompt(language: unknown): string {
  return PERSONA_APPEND_PROMPTS[normalizeOutputLanguage(language)]
}

/** 输出语言选项的 i18n 键（走全局键类型，键名 typo 编译期即暴露） */
export const OMP_OUTPUT_LANGUAGE_LABEL_KEYS: Record<OmpOutputLanguage, OmpI18nKey> = {
  zh: 'omp.outputLangZh',
  en: 'omp.outputLangEn',
}

/**
 * 会话注入总长的软上限（字符）。
 *
 * 注入 = 输出语言 + ask 方式 + 设计质疑闸门 + 验收闭环 + 表达约定 + 会话记忆 +
 * 护栏 + 人格整段。2026-10-29 起注入一律走文件通道（Rust `session_inject`），
 * Windows 命令行的 8191 上限不再构成故障；但 system prompt 每轮请求都带全文，
 * 人格/记忆无限增长会悄悄拖慢每一轮，所以保留一个软上限：超过只提示、不阻断
 * （硬拦会把已有长内容的用户挡在会话外）。
 */
export const SESSION_INJECT_SOFT_LIMIT = 20000

/**
 * 注入总长超过软上限时返回告警参数，否则返回 null。
 *
 * 纯函数：呈现方式由调用方定——工作台（有用户在场）走 toast，
 * 定时任务（无人值守）只记日志。两处共用同一套判定，避免阈值漂移。
 */
export function sessionInjectSoftLimit(totalChars: number): { total: number; limit: number } | null {
  if (totalChars <= SESSION_INJECT_SOFT_LIMIT) return null
  return { total: totalChars, limit: SESSION_INJECT_SOFT_LIMIT }
}
