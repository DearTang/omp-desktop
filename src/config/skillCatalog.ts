/**
 * 技能推荐清单（catalog）：内置层 + 用户层 patch 的合并与项目匹配。
 *
 * - 内置层随应用版本发布（`SKILL_CATALOG_BUILTIN`），数据来自首批两个技能仓库
 *   （mattpocock/skills、anthropics/skills）与已装的 npm 插件；
 * - 用户层 patch（隐藏 / 覆盖分类与摘要 / 自定义条目）由 Rust `skill_catalog.rs`
 *   持久化在应用数据目录，永不被应用升级覆盖；
 * - 项目分析推荐 = Rust 读清单文件抽语言与依赖名（`project_stack_analyze`），
 *   依赖名 → 分类标签的映射在这里（`PACKAGE_TAG_HINTS`），匹配即查 catalog。
 */

/** 推荐清单条目（内置与自定义同构） */
export interface SkillCatalogEntry {
  /** 稳定 id：内置形如 `mattpocock/tdd`，自定义由用户填 */
  id: string
  /** 安装目标：`name@marketplace`（市场插件）或 npm 包名 */
  installTarget: string
  /** 插件内的单个技能名；空 = 整插件 */
  skill?: string
  categories: string[]
  summary: string
}

/** 用户层 patch：只存差异，内置层升级时新增条目自动出现 */
export interface SkillCatalogUserPatch {
  /** 用户隐藏的内置条目 id（恢复 = 从列表移除） */
  hidden: string[]
  /** 对条目的覆盖：分类与摘要 */
  modified: Record<string, { categories?: string[]; summary?: string }>
  /** 用户自定义条目（Rust 侧已做结构校验） */
  custom: SkillCatalogEntry[]
}

export const EMPTY_SKILL_CATALOG_PATCH: SkillCatalogUserPatch = { hidden: [], modified: {}, custom: [] }

/** 分类 id → i18n 键（双语标签） */
export const SKILL_CATEGORY_LABEL_KEYS: Record<string, string> = {
  general: 'omp.catalogCatGeneral',
  engineering: 'omp.catalogCatEngineering',
  testing: 'omp.catalogCatTesting',
  'code-review': 'omp.catalogCatCodeReview',
  docs: 'omp.catalogCatDocs',
  frontend: 'omp.catalogCatFrontend',
  backend: 'omp.catalogCatBackend',
  database: 'omp.catalogCatDatabase',
  devops: 'omp.catalogCatDevops',
  security: 'omp.catalogCatSecurity',
  productivity: 'omp.catalogCatProductivity',
  api: 'omp.catalogCatApi',
  typescript: 'omp.catalogCatTypescript',
  javascript: 'omp.catalogCatJavascript',
  python: 'omp.catalogCatPython',
  rust: 'omp.catalogCatRust',
  go: 'omp.catalogCatGo',
  java: 'omp.catalogCatJava',
  csharp: 'omp.catalogCatCsharp',
}

/** 分类展示顺序（管理对话框的分组顺序） */
export const SKILL_CATEGORY_ORDER = [
  'general',
  'engineering',
  'testing',
  'code-review',
  'docs',
  'frontend',
  'backend',
  'database',
  'devops',
  'security',
  'productivity',
  'api',
  'typescript',
  'javascript',
  'python',
  'rust',
  'go',
  'java',
  'csharp',
]

/** 语言类分类（匹配时语言命中权重更高） */
export const LANGUAGE_CATEGORIES = ['typescript', 'javascript', 'python', 'rust', 'go', 'java', 'csharp']

const mattpocock = 'mattpocock-skills@mattpocock'

function mp(id: string, skill: string, categories: string[], summary: string): SkillCatalogEntry {
  return { id: `mattpocock/${id}`, installTarget: mattpocock, skill, categories, summary }
}

