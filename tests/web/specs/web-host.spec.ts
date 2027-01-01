// The web shell around the viewer: what it keeps, what it calls the open file, and what a query means by a file's name.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, expect } from '@playwright/test'
import { fixture, openFile, openQueryPanel, rowCount, runQuery, showSql } from './helpers'

const points = (n: number, name: string): string => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'se-web-')), name)
  const features = Array.from({ length: n }, (_, i) => ({ type: 'Feature', properties: { i }, geometry: { type: 'Point', coordinates: [-111 - i / 10, 40] } }))
  fs.writeFileSync(file, JSON.stringify({ type: 'FeatureCollection', features }))
  return file
}

test('a browser that refuses Cache Storage still starts', async ({ page }) => {
  await page.addInitScript(() => {
    CacheStorage.prototype.open = () => Promise.reject(new DOMException('The operation is insecure.', 'SecurityError'))
  })
  await openFile(page, points(3, 'three.geojson'))
  expect(await rowCount(page)).toBe(3)
})

test('a query naming the open file reads the open file, not an added one of the same name', async ({ page }) => {
  await openFile(page, points(3, 'sites.geojson'))
  await openQueryPanel(page)
  await showSql(page)
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('region', { name: 'Files' }).getByRole('button', { name: 'Add files…' }).click()
  await (await chooser).setFiles(points(5, 'sites.geojson'))
  await runQuery(page, "SELECT i, geom FROM ST_Read('sites.geojson')")
  await expect.poll(() => rowCount(page)).toBe(3)
})

test('a raster that cannot be opened leaves the name of what is on the map', async ({ page }) => {
  await openFile(page, points(3, 'sites.geojson'), '?e2e=1')
  await page.locator('input[type="file"]').setInputFiles(fixture('raster/not-georeferenced.tif'))
  await expect(page.getByText(/not-georeferenced\.tif has no georeferencing/)).toBeVisible({ timeout: 30000 })
  await expect(page.getByRole('banner')).toContainText('sites.geojson')
})

test('clearing the stored layers while a geodatabase is read ends the read with a message', async ({ page }) => {
  test.setTimeout(120000)
  // The second layer's conversion never answers, as a very long one would.
  await page.addInitScript(() => {
    delete (window as unknown as Record<string, unknown>).showDirectoryPicker
    const send = Worker.prototype.postMessage
    let converted = 0
    Worker.prototype.postMessage = function (this: Worker, message: { op?: string }, ...rest: unknown[]) {
      if (message?.op === 'convert' && ++converted === 2) return
      ;(send as (...a: unknown[]) => void).call(this, message, ...rest)
    } as typeof send
  })
  await page.goto('/?e2e=1')
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'More ways to open' }).click()
  await page.getByRole('menuitem', { name: /Geodatabase folder/ }).click()
  await (await chooser).setFiles(fixture('network.gdb'))
  await page.locator('.canvas-host[data-rendered-features]').waitFor({ state: 'attached', timeout: 90000 })
  const clear = page.getByRole('button', { name: /Clear stored layers/ })
  await expect(clear).toBeVisible()
  const picker = page.getByRole('combobox', { name: 'Layer' })
  const open = await picker.inputValue()
  const other = await picker.locator('option').evaluateAll((options, now) => (options as HTMLOptionElement[]).find((o) => o.value !== now && /Point|Line|Polygon/.test(o.textContent ?? ''))!.value, open)
  await picker.selectOption(other)
  await page.waitForTimeout(1500)
  await clear.click()
  await expect(page.getByText(/The stored layers were cleared while a geodatabase was being read/).first()).toBeVisible({ timeout: 15000 })
})
