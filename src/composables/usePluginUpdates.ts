/**
 * 市场插件更新检查：查 omp 自己算出的待升级清单，落后的走左下角更新卡片
 * （通知位置全局规则：更新类一律左下角卡片，不出右上角通知）。
 *
 * 单例状态，与 useOmpHealth 同款形态：App 挂载时 ensureNotified() 跑一次，
 * 之后设置页 / 卡片共享同一份数据，不重复联网。
 */
import { computed, ref } from 'vue'
import {
  checkPluginUpdates as fetchPluginUpdates,
  listPluginMarketplaces,
  updatePluginMarketplace,
} from '@/api/omp/commands'
import { isTauriRuntime } from '@/api/omp/bridge'
import { addMissingRecommended } from '@/services/omp/plugin-markets'
import { logWarn } from '@/services/logger'

export interface PluginUpdateItem {
  /** `name@marketplace` */
  id: string
  name: string
  current: string
  latest: string
}

const outdated = ref<PluginUpdateItem[]>([])
const dismissed = ref(false)
let noticed = false

const preview = !isTauriRuntime()

/** 按版本组合忽略：`id@latest,id@latest` —— 同一批版本忽略后不再打扰，出现新版本重新提醒 */
const IGNORE_FLAG = 'omp-plugin-update-ignored'
/** 版本组合签名：只有全部目标插件都有新版本且组合一致才算同一批 */
function ignoreSignature(items: PluginUpdateItem[]): string {
  return items.map((item) => `${item.id}@${item.latest}`).sort().join(',')
}

const visible = computed(() => {
  if (preview || dismissed.value || outdated.value.length === 0) return false
  return localStorage.getItem(IGNORE_FLAG) !== ignoreSignature(outdated.value)
})

/** 卡片正文：`name current → latest` 逐项换行，版本流向一眼可读 */
const summaryLines = computed(() =>
  outdated.value.map((item) => `${item.name} ${item.current} → ${item.latest}`),
)

/**
 * 查 omp 的待升级清单（`omp plugin upgrade --dry-run`）。
 *
 * 不用「市场清单的 version 字段」自己比对：多数市场的清单里插件条目根本没
 * 写 version（版本只在各插件目录的 manifest 里），比对结果恒为空，插件更新
 * 永远检测不出来。dry-run 是 omp 自己的结论，权威且快。
 *
 * 市场刷新（`omp plugin marketplace update`）单独做，且**失败不阻断检查**：
 * 刷新是 git clone 全市场目录的重活，在目录被占用时会整体失败（实测 EPERM
 * rename）。旧实现把刷新放在检查之前并直接 return，结果更新检查被彻底跳过。
 */
async function checkPluginUpdates(): Promise<void> {
  if (preview) return
  try {
    const result = await fetchPluginUpdates()
    if (result.error) {
      // 检查类逻辑不该在启动路径上抛错：保留上一次结果，不弹错误也不清空。
      logWarn('plugin-updates', '插件更新检查失败，保留上一次结果', { message: result.error })
      return
    }
    outdated.value = result.updates.map((item) => ({
      id: item.id,
      // name 由 Rust 侧从 id 切好（插件名可能自带 @，前端切会切错）
      name: item.name,
      current: item.current,
      latest: item.latest,
    }))
  } catch (error) {
    // 属于真实回归，完全无痕会让持续故障永远查不到（与 useOmpHealth 的失败语义一致）。
    logWarn('plugin-updates', '插件更新检查失败，保留上一次结果', {
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

/** 刷新市场目录（拉最新清单）。失败只记日志，不影响更新检查。 */
async function refreshMarketplaces(): Promise<void> {
  if (preview) return
  try {
    const result = await updatePluginMarketplace()
    if (!result.ok) {
      logWarn('plugin-updates', '市场目录刷新失败，继续用现有目录检查更新', {
        message: result.output.split('\n')[0]?.trim() || result.error,
      })
    }
  } catch (error) {
    logWarn('plugin-updates', '市场目录刷新失败，继续用现有目录检查更新', {
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

/** 默认市场种子标记：只在全部补齐后落盘，失败下次启动重试；用户之后删市场不复活 */
const SEED_FLAG = 'omp-market-seed-done'

async function seedDefaultMarketplaces(): Promise<void> {
  if (localStorage.getItem(SEED_FLAG)) return
  // 读不到现有源就别种：known=[] 会把 4 个推荐源全部当缺失，每次启动白跑 4 条注定失败的 add
  let known: string[]
  try {
    known = (await listPluginMarketplaces()).map((item) => item.sourceUri)
  } catch {
    return
  }
  const { missing, added } = await addMissingRecommended(known)
  if (missing === 0 || added === missing) localStorage.setItem(SEED_FLAG, '1')
}

/**
 * 启动路径入口：一次会话只查一次。
 *
 * 顺序：先种默认市场 → 再查更新（快，立即能提示）→ 最后刷新市场目录，
 * 刷完再查一次（慢，但结论最新）。刷新不阻断前面的检查。
 */
async function ensureNotified(): Promise<void> {
  if (noticed || preview) return
  noticed = true
  await seedDefaultMarketplaces()
  await checkPluginUpdates()
  await refreshMarketplaces()
  await checkPluginUpdates()
}

/** 忽略这批版本（按版本组合记）：这批不再弹；任一插件出新版本会重新提醒 */
function ignoreCurrentVersions(): void {
  if (outdated.value.length === 0) return
  localStorage.setItem(IGNORE_FLAG, ignoreSignature(outdated.value))
  dismissed.value = true
}

export function usePluginUpdates() {
  return {
    outdated,
    visible,
    summaryLines,
    dismissed,
    ensureNotified,
    ignoreCurrentVersions,
    recheck: checkPluginUpdates,
    refreshMarketplaces,
  }
}
