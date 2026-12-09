// Issue 9: invalid geometries are repaired on open; the notice says what was repaired, what could not be and what
// has no geometry, and Details lists those rows.
import { test, expect } from '@playwright/test'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

test('the notice counts repaired, unrepairable and missing geometries, lists them, and closes', async ({ page }) => {
  await page.goto('/')
  await page.locator('input[type="file"]').setInputFiles(path.resolve(__dirname, '../../vscode-ext/fixtures/invalid-geometries.geojson'))
  await expect(page.locator('.viewer-layout')).toBeVisible({ timeout: 30000 })
  const notice = page.locator('.notice[role="status"]')
  await expect(notice).toContainText('2 invalid geometries repaired, 1 could not be repaired and is not drawn. 1 row has no geometry and is not drawn.', { timeout: 60000 })
  await expect(page.locator('.drawer-header .count')).toHaveText('5 rows · 3 mapped')

  await notice.getByRole('button', { name: 'Details' }).click()
  const rows = notice.locator('tbody tr')
  await expect(rows).toHaveCount(4)
  await expect(rows.nth(0)).toContainText('Repaired')
  await expect(rows.nth(0)).toContainText('bowtie')
  await expect(rows.nth(2)).toContainText('Could not be repaired')
  await expect(rows.nth(2)).toContainText('flat')
  await expect(rows.nth(3)).toContainText('No geometry')
  await expect(rows.nth(3)).toContainText('nogeom')

  await notice.getByRole('button', { name: 'Dismiss' }).click()
  await expect(notice).toHaveCount(0)
})
