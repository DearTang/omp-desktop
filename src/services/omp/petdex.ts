/**
 * petdex（https://petdex.dev，MIT）社区像素桌宠的清单读取与进程内缓存。
 *
 * 素材为社区提交的同人作品：代码 MIT，素材授权归提交者 —— 客户端只在设置里
 * 提示用户自行确认授权，不做任何素材再分发（渲染直接引用 petdex 的 CDN 地址）。
 *
 * 清单 1.7MB+（4868 只）：桌面运行时走 Rust `pet_manifest`（磁盘缓存 + 24h TTL +
 * ETag 条件刷新，304 近乎零流量），浏览器预览退回直接 fetch。
 */
import { isTauriRuntime } from '@/api/omp/bridge'

/** 懒加载 Tauri invoke：静态 import 会把 Tauri API 打进 Web 产物（远程端） */
async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>(cmd, args)
}

export interface PetdexPet {
  slug: string
  displayName: string
  kind?: string
  spritesheetUrl: string
  petJsonUrl: string
  spriteVersionNumber?: number
}

const MANIFEST_URL = 'https://petdex.dev/api/manifest'

let cache: PetdexPet[] | null = null
let pending: Promise<PetdexPet[]> | null = null

/** 拉取宠物清单（进程内缓存；并发调用共享同一请求，失败后下次重试） */
export async function fetchPetdexPets(): Promise<PetdexPet[]> {
  if (cache) return cache
  if (!pending) {
    pending = (async () => {
      const pets = isTauriRuntime() ? await fetchViaRust() : await fetchViaHttp()
      cache = pets
      return pets
    })().finally(() => {
      pending = null
    })
  }
  return pending
}

/** Rust 侧磁盘缓存清单（pets 字段由后端原样透传） */
async function fetchViaRust(): Promise<PetdexPet[]> {
  const payload = await tauriInvoke<{ pets?: PetdexPet[] }>('pet_manifest')
  const pets = payload?.pets ?? []
  if (pets.length === 0) throw new Error('清单为空')
  return pets
}

/** 浏览器预览路径（同源 CORS 直连） */
async function fetchViaHttp(): Promise<PetdexPet[]> {
  const response = await fetch(MANIFEST_URL, { cache: 'no-store' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const manifest = (await response.json()) as { pets?: PetdexPet[] }
  const pets = manifest.pets ?? []
  if (pets.length === 0) throw new Error('清单为空')
  return pets
}

/**
 * 从用户输入提取宠物 slug：兼容
 * https://petdex.dev/pet/<slug>、https://petdex.dev/pet/<slug>?x=1、/pet/<slug>/、裸 slug
 */
export function extractPetSlug(raw: string): string {
  return (
    raw
      .trim()
      .split('?')[0]
      .split('#')[0]
      .replace(/\/+$/, '')
      .split('/')
      .pop() ?? ''
  ).toLowerCase()
}
