// Issue 9: invalid geometries are repaired on open; the notice says how many were fixed and how many skipped.
import { test, expect } from '@playwright/test'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

test('invalid polygons are repaired and drawn; the notice counts fixed and skipped, and closes', async ({ page }) => {
  await page.goto('/')
  await page.locator('input[type="file"]').setInputFiles(path.resolve(__dirname, '../../vscode-ext/fixtures/invalid-geometries.geojson'))
  await expect(page.locator('.viewer-layout')).toBeVisible({ timeout: 30000 })
  const notice = page.locator('.notice[role="status"]')
  await expect(notice).toContainText('2 geometries fixed, 1 skipped', { timeout: 60000 })
  await expect(page.locator('.drawer-header .count')).toHaveText('4 rows · 3 mapped')
  await notice.getByRole('button', { name: 'Dismiss' }).click()
  await expect(notice).toHaveCount(0)
})
