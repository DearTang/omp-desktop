import { expect, test } from '@playwright/test'

test.setTimeout(90_000)

test('欢迎态可设置并清除会话费用上限', async ({ page }) => {
  await page.goto('/#/workbench', { waitUntil: 'domcontentloaded' })
  await expect(page.getByText('浏览器预览模式', { exact: false }).first()).toBeVisible({ timeout: 45_000 })

  const more = page.getByRole('button', { name: '更多输入设置', exact: true })
  await more.click()
  await page.getByRole('button', { name: /会话费用上限/ }).click()

  const dialog = page.locator('.my-dialog[role="dialog"][data-state="open"]')
  await expect(dialog).toBeVisible()
  await dialog.locator('input').fill('-1')
  await dialog.getByRole('button', { name: '确认', exact: true }).click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('费用上限必须是大于 0 的有限金额', { exact: true })).toBeVisible()

  await dialog.locator('input').fill('2.5')
  await dialog.getByRole('button', { name: '确认', exact: true }).click()
  await expect(dialog).toBeHidden()

  await more.click()
  await expect(page.getByRole('button', { name: /会话费用上限/ })).toContainText('$2.5')
  await page.getByRole('button', { name: /会话费用上限/ }).click()

  const clearDialog = page.locator('.my-dialog[role="dialog"][data-state="open"]')
  await expect(clearDialog.locator('input')).toHaveValue('2.5')
  await clearDialog.locator('input').fill('')
  await clearDialog.getByRole('button', { name: '确认', exact: true }).click()
  await expect(clearDialog).toBeHidden()

  await more.click()
  await expect(page.getByRole('button', { name: /会话费用上限/ })).toContainText('不限')
})
