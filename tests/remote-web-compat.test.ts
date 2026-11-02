/**
 * 远程端兼容门禁：桌面端与远程端共用同一份前端代码，桌面端新增的
 * Tauri 专属写法不能悄悄把远程端打残。
 *
 * ## 为什么需要这道门
 *
 * 远程端（手机 / 浏览器）跑的是**桌面的同一份** `src/`。桌面端随手写的
 * Tauri 调用，在远程端的表现不是报错，而是**静默失效**：
 *
 * - 静态 `import { invoke } from '@tauri-apps/api/core'`：模块能加载，
 *   但 `invoke` 在浏览器里没有 Tauri 后端，一调就 TypeError；
 * - `convertFileSrc` 同理（它是 `window.__TAURI_INTERNALS__` 上的方法）；
 * - `isTauriRuntime()` 当成「有没有命令可用」来用：远程端明明能经命令
 *   代理执行命令，却被判成浏览器预览，整片面板降级。
 *
 * 这三类都**不报错**（顶多图空白、面板空转），只能靠门禁在提交前拦住。
 *
 * ## 规则
 *
 * 1. 共享目录（`src/` 下除远程端与桌面专属窗口外）不得**静态** import
 *    `@tauri-apps/*`：必须走懒加载分支或命令代理；
 * 2. 静态 import 的白名单只有桌面专属窗口与远程端自身。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()

/** 桌面专属窗口：只在这三个 webview 里跑，远程端不存在，无需兼容 */
const DESKTOP_ONLY_DIRS = ['src/views/float-ball', 'src/views/float-panel', 'src/views/desktop-pet']

/** 远程端自身：它就是 Web 产物，平台门是它的本职 */
const REMOTE_ONLY_DIRS = ['src/mobile']

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(ts|vue)$/.test(entry)) out.push(full)
  }
  return out
}

/** 共享代码（桌面端与远程端都会加载） */
function sharedSources(): string[] {
  return walk(resolve(ROOT, 'src')).filter((file) => {
    const rel = relative(ROOT, file).replace(/\\/g, '/')
    return !DESKTOP_ONLY_DIRS.some((dir) => rel.startsWith(`${dir}/`))
  })
}

/**
 * 静态 Tauri import 的行匹配。
 *
 * 只认**行首的 import 语句**：`await import('@tauri-apps/...')` 是懒加载，
 * 正是本门禁要求的写法，不该被算进去。
 */
const STATIC_TAURI_IMPORT = /^\s*import\s+[^;]*?from\s+'@tauri-apps\//

describe('远程端兼容门禁', () => {
  it('共享代码不得静态 import @tauri-apps（远程端浏览器里是 undefined）', () => {
    const offenders: string[] = []
    for (const file of sharedSources()) {
      const rel = relative(ROOT, file).replace(/\\/g, '/')
      if (REMOTE_ONLY_DIRS.some((dir) => rel.startsWith(`${dir}/`))) continue
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, index) => {
        if (STATIC_TAURI_IMPORT.test(line)) offenders.push(`${rel}:${index + 1}`)
      })
    }
    expect(
      offenders,
      `静态 import @tauri-apps 会让远程端拿到 undefined 的 invoke/convertFileSrc：` +
        `改用懒加载分支（await import）或命令代理（invokeCommand）。命中：${offenders.join(', ')}`,
    ).toEqual([])
  })

  it('远程端自己的入口不得静态 import @tauri-apps', () => {
    // 远程端是纯浏览器产物，连懒加载都不该有——它没有 Tauri 后端
    const offenders: string[] = []
    for (const file of walk(resolve(ROOT, 'src/mobile'))) {
      const rel = relative(ROOT, file).replace(/\\/g, '/')
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, index) => {
        if (line.includes('@tauri-apps')) offenders.push(`${rel}:${index + 1}`)
      })
    }
    expect(offenders, `远程端不该出现 @tauri-apps 引用：${offenders.join(', ')}`).toEqual([])
  })

  it('远程端不得调用 Tauri 内部对象的方法（读取判定除外）', () => {
    // 判定「是不是 Tauri 运行时」用 `'__TAURI_INTERNALS__' in window` 是正当的
    // （bridge.ts / web-bridge.ts 就靠它分叉）；禁止的是**拿它当 API 调**
    // ——例如 `__TAURI_INTERNALS__.convertFileSrc(...)`，浏览器里没有该方法。
    //
    // 登记的例外（各自都有正当理由）：
    // - image-src.ts：asset 协议转换。桌面端必须同步可得（会话图立即渲染），
    //   且远程端走「先判 isTauriRuntime 再调」的双保险，进不去这个分支。
    // - bridge.ts：读 `metadata` 拿窗口标签（辅助小窗判定），是**读数据**
    //   不是调后端 API；远程端读到 undefined 即为非辅助窗口。
    const allowed = new Map<string, string[]>([
      ['src/services/omp/image-src.ts', ['convertFileSrc']],
      ['src/api/omp/bridge.ts', ['metadata']],
    ])
    const offenders: string[] = []
    for (const file of sharedSources()) {
      const rel = relative(ROOT, file).replace(/\\/g, '/')
      const permitted = allowed.get(rel) ?? []
      const text = readFileSync(file, 'utf8')
      const calls = [...text.matchAll(/__TAURI_INTERNALS__\s*\??\.([A-Za-z_][A-Za-z0-9_]*)/g)].map(
        (match) => match[1],
      )
      for (const call of calls) {
        if (!permitted.includes(call)) offenders.push(`${rel}#${call}`)
      }
    }
    expect(
      offenders,
      `直接调 Tauri 内部对象的方法在浏览器里不存在；要用命令代理。命中：${offenders.join(', ')}`,
    ).toEqual([])
  })
})
