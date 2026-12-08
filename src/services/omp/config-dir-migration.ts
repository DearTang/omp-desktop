/**
 * omp 配置目录迁移（`~/.omp` → 用户指定目录 + 目录联接）。
 *
 * 数据搬迁在 Rust 侧完成，这里只负责三件事：读状态、执行迁移、记住
 * 「已经问过 / 已经提示过」。标记放 localStorage：只有桌面端会提示，
 * 远程端不跑这条链路（命令本身也是 deny 档）。
 */
import { ref } from 'vue'
import { isTauriRuntime } from '@/api/omp/bridge'
import { getOmpConfigDirStatus, migrateOmpConfigDir } from '@/api/omp/commands'
import type {
  OmpConfigDirStatus,
  OmpConfigMigrationProgress,
  OmpMigrationOutcome,
} from '@/api/omp/types'

/** 用户拒绝过迁移：以后不再自动询问（设置页仍可手动迁移） */
const DISMISSED_KEY = 'omp.config-dir-migration-dismissed'
/** 已迁移的一次性成功提示：只提示一次，避免每次启动都打扰 */
const NOTIFIED_KEY = 'omp.config-dir-migration-notified'

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    // 存储不可用（隐私模式等）：按未标记处理，最多多问一次
    return false
  }
}

function writeFlag(key: string): void {
  try {
    localStorage.setItem(key, '1')
  } catch {
    // 写不进去就只在本次会话内生效
  }
}

export function markConfigMigrationDismissed(): void {
  writeFlag(DISMISSED_KEY)
}

export function markConfigMigrationNotified(): void {
  writeFlag(NOTIFIED_KEY)
}

export type ConfigMigrationDecision = 'prompt' | 'notice' | 'skip'

/**
 * 首启该做什么：没配置目录不打扰；已迁移给一次成功提示；未迁移且没拒绝过
 * 才建议迁移。纯函数，便于单测覆盖四个分支。
 */
export function decideConfigMigration(
  status: Pick<OmpConfigDirStatus, 'exists' | 'isLinked'>,
  flags: { dismissed: boolean; notified: boolean },
): ConfigMigrationDecision {
  if (!status.exists) return 'skip'
  if (status.isLinked) return flags.notified ? 'skip' : 'notice'
  return flags.dismissed ? 'skip' : 'prompt'
}

export interface ConfigMigrationInspection {
  status: OmpConfigDirStatus
  decision: ConfigMigrationDecision
}

/** 非桌面端返回 null（远程 Web 端不提示迁移） */
export async function inspectConfigMigration(): Promise<ConfigMigrationInspection | null> {
  if (!isTauriRuntime()) return null
  const status = await getOmpConfigDirStatus()
  return {
    status,
    decision: decideConfigMigration(status, {
      dismissed: readFlag(DISMISSED_KEY),
      notified: readFlag(NOTIFIED_KEY),
    }),
  }
}

/** 迁移进行中：主窗口遮罩与设置页按钮 loading 共用这一份状态 */
export const configMigrationBusy = ref(false)
/** 迁移进度：Rust 侧按阶段与已复制字节推送，遮罩据此画进度条 */
export const configMigrationProgress = ref<OmpConfigMigrationProgress | null>(null)

async function listenMigrationProgress(): Promise<() => void> {
  const { listen } = await import('@tauri-apps/api/event')
  return listen<OmpConfigMigrationProgress>('omp-config-migration-progress', (event) => {
    configMigrationProgress.value = event.payload
  })
}

export async function migrateConfigDir(target: string): Promise<OmpMigrationOutcome> {
  configMigrationBusy.value = true
  configMigrationProgress.value = { phase: 'scanning', copiedBytes: 0, totalBytes: 0 }
  let unlisten: (() => void) | undefined
  try {
    unlisten = await listenMigrationProgress().catch(() => undefined)
    return await migrateOmpConfigDir(target)
  } finally {
    unlisten?.()
    configMigrationBusy.value = false
    configMigrationProgress.value = null
  }
}

/** 未搬动链接的提示参数：清单最多列 5 条，其余折叠成省略号；没有则返回 null */
export function skippedLinksSummary(
  links: readonly string[] | undefined,
): { count: number; paths: string } | null {
  if (!links?.length) return null
  return { count: links.length, paths: links.slice(0, 5).join(', ') + (links.length > 5 ? ' …' : '') }
}
