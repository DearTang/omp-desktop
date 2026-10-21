import { describe, expect, it } from 'vitest'
import { iconRegistry } from '@/icons'
import { showcaseManifest, showcasePages } from '@/showcase/manifest'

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
