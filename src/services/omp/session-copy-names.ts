/**
 * 复制会话的命名规则（纯函数，组件与单测共用）。
 *
 * 副本必须能一眼认出是从哪条会话分出来的，同时同项目内不能重名——否则侧栏并排
 * 几行一模一样的「X（副本）」，用户分不出哪条是刚复制的那条。
 *
 * 规则：第一份副本不带数字（`X（副本）`），从第二份起递增（`X（副本 2）`、
 * `X（副本 3）`…）。序号从 2 起算，因为第一份已经占掉了「不带数字」这个位置。
 *
 * 只在**同项目**内查重：不同项目里各有一条 `X（副本）` 不冲突（侧栏按项目分组），
 * 按全局唯一名去查会让序号无故跳过。
 */
import { i18n } from '@/languages'

/** 序号上限：纯防御，避免 taken 被污染成无限集时死循环 */
const MAX_COPY_ORDINAL = 1000

/**
 * 挑一个没被占用的副本名。
 *
 * @param base 源会话的显示名（已含用户改名）
 * @param taken 同项目内已被占用的名字（含本次运行内刚分出、列表还没刷出来的副本）
 */
export function nextCopyName(base: string, taken: Iterable<string>): string {
  const used = new Set<string>()
  for (const name of taken) {
    const trimmed = name.trim()
    if (trimmed) used.add(trimmed)
  }
  const first = i18n.global.t('omp.sessionCopyTitle', { name: base })
  if (!used.has(first)) return first
  for (let ordinal = 2; ordinal <= MAX_COPY_ORDINAL; ordinal += 1) {
    const candidate = i18n.global.t('omp.sessionCopyTitleNth', { name: base, n: ordinal })
    if (!used.has(candidate)) return candidate
  }
  // 序号用尽（同项目 1000 条同名副本）：退化成带时间戳的名字，总比撞名好
  return i18n.global.t('omp.sessionCopyTitle', { name: `${base} ${Date.now()}` })
}
