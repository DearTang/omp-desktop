import { expect, test } from '@playwright/test'

test('长会话：虚拟滚动开启、贴底稳态无持续 RO 循环', async ({ page }) => {
  test.setTimeout(90_000)
  // 探针字段在 window 上没有类型，无法收窄——只有这一处写入，用局部别名标注用途。
  await page.addInitScript(() => {
    const w = window as unknown as { __roLoopCount: number }
    w.__roLoopCount = 0
    window.addEventListener('error', (event) => {
      if (String(event.message ?? '').includes('ResizeObserver loop')) w.__roLoopCount += 1
    })
  })
  await page.goto('/tests/browser/transcript-harness.html', { waitUntil: 'domcontentloaded' })
  await expect(page.locator('.message-list')).toBeVisible({ timeout: 45_000 })
  // 220 条消息 > 虚拟滚动阈值 120：必须出现上下占位块
  await expect(page.locator('.message-spacer').first()).toBeAttached({ timeout: 15_000 })
  await page.waitForTimeout(1200)

  // 稳态采样：贴底间隙与 RO 循环增量。刻意用真实时钟——被测对象是浏览器
  // 布局与滚动时序，假时钟测不到。
  const probe = await page.evaluate(async () => {
    const list = document.querySelector('.message-list') as HTMLElement
    const w = window as unknown as { __roLoopCount: number }
    const start = w.__roLoopCount
    const gaps: number[] = []
    for (let i = 0; i < 15; i += 1) {
      gaps.push(Math.round(list.scrollHeight - list.scrollTop - list.clientHeight))
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return {
      steadyErrors: w.__roLoopCount - start,
      maxGap: Math.max(...gaps),
      virtualSpacers: document.querySelectorAll('.message-spacer').length,
    }
  })
  expect(probe.virtualSpacers).toBeGreaterThanOrEqual(2)
  // 夹具每 250ms 追加正文；采样可能正好落在「内容已长高、补滚还没到下一帧」
  // 的那一瞬，因此允许一行左右的瞬时间隙（<= 64px），但不能再出现整屏级偏离。
  expect(probe.maxGap).toBeLessThanOrEqual(64)
  expect(probe.steadyErrors).toBeLessThanOrEqual(2)
})

test('长会话：上翻脱离跟随后可回到底部', async ({ page }) => {
  test.setTimeout(60_000)
  await page.goto('/tests/browser/transcript-harness.html', { waitUntil: 'domcontentloaded' })
  await expect(page.locator('.message-list')).toBeVisible({ timeout: 45_000 })
  await page.waitForTimeout(1200)

  await page.locator('.message-list').hover()
  await page.mouse.wheel(0, -4000)
  await page.waitForTimeout(600)
  const back = page.locator('.float-tools .float-btn--bottom')
  await expect(back).toBeVisible()
  await back.click()
  await page.waitForTimeout(1000)

  const gap = await page.evaluate(() => {
    const list = document.querySelector('.message-list') as HTMLElement
    return Math.round(list.scrollHeight - list.scrollTop - list.clientHeight)
  })
  expect(gap).toBeLessThanOrEqual(2)
})
