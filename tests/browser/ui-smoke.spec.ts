import { expect, test, type Page } from '@playwright/test'

async function openReady(page: Page, hash: string, text: string): Promise<void> {
  // 冷启动依赖优化可能超过默认 load 等待；DOM 就绪后再等真实业务文本。
  await page.goto(`/#${hash}`, { waitUntil: 'domcontentloaded' })
  await expect(page.getByText(text, { exact: false }).first()).toBeVisible({ timeout: 45_000 })
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
  expect(overflow).toBe(false)
}

test.setTimeout(60_000)

test('旧 /demo 链接跳到有效 Showcase 页面', async ({ page }) => {
  await page.goto('/#/demo', { waitUntil: 'domcontentloaded' })
  await expect(page).toHaveURL(/#\/showcase\/foundations$/, { timeout: 45_000 })
  await expect(page.locator('.showcase-page')).toBeVisible({ timeout: 45_000 })
})

test.describe('工作台与设置页真实渲染', () => {
  test('工作台无横向溢出且主要控件有名称', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text())
    })

    await openReady(page, '/workbench', '浏览器预览模式')
    await expect(page.locator('.workbench-main')).toBeVisible()
    await expect(page.locator('.welcome, .composer-bar').first()).toBeVisible()
    await expect(page.locator('.project-picker')).toHaveAttribute('aria-label', /.+/)
    await expect(page.locator('.welcome-send-btn, .composer-bar .send-btn').first()).toHaveAttribute('aria-label', /.+/)
    await expectNoHorizontalOverflow(page)
    expect(errors).toEqual([])
  })

  test('设置页无横向溢出且选择控件有名称', async ({ page }) => {
    await openReady(page, '/settings', '系统设置')
    await expect(page.locator('.settings-content-body')).toBeVisible()
    await expect(page.locator('.my-select__input').first()).toHaveAttribute('aria-label', /.+/)
    await expectNoHorizontalOverflow(page)
  })

  test('移动端复选框命中区至少 44px', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'mobile-edge', '仅移动视口需要验证触控命中区')
    await openReady(page, '/settings', '系统设置')
    const checkbox = page.locator('button.my-checkbox').first()
    await expect(checkbox).toBeAttached()
    const hitHeight = await checkbox.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      const after = getComputedStyle(element, '::after')
      const expandedHeight = Number.parseFloat(after.height)
      return after.content !== 'none' && Number.isFinite(expandedHeight)
        ? Math.max(rect.height, expandedHeight)
        : rect.height
    })
    expect(hitHeight).toBeGreaterThanOrEqual(44)
  })
})

test.describe('高风险弹层', () => {
  test('MyDialog 内 Element Plus 下拉可真实点击', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-edge', '桌面弹层回归')
    await openReady(page, '/workbench', '定时任务')
    await page.getByText('定时任务', { exact: true }).click()
    await expect(page.getByText('定时任务管理', { exact: true })).toBeVisible()
    await page.getByText('新建定时任务', { exact: true }).click()

    const select = page.locator('.sched-editor .el-select').first()
    await expect(select).toBeVisible()
    await select.click()
    const option = page.locator('.el-select-dropdown__item:visible').filter({ hasText: 'demo' }).first()
    await expect(option).toBeVisible()
    await expect(option).toHaveCSS('pointer-events', 'auto')
    await option.click()
    await expect(select).toContainText('demo')
  })
})

test.describe('迁移后的 MyDialog', () => {
  test('插件安装弹窗保留取消、确认与 Escape 关闭', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-edge', '桌面设置页弹层回归')
    await openReady(page, '/settings?section=plugins', '系统设置')
    await page.getByText('自定义安装', { exact: true }).click()

    const dialog = page.locator('.my-dialog[role="dialog"][data-state="open"]')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('heading', { name: '安装插件' })).toBeVisible()
    await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeVisible()
    await expect(dialog.getByRole('button', { name: '确认', exact: true })).toBeVisible()

    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
  })
})

test.describe('视觉基线', () => {
  test('Showcase 交互页保持稳定布局', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-edge', '仅保留桌面静态基线')
    await openReady(page, '/showcase/interaction', '交互组件')
    await expect(page.locator('.showcase-page')).toHaveScreenshot('showcase-interaction-desktop.png', {
      animations: 'disabled',
      maxDiffPixelRatio: 0.01,
    })
  })
})