/** 内置推荐清单：随应用版本更新（勿在运行时改写） */
export const SKILL_CATALOG_BUILTIN: SkillCatalogEntry[] = [
  mp('tdd', 'tdd', ['testing', 'general'], '测试驱动开发的红绿重构循环：什么是好测试、测试放哪、反模式与循环规则'),
  mp('code-review', 'code-review', ['code-review', 'general'], '结构化代码评审：按检查清单给出可执行的修改建议'),
  mp('grill-me', 'grill-me', ['engineering', 'general'], '需求追问：动手前把模糊需求拷问到可执行'),
  mp('grill-with-docs', 'grill-with-docs', ['engineering'], '结合项目文档的需求追问，对齐领域语言后再实现'),
  mp('grilling', 'grilling', ['engineering'], '追问技巧的通用参考：如何提出高信噪比的问题'),
  mp('to-spec', 'to-spec', ['engineering'], '把讨论收敛成规格文档（spec），再交给实现流程'),
  mp('to-tickets', 'to-tickets', ['engineering'], '把规格拆成可跟踪的工单清单'),
  mp('implement', 'implement', ['engineering'], '按既定规格逐步实现，保持与规格的对账'),
  mp('wayfinder', 'wayfinder', ['engineering'], '迷失方向时重新定位：梳理现状、目标与下一步'),
  mp('triage', 'triage', ['engineering'], '问题分流：先分类再处理，避免一把抓'),
  mp('diagnosing-bugs', 'diagnosing-bugs', ['engineering'], '系统性 bug 诊断：假设-验证循环定位根因'),
  mp('improve-codebase-architecture', 'improve-codebase-architecture', ['engineering'], '改进代码库架构：深模块设计与渐进重构'),
  mp('domain-modeling', 'domain-modeling', ['engineering'], '领域建模：从业务语言到模型'),
  mp('prototype', 'prototype', ['engineering'], '快速原型：先验证思路再落地'),
  mp('wizard', 'wizard', ['engineering'], '多步向导式流程编排'),
  mp('resolving-merge-conflicts', 'resolving-merge-conflicts', ['engineering', 'productivity'], '解决合并冲突的结构化流程'),
  mp('research', 'research', ['productivity'], '技术调研：收集、对比、收敛结论'),
  mp('handoff', 'handoff', ['productivity'], '任务交接：把上下文整理成可接手的交接文档'),
  mp('teach', 'teach', ['productivity'], '把当前代码库的关键概念教给你'),
  mp('wait-what', 'wait-what', ['productivity'], '解释刚才发生了什么：回放与澄清'),
  mp('to-questionnaire', 'to-questionnaire', ['productivity'], '把模糊请求转成结构化问卷'),
  mp('writing-for-agents', 'writing-for-agents', ['docs'], '为 agent 写作：写出模型能稳定遵循的指令文档'),
  mp('ask-matt', 'ask-matt', ['productivity'], 'Matt Pocock 风格的工程建议问答'),
  {
    id: 'anthropics/document-skills',
    installTarget: 'document-skills@anthropic-agent-skills',
    categories: ['docs'],
    summary: '文档处理套件：Word / Excel / PowerPoint / PDF 的创建与编辑',
  },
  {
    id: 'anthropics/example-skills',
    installTarget: 'example-skills@anthropic-agent-skills',
    categories: ['docs'],
    summary: 'Anthropic 官方示例技能集：技能创建、MCP 构建、视觉设计等',
  },
  {
    id: 'anthropics/claude-api',
    installTarget: 'claude-api@anthropic-agent-skills',
    categories: ['api'],
    summary: 'Claude API 与 SDK 参考：构建 LLM 应用时使用',
  },
  {
    id: 'anthropics/academy-guide',
    installTarget: 'academy-guide@anthropic-agent-skills',
    categories: ['docs'],
    summary: '按需推荐 Claude Academy 课程与教程',
  },
  {
    id: 'anthropics/discernment-nudge',
    installTarget: 'discernment-nudge@anthropic-agent-skills',
    categories: ['productivity'],
    summary: '实质性回答后附 2-3 个追问，帮助核对事实与遗漏',
  },
  {
    id: 'npm/ponytail',
    installTarget: '@dietrichgebert/ponytail',
    categories: ['code-review', 'engineering'],
    summary: '极简编码风格约束 + 只读代码审计 / 过度工程评审 / 技术债盘点系列',
  },
]

