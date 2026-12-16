import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

describe('WorkbenchShell 单一壳层契约', () => {
  it('侧栏宽度由实际工作台设置持久化并支持键盘调整', () => {
    const settings = read('src/stores/modules/omp-settings.ts')
    const shell = read('src/layouts/index.vue')

    expect(settings).toContain('sidebarWidth: 260')
    expect(settings).toContain('setSidebarWidth')
    expect(shell).toContain('role="separator"')
    expect(shell).toContain(':aria-valuenow="sidebarWidth"')
    expect(shell).toContain('ArrowLeft')
    expect(shell).toContain('ArrowRight')
  })

  it('窄窗口使用可关闭覆盖层而不是压缩正文', () => {
    const shell = read('src/layouts/index.vue')

    expect(shell).toContain('narrowViewport')
    expect(shell).toContain('workbench-sidebar-scrim')
    expect(shell).toContain('sidebar-overlay')
  })

  it('窄视口收起侧栏会结束抽屉模态，主区不残留 inert', () => {
    const shell = read('src/layouts/index.vue')

    expect(shell).toContain(
      'const drawerModal = computed(() => narrowViewport.value && drawerOpen.value && !sidebarCollapsed.value)',
    )
    expect(shell).toContain('v-if="drawerModal"')
    expect(shell).toContain('watch(drawerModal, async (open, previousOpen) => {')
  })

  it('全局市场涨跌色偏好不再依赖 legacy AppShell', () => {
    const app = read('src/App.vue')

    expect(app).toContain('cnMarketColor')
    expect(app).toContain('data-cn-market-color')
  })
})
