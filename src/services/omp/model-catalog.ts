import { listOmpModels } from '@/api/omp/commands'
import type { OmpCatalogModel, OmpModelInfo } from '@/api/omp/types'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { parseThinkingSpec } from './transcript'

export interface FetchModelCatalogOptions {
  /** 登录后必须拿到新快照：已有请求在跑时排队再拉一次，不并发 spawn。 */
  force?: boolean
}

interface PendingCatalogRequest {
  cwd: string
}

let active: Promise<OmpCatalogModel[]> | null = null
let activeCwd = ''
let queued: PendingCatalogRequest | null = null
/** 并行 ensure 计数：全部结束才把 loading 翻回 false */
let inflight = 0

/**
 * 模型目录是 settings/model/workbench 共用的重型 RPC。设置首页和模型面板可能
 * 同时发现缓存为空；single-flight 防止重复 spawn omp。force 请求在当前请求结束后
 * 最多再跑一次，保证登录拿到的是旧请求完成后的新快照。
 */
export function fetchModelCatalog(
  cwd = '',
  options: FetchModelCatalogOptions = {},
): Promise<OmpCatalogModel[]> {
  const normalizedCwd = cwd.trim()
  if (active) {
    if (options.force || normalizedCwd !== activeCwd) queued = { cwd: normalizedCwd }
    return active
  }

  activeCwd = normalizedCwd
  let request: PendingCatalogRequest = { cwd: normalizedCwd }
  const promise = (async () => {
    while (true) {
      let models: OmpCatalogModel[]
      try {
        models = await listOmpModels(request.cwd || undefined)
      } catch (error) {
        if (!queued) throw error
        request = queued
        queued = null
        continue
      }
      if (!queued) return models
      request = queued
      queued = null
    }
  })()
  active = promise
  const clear = () => {
    if (active !== promise) return
    active = null
    activeCwd = ''
    queued = null
  }
  promise.then(clear, clear)
  return promise
}

/** 目录快照 TTL：过期才重拉。omp CLI 冷启动实测 14.5s，不能每次进页面都白等。 */
export const MODEL_CATALOG_TTL_MS = 30 * 60_000

/**
 * 目录快照 → 选择器模型清单（与 RPC `get_available_models` 的 OmpModelInfo 同构）。
 * 欢迎页与会话输入栏共用：会话清单就绪前，输入栏以此兜底。
 *
 * **只保留对话模型**：目录快照现在带全部类型（生图 / 语音 / 向量 / 搜索），
 * 混进模型选择器会被当作对话模型发请求。`kind` 缺省视为 chat（老版本 omp 无该字段）。
 */
export function catalogToModelInfos(models: readonly OmpCatalogModel[]): OmpModelInfo[] {
  return models
    .filter((model) => !model.kind || model.kind === 'chat')
    .map((model) => ({
      id: model.id,
      provider: model.provider || undefined,
      name: model.name || undefined,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      reasoning: model.reasoning,
      // 输入模态：CLI 与 RPC 同为 `input` 数组，是能力标签的唯一来源
      input: model.input,
      // thinking 走同一个 parseThinkingSpec：CLI 通道是裸数组、RPC 通道是对象，两种都认
      thinking: parseThinkingSpec(model.thinking),
    }))
}

/**
 * 共享的「目录新鲜度判定 → single-flight 拉取 → 落库」。
 *
 * 应用启动、欢迎页、设置首页、模型面板都走它：此前四处各写一份 TTL/工作区判定，
 * 于是「新建供应商后某个页面看不到新模型」这类漂移反复出现。判定
 * 与取数收口在这里，页面只负责调用时机。
 *
 * 返回落库后的快照；判定为新鲜时不发起请求（`force` 可跳过判定）。
 */
export async function ensureModelCatalogFresh(
  options: FetchModelCatalogOptions = {},
): Promise<OmpCatalogModel[]> {
  const settings = useOmpSettingsStore()
  const workspace = settings.activeWorkspace
  const stale = Date.now() - settings.modelCatalogAt > MODEL_CATALOG_TTL_MS
  const workspaceChanged = settings.modelCatalogWorkspace !== workspace
  if (!options.force && settings.modelCatalog.length > 0 && !stale && !workspaceChanged) {
    return settings.modelCatalog
  }
  inflight += 1
  settings.modelCatalogLoading = true
  try {
    const models = await fetchModelCatalog(workspace, { force: options.force })
    // 落库前再确认工作区没变：慢请求返回时用户可能已经切走了，这份清单属于旧工作区
    if (settings.activeWorkspace !== workspace) return settings.modelCatalog
    settings.applyModelCatalog(models, workspace)
    return models
  } finally {
    inflight -= 1
    if (inflight === 0) settings.modelCatalogLoading = false
  }
}
