/**
 * 市场插件更新检查：启动时刷新市场源并比对已装版本，落后的走左下角更新卡片
 * （通知位置全局规则：更新类一律左下角卡片，不出右上角通知）。
 *
 * 单例状态，与 useOmpHealth 同款形态：App 挂载时 ensureNotified() 跑一次，
 * 之后设置页 / 卡片共享同一份数据，不重复联网。
 */
import { computed, ref } from 'vue'
import { listMarketplacePlugins, listPluginMarketplaces, listPlugins, updatePluginMarketplace } from '@/api/omp/commands'
import { isTauriRuntime } from '@/api/omp/bridge'
import { compareVersions, isVersionOutdated } from '@/services/omp/omp-version'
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

async function checkPluginUpdates(): Promise<void> {
  if (preview) return
  // 刷新 + 两次读取整体兜住：检查类逻辑不该在启动路径上抛错（市场目录是 git
  // 克隆缓存，断网或 marketplaces.json 损坏都会抛）。一次 try 覆盖三条异步调用，
  // 任一步失败就保持上一次的 outdated，不弹错误也不清空。
  try {
    // 先刷新市场源再比对：不刷新永远显示「已是最新」。
    const refreshed = await updatePluginMarketplace()
    if (!refreshed.ok) return
    const snapshot = await listPlugins()
    if (snapshot.error) return
    const catalogById = new Map((await listMarketplacePlugins()).map((entry) => [entry.id, entry]))
    // 同一 id 在 user / project 两个 scope 各装一份时 `omp plugin list` 会返回两行
    // （Rust list_plugins_impl 不按 id 去重），直接 flatMap 会让同一个插件报两次升级。
    // 按 id 归并：取版本最高的一份当「当前」，其余丢弃——与卡片「一个插件一行」相符。
    const currentById = new Map<string, (typeof snapshot.marketplace)[number]>()
    for (const installed of snapshot.marketplace) {
      const known = currentById.get(installed.id)
      if (!known || compareVersions(installed.version, known.version) > 0) {
        currentById.set(installed.id, installed)
      }
    }
    const items: PluginUpdateItem[] = []
    for (const installed of currentById.values()) {
      const latest = catalogById.get(installed.id)?.version ?? ''
      if (!latest || !isVersionOutdated(installed.version, latest)) continue
      items.push({ id: installed.id, name: installed.name, current: installed.version, latest })
    }
    outdated.value = items
  } catch (error) {
    // 静默放弃：保留上一次结果。启动路径不弹错，但要留痕——字段改名 / 命令参数错
    // 属于真实回归，完全无痕会让持续故障永远查不到（与 useOmpHealth 的失败语义一致）。
    logWarn('plugin-updates', '市场插件更新检查失败，保留上一次结果', {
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

/** 启动路径入口：一次会话只查一次；先种默认市场再查更新（无源时更新检查无意义） */
async function ensureNotified(): Promise<void> {
  if (noticed || preview) return
  noticed = true
  await seedDefaultMarketplaces()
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
  }
}
