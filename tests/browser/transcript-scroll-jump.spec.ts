import { expect, test, type Page } from '@playwright/test'

/** 打开夹具并等贴底稳态 */
async function openHarness(page: Page): Promise<void> {
  // 夹具有 220 行 + 依赖图，vite 冷启动首次编译可能超过默认 45s
  await page.goto('/tests/browser/transcript-harness.html', {
    waitUntil: 'domcontentloaded',
    timeout: 120_000,
  })
  await expect(page.locator('.message-list')).toBeVisible({ timeout: 60_000 })
  await expect(page.locator('.message-spacer').first()).toBeAttached({ timeout: 15_000 })
  await page.waitForTimeout(1200)
}

/** 通过历史问题面板跳到第 n 个问题（夹具没有 get_tree，面板走消息流降级清单） */
async function jumpToQuestion(page: Page, n: number): Promise<void> {
  await page.locator('.float-tools .history-questions').click()
  await expect(page.locator('.qh-panel')).toBeVisible()
  const row = page.locator('.qh-row', { hasText: `第 ${n} 个问题` })
  await row.locator('.qh-jump-btn').click()
  await expect(page.locator('.qh-panel')).toHaveCount(0)
  await page.waitForTimeout(1000)
}

test('历史问题跳转：目标行可见、不被悬浮状态条遮挡，测高落定后仍在视口', async ({ page }) => {
  test.setTimeout(90_000)
  await openHarness(page)
  await jumpToQuestion(page, 55)

  const geometry = await page.evaluate(() => {
    const list = document.querySelector('.message-list') as HTMLElement
    const status = document.querySelector('.status-bar') as HTMLElement
    const target = [...document.querySelectorAll('.user-block')].find((el) =>
      (el.textContent ?? '').includes('第 55 个问题'),
    ) as HTMLElement | undefined
    if (!target) return null
    const lr = list.getBoundingClientRect()
    const tr = target.getBoundingClientRect()
    const sr = status.getBoundingClientRect()
    return {
      scrollTop: list.scrollTop,
      listTop: lr.top,
      listBottom: lr.bottom,
      statusBottom: sr.bottom,
      targetTop: tr.top,
      targetBottom: tr.bottom,
    }
  })
  expect(geometry).not.toBeNull()
  expect(geometry!.scrollTop).toBeGreaterThan(0)
  // 落点必须在视口内，且顶部让开悬浮状态条（不是被压到状态条后面）
  expect(geometry!.targetTop).toBeGreaterThanOrEqual(geometry!.statusBottom - 2)
  expect(geometry!.targetBottom).toBeLessThanOrEqual(geometry!.listBottom + 2)
  expect(geometry!.targetTop).toBeGreaterThanOrEqual(geometry!.listTop)

  // 再等一轮测高/RO 回写：目标不能被补偿逻辑推走或被窗口卸载
  await page.waitForTimeout(800)
  const stillVisible = await page.evaluate(() => {
    const list = document.querySelector('.message-list') as HTMLElement
    const target = [...document.querySelectorAll('.user-block')].find((el) =>
      (el.textContent ?? '').includes('第 55 个问题'),
    ) as HTMLElement | undefined
    if (!target) return false
    const lr = list.getBoundingClientRect()
    const tr = target.getBoundingClientRect()
    return tr.bottom > lr.top && tr.top < lr.bottom
  })
  expect(stillVisible).toBe(true)
})

test('长会话向上滚动：经过的中间提问逐个可见，不跳过一段', async ({ page }) => {
  test.setTimeout(90_000)
  await openHarness(page)
  await jumpToQuestion(page, 55)

  const seen = await page.evaluate(async () => {
    const list = document.querySelector('.message-list') as HTMLElement
    const collected = new Set<number>()
    const sample = (): void => {
      const lr = list.getBoundingClientRect()
      for (const el of document.querySelectorAll('.user-block')) {
        const r = el.getBoundingClientRect()
        if (r.bottom <= lr.top || r.top >= lr.bottom) continue
        const match = /第 (\d+) 个问题/.exec(el.textContent ?? '')
        if (match) collected.add(Number(match[1]))
      }
    }
    sample()
    for (let i = 0; i < 120; i += 1) {
      list.scrollTop = Math.max(0, list.scrollTop - 120)
      // 等窗口更新 + 测高补偿落地再采样，避免读到帧内中间态
      for (let frameCount = 0; frameCount < 3; frameCount += 1) {
        const frame = Promise.withResolvers<void>()
        requestAnimationFrame(() => frame.resolve())
        await frame.promise
      }
      sample()
    }
    const pause = Promise.withResolvers<void>()
    setTimeout(() => pause.resolve(), 200)
    await pause.promise
    sample()
    return [...collected].sort((a, b) => a - b)
  })

  expect(seen).toContain(55)
  expect(seen.length).toBeGreaterThan(5)
  // 采样到的提问编号必须连续：中间缺号 = 滚动/窗口跳过了那一段
  for (let i = 1; i < seen.length; i += 1) {
    expect(seen[i] - seen[i - 1]).toBe(1)
  }
  // 确实向上跨过了多轮（不是原地没动）
  expect(seen[0]).toBeLessThan(50)
})
