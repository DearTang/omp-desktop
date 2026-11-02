/**
 * 桌宠本地缓存：精灵图字节由 Rust 侧下载并落盘（`app_data/pets/<slug>/sprite.webp`），
 * 前端拿到的是二进制 IPC 响应 → blob URL（同源，可供 canvas 帧质检读取）。
 * 离线时桌宠从缓存加载，不再依赖 petdex 可达。
 */
import { isTauriRuntime } from '@/api/omp/bridge'

/**
 * 懒加载 Tauri invoke。
 *
 * 静态 import 会把 Tauri API 打进 Web 产物（远程端），而它在浏览器里是
 * undefined——桌宠相关命令在远程端本就被白名单拒绝，但模块仍会被加载。
 */
async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>(cmd, args)
}

/** invoke 的二进制返回可能是 ArrayBuffer / Uint8Array（JSON 回退时是数字数组） */
function toBytes(res: unknown): Uint8Array<ArrayBuffer> {
  if (res instanceof Uint8Array) return res as Uint8Array<ArrayBuffer>
  if (res instanceof ArrayBuffer) return new Uint8Array(res)
  if (Array.isArray(res)) return Uint8Array.from(res)
  return new Uint8Array(0)
}

let lastBlobUrl: string | null = null

/** 字节 → blob URL；桌宠窗口常驻整个应用生命周期，切换宠物时及时 revoke 上一张，避免内存累积 */
function toSheetBlobUrl(bytes: Uint8Array<ArrayBuffer>): string {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'image/webp' }))
  if (lastBlobUrl && lastBlobUrl !== url) URL.revokeObjectURL(lastBlobUrl)
  lastBlobUrl = url
  return url
}

/** 读本地缓存的精灵图（blob URL；无缓存 / 非 Tauri 环境返回 null） */
export async function loadCachedPetSheet(slug: string): Promise<string | null> {
  if (!isTauriRuntime() || !slug) return null
  try {
    const bytes = toBytes(await tauriInvoke('pet_cache_load', { slug }))
    if (bytes.length === 0) return null
    return toSheetBlobUrl(bytes)
  } catch {
    return null
  }
}

/**
 * Rust 侧下载精灵图并写缓存，返回 blob URL。
 * 走后端的原因：webview fetch 后经 invoke 传大字节数组会序列化成数百万元素的
 * JSON 数组（慢且曾静默失败，缓存从未写成功过）；后端下载直接落盘 + 二进制返回。
 * displayName 随缓存写 meta.json（本地宠物库用它显示名字）。
 * 下载失败返回 null（调用方回退 CSS 直引 CDN 地址渲染）。
 */
export async function fetchAndCachePetSheet(
  slug: string,
  sheetUrl: string,
  displayName = '',
): Promise<string | null> {
  if (!isTauriRuntime() || !slug || !sheetUrl) return null
  try {
    const bytes = toBytes(await tauriInvoke('pet_sheet_fetch', { url: sheetUrl, slug, displayName }))
    if (bytes.length === 0) return null
    return toSheetBlobUrl(bytes)
  } catch {
    return null
  }
}

/** 本地宠物库条目（Rust 扫描 app_data/pets/&lt;slug&gt;/sprite.webp） */
export interface CachedPetInfo {
  slug: string
  /** 精灵图体积（字节） */
  bytes: number
  /** 缓存时间（unix ms） */
  cachedAt: number
  /** 缓存时记录的宠物名（meta.json；在线下载或本地导入时写入，可能缺省） */
  displayName?: string
}

/** 列出本地已缓存的宠物（按缓存时间倒序；非 Tauri 环境返回空） */
export async function listCachedPets(): Promise<CachedPetInfo[]> {
  if (!isTauriRuntime()) return []
  try {
    return await tauriInvoke<CachedPetInfo[]>('pet_cache_list')
  } catch {
    return []
  }
}

/** 删除一只宠物的本地缓存（非 Tauri 环境空操作） */
export async function removeCachedPet(slug: string): Promise<void> {
  if (!isTauriRuntime() || !slug) return
  await tauriInvoke('pet_cache_remove', { slug })
}

/** 本地导入结果（Rust pet_cache_import：文件夹 → 缓存） */
export interface PetImportInfo {
  slug: string
  displayName: string
  bytes: number
}

/**
 * 从本地宠物文件夹导入缓存（文件夹需含精灵图，pet.json 可选）。
 * 失败抛错并保留 Rust 侧的中文提示（没找到精灵图 / 非图片 / 超大小上限等）。
 */
export async function importPetFromFolder(path: string): Promise<PetImportInfo> {
  return await tauriInvoke<PetImportInfo>('pet_cache_import', { path })
}
