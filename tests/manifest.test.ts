import { describe, expect, it } from 'vitest'
import { iconRegistry } from '@/icons'
import { showcaseManifest, showcasePages } from '@/showcase/manifest'
import { PROSE_THEMES } from '@/config/proseThemes'

describe('showcase manifest contract', () => {
  it('分类 id、slug 与页面 path/name 唯一', () => {
    const unique = (values: string[]) => new Set(values).size === values.length
    expect(unique(showcaseManifest.map((category) => category.id))).toBe(true)
    expect(unique(showcaseManifest.map((category) => category.slug))).toBe(true)
    expect(unique(showcasePages.map((page) => page.path))).toBe(true)
    expect(unique(showcasePages.map((page) => page.name))).toBe(true)
  })

  it('全部图标都在白名单中，全部 view 文件可被加载映射发现', () => {
    const viewKeys = Object.keys(import.meta.glob('@/views/**/*.vue'))
    for (const category of showcaseManifest) {
      expect(category.icon in iconRegistry).toBe(true)
      for (const page of category.pages) {
        expect(page.icon in iconRegistry).toBe(true)
        expect(viewKeys).toContain(`/src/views${page.view}.vue`)
      }
    }
  })
})

/**
 * 正文字体风格清单（config/proseThemes）契约。
 *
 * 与 showcase manifest 同款理由：清单是"代码里的数据表"，漏一项不会编译报错，
 * 只会在界面上静默少一个选项。这里锁死 id 唯一、标签非空、明暗归属合法。
 */
describe('prose themes manifest contract', () => {
  it('id 唯一、标签非空白、明暗归属合法', () => {
    const ids = PROSE_THEMES.map((theme) => theme.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const theme of PROSE_THEMES) {
      expect(theme.id.trim(), `空白 id: ${JSON.stringify(theme)}`).not.toBe('')
      expect(theme.label.trim(), `${theme.id} 缺少展示名`).not.toBe('')
      expect(['light', 'dark']).toContain(theme.mode)
    }
  })
})