/** 依赖包名（小写）→ 分类标签。只收录信号强的，宁缺毋滥 */
const PACKAGE_TAG_HINTS: Record<string, string[]> = {
  // 前端框架 / 构建
  vue: ['frontend'],
  nuxt: ['frontend'],
  react: ['frontend'],
  next: ['frontend'],
  svelte: ['frontend'],
  angular: ['frontend'],
  vite: ['frontend'],
  webpack: ['frontend'],
  tailwindcss: ['frontend'],
  pinia: ['frontend'],
  vuex: ['frontend'],
  'vue-router': ['frontend'],
  'element-plus': ['frontend'],
  'element-ui': ['frontend'],
  vant: ['frontend'],
  quasar: ['frontend'],
  // 测试
  vitest: ['testing'],
  jest: ['testing'],
  mocha: ['testing'],
  karma: ['testing'],
  playwright: ['testing'],
  cypress: ['testing'],
  '@testing-library/vue': ['testing'],
  '@testing-library/react': ['testing'],
  '@vue/test-utils': ['testing'],
  pytest: ['testing'],
  tox: ['testing'],
  'pytest-asyncio': ['testing'],
  // 后端 / API
  express: ['backend'],
  nestjs: ['backend', 'typescript'],
  '@nestjs/core': ['backend'],
  koa: ['backend'],
  fastify: ['backend'],
  fastapi: ['backend', 'python'],
  flask: ['backend', 'python'],
  django: ['backend', 'python'],
  tornado: ['backend', 'python'],
  starlette: ['backend', 'python'],
  gin: ['backend', 'go'],
  'actix-web': ['backend', 'rust'],
  axum: ['backend', 'rust'],
  rocket: ['backend', 'rust'],
  // 数据库 / ORM
  prisma: ['database'],
  typeorm: ['database'],
  sequelize: ['database'],
  mongoose: ['database'],
  knex: ['database'],
  'drizzle-orm': ['database'],
  sqlite3: ['database'],
  'better-sqlite3': ['database'],
  mysql2: ['database'],
  pg: ['database'],
  redis: ['database'],
  ioredis: ['database'],
  sqlx: ['database'],
  diesel: ['database'],
  sqlalchemy: ['database'],
  alembic: ['database'],
  peewee: ['database'],
  'tortoise-orm': ['database'],
  // 基础设施
  dockerode: ['devops'],
  kubernetes: ['devops'],
  'aws-sdk': ['devops'],
  'aws-cdk-lib': ['devops'],
  terraform: ['devops'],
}

/** 项目指纹信号（Rust project_stack_analyze 的返回） */
export interface ProjectStackSnapshot {
  languages: string[]
  packages: string[]
  manifestFiles: string[]
}

/** 语言 + 依赖包名 → 分类标签集合 */
export function stackTagsOf(snapshot: Pick<ProjectStackSnapshot, 'languages' | 'packages'>): string[] {
  const tags = new Set<string>()
  for (const language of snapshot.languages) {
    const lower = language.toLowerCase()
    tags.add(lower)
    // 语言本身也可能出现在分类里（如 python 的生态技能）
    if (!LANGUAGE_CATEGORIES.includes(lower) && SKILL_CATEGORY_LABEL_KEYS[lower]) tags.add(lower)
  }
  for (const pkg of snapshot.packages) {
    for (const category of PACKAGE_TAG_HINTS[pkg.toLowerCase()] ?? []) tags.add(category)
  }
  return [...tags]
}

/** 应用用户层 patch 后的可见清单（内置覆盖 + 自定义追加，隐藏剔除） */
export function mergeCatalogEntries(
  builtin: SkillCatalogEntry[],
  patch: SkillCatalogUserPatch,
): SkillCatalogEntry[] {
  const hidden = new Set(patch.hidden)
  const out: SkillCatalogEntry[] = []
  for (const entry of builtin) {
    if (hidden.has(entry.id)) continue
    const override = patch.modified[entry.id]
    out.push({
      ...entry,
      categories: override?.categories?.length ? override.categories : entry.categories,
      summary: override?.summary?.trim() ? override.summary : entry.summary,
    })
  }
  for (const entry of patch.custom) {
    if (hidden.has(entry.id)) continue
    out.push(entry)
  }
  return out
}

export interface CatalogMatch {
  entry: SkillCatalogEntry
  matchedCategories: string[]
  /** 语言命中计双权，general 保底不加分 */
  score: number
  general: boolean
}

/**
 * 项目标签 → 推荐清单：栈命中的按分数排序在前；general 条目垫底（对任何项目
 * 都值得装的通用工程技能）。未命中且非 general 的不出现。
 */
export function matchCatalog(entries: SkillCatalogEntry[], tags: string[]): CatalogMatch[] {
  const tagSet = new Set(tags.map((tag) => tag.toLowerCase()))
  const out: CatalogMatch[] = []
  for (const entry of entries) {
    const matched = entry.categories.filter((category) => tagSet.has(category.toLowerCase()))
    const general = entry.categories.includes('general')
    if (matched.length === 0 && !general) continue
    const languageHits = matched.filter((category) => LANGUAGE_CATEGORIES.includes(category)).length
    out.push({ entry, matchedCategories: matched, score: matched.length + languageHits, general })
  }
  out.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
  return out
}
