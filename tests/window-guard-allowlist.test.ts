import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()

/**
 * 辅助窗口（悬浮球 / 悬浮面板 / 桌宠）能调用的命令由 Rust 侧 window_guard.rs
 * 的白名单逐窗口放行，未列出的命令在分发前就被拒（运行时表现为「权限拒绝：
 * 命令 … 仅允许主窗口或指定辅助窗口调用」）。v1.23.0 曾漏放 zcode_reset_* 三个
 * 命令：悬浮面板的重置额度功能整体失效，且报错只在 UI 角落展示，回归很久才被
 * 发现。本测试把「视图实际调用的命令 ⊆ 白名单」固化为契约。
 */

const GUARD_FILE = 'src-tauri/src/window_guard.rs'
const COMMANDS_FILE = 'src/api/omp/commands.ts'

const ALLOWLIST_CONST: Record<string, string> = {
  'float-ball': 'FLOAT_BALL_COMMANDS',
  'float-panel': 'FLOAT_PANEL_COMMANDS',
  'desktop-pet': 'DESKTOP_PET_COMMANDS',
}

/** window_guard.rs 里某个窗口白名单的命令数组 */
function allowlistOf(label: string): string[] {
  const source = readFileSync(resolve(ROOT, GUARD_FILE), 'utf8')
  const name = ALLOWLIST_CONST[label]
  const block = new RegExp(`const ${name}: &\\[&str\\] = &\\[([\\s\\S]*?)\\];`).exec(source)?.[1]
  if (block === undefined) throw new Error(`window_guard.rs 里找不到 ${name}`)
  return [...block.matchAll(/"([^"]+)"/g)].map((match) => match[1])
}

/** commands.ts：导出函数名 → invokeCommand 的命令字符串 */
function commandNameByExport(): Map<string, string> {
  const source = readFileSync(resolve(ROOT, COMMANDS_FILE), 'utf8')
  const map = new Map<string, string>()
  for (const block of source.split('export function ').slice(1)) {
    const fn = /^(\w+)/.exec(block)?.[1]
    const command = /invokeCommand(?:<[^>]*>)?\(\s*'([a-z0-9_]+)'/.exec(block)?.[1]
    if (fn && command) map.set(fn, command)
  }
  return map
}

/** 视图/服务源码里实际调用的命令：import 的函数名 + 裸 invoke 字面量 */
function commandsCalledIn(relPath: string): string[] {
  const source = readFileSync(resolve(ROOT, relPath), 'utf8')
  const byExport = commandNameByExport()
  const commands = new Set<string>()

  // 逐条 import 语句匹配（多行块），只取 commands.ts 来源的那一条
  for (const match of source.matchAll(/import\s*\{([\s\S]*?)\}\s*from\s*'@\/api\/omp\/commands'/g)) {
    for (const raw of match[1].split(',')) {
      const name = raw.trim()
      if (!name) continue
      const command = byExport.get(name)
      // commands.ts 里还有少量非 invokeCommand 的辅助导出；只认命令映射
      if (command) commands.add(command)
    }
  }
  for (const match of source.matchAll(/invoke(?:<[^>]*>)?\(\s*'([a-z0-9_]+)'/g)) {
    commands.add(match[1])
  }
  return [...commands]
}

const AUX_WINDOW_CALLERS: Record<string, string[]> = {
  'float-ball': ['src/views/float-ball/index.vue'],
  'float-panel': ['src/views/float-panel/index.vue'],
  'desktop-pet': [
    'src/views/desktop-pet/index.vue',
    // 桌宠图片缓存走裸 invoke（不经 commands.ts 封装）
    'src/services/omp/pet-cache.ts',
    'src/services/omp/petdex.ts',
  ],
}

/**
 * 共享服务里属于**主窗口**的命令：pet-cache.ts 同时服务桌宠窗口与设置页
 * （PetBrowser 的本地导入/删除），这两个命令只由主窗口调用，不属于桌宠能力面。
 */
const MAIN_WINDOW_ONLY: Record<string, string[]> = {
  'desktop-pet': ['pet_cache_remove', 'pet_cache_import'],
}

describe('辅助窗口命令白名单契约', () => {
  for (const [label, callers] of Object.entries(AUX_WINDOW_CALLERS)) {
    it(`${label} 调用的每个命令都在 window_guard 白名单里`, () => {
      const allowed = new Set(allowlistOf(label))
      const excluded = new Set(MAIN_WINDOW_ONLY[label] ?? [])
      const missing: string[] = []
      for (const caller of callers) {
        for (const command of commandsCalledIn(caller)) {
          if (excluded.has(command)) continue
          if (!allowed.has(command)) missing.push(`${command}（${caller}）`)
        }
      }
      expect(missing, `以下命令会被窗口守卫拒绝，需加入 ${ALLOWLIST_CONST[label]}`).toEqual([])
    })
  }

  it('重置额度三命令只对悬浮面板放行（最小权限不被放宽）', () => {
    const panel = new Set(allowlistOf('float-panel'))
    for (const command of ['zcode_reset_status', 'zcode_reset_idempotency_key', 'zcode_reset_use']) {
      expect(panel.has(command)).toBe(true)
    }
    for (const label of ['float-ball', 'desktop-pet']) {
      const other = new Set(allowlistOf(label))
      for (const command of ['zcode_reset_status', 'zcode_reset_idempotency_key', 'zcode_reset_use']) {
        expect(other.has(command)).toBe(false)
      }
    }
  })
})
