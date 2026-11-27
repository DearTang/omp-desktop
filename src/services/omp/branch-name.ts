/**
 * AI 生成分支名：把任务描述压成一个 kebab-case 分支名（新建任务的分支面板消费）。
 *
 * 结果最终会进 `git worktree add -b`，所以模型输出必须先过本地清洗：
 * 代码块 / 引号 / 解释句 / 中文 / 大写 / 空格 / 连续分隔符都会被 git 拒绝或得到难看的名。
 * 失败直接抛错（调用方 toast），不静默回落——用户点的是「生成分支名」，猜一个不如说清楚。
 */
import { i18n } from '@/languages'
import { askOnce, OneshotError } from './oneshot'

const NAME_TIMEOUT_MS = 60_000
/** 分支名总长上限（含 `type/` 前缀）：git 无硬限制，长名在列表里只能看见前半截 */
const MAX_LENGTH = 48

export interface BranchNameOptions {
  cwd?: string
  model?: string
  /** 已有 / 被其他 worktree 占用的分支名：同名会补 -2、-3 后缀 */
  taken?: string[]
}

/** 模型输出 → 合法分支名；得不到合法名字返回空串（纯函数，便于单测） */
export function sanitizeBranchName(raw: string): string {
  // 代码块围栏常单独成行（``` + 名字 + ```）：围栏行不是名字，先剔掉再取第一行
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('```'))
  const firstLine = lines[0] ?? ''
  let name = firstLine
    .replace(/^```[\w-]*\s*/, '')
    .replace(/```\s*$/, '')
    .replace(/^(?:分支名|branch\s*name|name)\s*[:：]\s*/i, '')
    .replace(/["'`“”‘’「」『』]/g, '')
    .trim()
  // 模型常跟一句解释：`feat/x — 修复侧栏`。只取第一个 token
  name = (name.split(/\s+/)[0] ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9/._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/\/{2,}/g, '/')
    .replace(/^[-./]+|[-./]+$/g, '')
  if (name.length > MAX_LENGTH) name = name.slice(0, MAX_LENGTH).replace(/[-./]+$/, '')
  // HEAD 是保留引用（清洗后已压平大小写），git 不会接受同名分支
  return name === 'head' ? '' : name
}

/** 同名分支已存在时补后缀：新分支必须真的能创建，否则建会话当场失败 */
function uniqueBranchName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name
  for (let suffix = 2; suffix < 100; suffix += 1) {
    const next = `${name}-${suffix}`
    if (!taken.has(next)) return next
  }
  return `${name}-${Date.now()}`
}

/** 生成分支名；空描述 / 模型失败 / 输出无法清洗成合法名都会抛错 */
export async function generateBranchName(prompt: string, options: BranchNameOptions = {}): Promise<string> {
  const text = prompt.trim()
  if (!text) throw new Error(i18n.global.t('omp.gitBranchAiEmpty'))
  const instruction = `${i18n.global.t('omp.branchNameInstruction', { n: MAX_LENGTH })}\n\n${text}`
  let answer: string
  try {
    answer = await askOnce(instruction, {
      cwd: options.cwd,
      model: options.model,
      timeoutMs: NAME_TIMEOUT_MS,
      prefix: 'branch',
    })
  } catch (cause) {
    // 内部错误码（oneshot timeout/empty…）不能直接进 toast：换成人能读的原因
    const timeout = cause instanceof OneshotError && cause.reason === 'timeout'
    throw new Error(
      i18n.global.t(timeout ? 'omp.gitBranchAiTimeout' : 'omp.gitBranchAiInvalid'),
    )
  }
  const name = sanitizeBranchName(answer)
  if (!name) throw new Error(i18n.global.t('omp.gitBranchAiInvalid'))
  const taken = new Set((options.taken ?? []).map((item) => item.trim()).filter(Boolean))
  return uniqueBranchName(name, taken)
}
