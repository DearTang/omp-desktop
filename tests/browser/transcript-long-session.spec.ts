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

test('长会话：连续上滚 / 下滚顺序连续、视口不回跳、不回底', async ({ page }) => {
  test.setTimeout(120_000)
  await page.goto('/tests/browser/transcript-harness.html', { waitUntil: 'domcontentloaded' })
  await expect(page.locator('.message-list')).toBeVisible({ timeout: 45_000 })
  await expect(page.locator('.message-spacer').first()).toBeAttached({ timeout: 15_000 })
  await page.waitForTimeout(1200)

  const result = await page.evaluate(async () => {
    const list = document.querySelector('.message-list') as HTMLElement
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    const settle = async () => {
      for (let i = 0; i < 3; i += 1) await frame()
    }
    type Sample = {
      gap: number
      firstQuestion: number | null
      tops: Record<number, number>
    }
    const sample = (): Sample => {
      const lr = list.getBoundingClientRect()
      let firstQuestion: number | null = null
      let firstTop = Infinity
      const tops: Record<number, number> = {}
      for (const el of document.querySelectorAll('.user-block')) {
        const r = el.getBoundingClientRect()
        if (r.bottom <= lr.top || r.top >= lr.bottom) continue
        const m = /第 (\d+) 个问题/.exec(el.textContent ?? '')
        if (!m) continue
        const n = Number(m[1])
        tops[n] = r.top - lr.top
        if (r.top < firstTop) {
          firstTop = r.top
          firstQuestion = n
        }
      }
      return {
        gap: list.scrollHeight - list.scrollTop - list.clientHeight,
        firstQuestion,
        tops,
      }
    }

    const up: Sample[] = [sample()]
    for (let i = 0; i < 30; i += 1) {
      list.scrollTop = Math.max(0, list.scrollTop - 120)
      await settle()
      up.push(sample())
    }
    const afterUpGap = list.scrollHeight - list.scrollTop - list.clientHeight

    const down: Sample[] = [sample()]
    for (let i = 0; i < 40; i += 1) {
      list.scrollTop = Math.min(list.scrollHeight, list.scrollTop + 120)
      await settle()
      down.push(sample())
    }
    const afterDownGap = list.scrollHeight - list.scrollTop - list.clientHeight
    return { up, down, afterUpGap, afterDownGap }
  })

  // 上滚：首可见问题编号只减不增、每步至多跨 1 个；同一条提问行在屏幕上只向下走，不回跳
  for (let i = 1; i < result.up.length; i += 1) {
    const prev = result.up[i - 1].firstQuestion
    const cur = result.up[i].firstQuestion
    if (prev !== null && cur !== null) {
      expect(cur).toBeLessThanOrEqual(prev)
      expect(prev - cur).toBeLessThanOrEqual(1)
    }
    for (const [key, top] of Object.entries(result.up[i].tops)) {
      const prevTop = result.up[i - 1].tops[Number(key)]
      if (prevTop === undefined) continue
      expect(top).toBeGreaterThanOrEqual(prevTop - 2)
    }
  }
  expect(result.afterUpGap).toBeGreaterThan(500)
  expect(result.up[result.up.length - 1].firstQuestion!).toBeLessThan(result.up[0].firstQuestion!)

  // 下滚：首可见问题编号只增不减、每步至多跨 1 个；同一条提问行在屏幕上只向上走，不回跳
  for (let i = 1; i < result.down.length; i += 1) {
    const prev = result.down[i - 1].firstQuestion
    const cur = result.down[i].firstQuestion
    if (prev !== null && cur !== null) {
      expect(cur).toBeGreaterThanOrEqual(prev)
      expect(cur - prev).toBeLessThanOrEqual(1)
    }
    for (const [key, top] of Object.entries(result.down[i].tops)) {
      const prevTop = result.down[i - 1].tops[Number(key)]
      if (prevTop === undefined) continue
      expect(top).toBeLessThanOrEqual(prevTop + 2)
    }
  }
  expect(result.afterDownGap).toBeLessThanOrEqual(64)
})

test('长会话：滚到中部后测高与流式更新落定，阅读锚点漂移不超过 2px', async ({ page }) => {
  test.setTimeout(90_000)
  await page.goto('/tests/browser/transcript-harness.html', { waitUntil: 'domcontentloaded' })
  await expect(page.locator('.message-list')).toBeVisible({ timeout: 45_000 })
  await expect(page.locator('.message-spacer').first()).toBeAttached({ timeout: 15_000 })
  await page.waitForTimeout(1200)

  const drift = await page.evaluate(async () => {
    const list = document.querySelector('.message-list') as HTMLElement
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    const settle = async () => {
      for (let i = 0; i < 4; i += 1) await frame()
    }
    // 滚到会话中部并等窗口与测高落定
    list.scrollTop = Math.round((list.scrollHeight - list.clientHeight) * 0.45)
    await settle()

    const lr = list.getBoundingClientRect()
    const pickAnchor = (): HTMLElement | null => {
      for (const el of document.querySelectorAll('.user-block, .assistant-row')) {
        const r = el.getBoundingClientRect()
        if (r.height > 0 && r.top >= lr.top && r.top < lr.bottom - 40) return el as HTMLElement
      }
      return null
    }
    const anchor = pickAnchor()
    if (!anchor) return { found: false, drift: 0 }
    const before = anchor.getBoundingClientRect().top - lr.top
    // 等流式更新（每 250ms）与迟到的行高测量全部落定
    await new Promise((resolve) => setTimeout(resolve, 800))
    const after = anchor.getBoundingClientRect().top - lr.top
    return { found: true, drift: Math.abs(after - before) }
  })

  expect(drift.found).toBe(true)
  expect(drift.drift).toBeLessThanOrEqual(2)
})
