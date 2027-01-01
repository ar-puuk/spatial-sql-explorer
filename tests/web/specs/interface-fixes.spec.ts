// Things that looked available and did nothing, or failed without a word (audit 2026-12-31).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'
import { fixture, grid, openFile, rowCount } from './helpers'

const hook = <T>(page: Page, name: string, ...args: unknown[]): Promise<T> =>
  page.evaluate(([n, a]) => (window as unknown as { __spatialExplorerE2E: Record<string, (...x: unknown[]) => unknown> }).__spatialExplorerE2E[n as string](...(a as unknown[])), [name, args] as const) as Promise<T>

async function openRaster(page: Page, name: string): Promise<void> {
  await page.route('https://tiles.openfreemap.org/styles/**', (route) =>
    route.fulfill({ json: { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#ddd' } }] } })
  )
  await page.goto('/?e2e=1')
  await page.locator('input[type="file"]').setInputFiles(fixture(`raster/${name}`))
  await page.locator('.canvas-host[data-raster-ready]').waitFor({ state: 'attached', timeout: 90000 })
}
async function middle(page: Page): Promise<{ x: number; y: number }> {
  const b = (await page.locator('.canvas-host').boundingBox())!
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
}
const corner = (page: Page) => page.locator('.map-view .corner')
const tools = (page: Page, purpose: string) => page.getByRole('group', { name: `${purpose} tools` })
async function pick(page: Page, purpose: string, tool: string): Promise<void> {
  await corner(page).getByRole('button', { name: purpose, exact: true }).click()
  await tools(page, purpose).getByRole('button', { name: tool, exact: true }).click()
}
async function rectangle(page: Page, dx = 60, dy = 50): Promise<void> {
  const { x, y } = await middle(page)
  await page.mouse.move(x - dx, y - dy)
  await page.mouse.click(x - dx, y - dy)
  await page.waitForTimeout(100)
  await page.mouse.move(x + dx, y + dy, { steps: 6 })
  await page.waitForTimeout(100)
  await page.mouse.click(x + dx, y + dy)
}

test('a freehand line gives a profile', async ({ page }) => {
  await openRaster(page, 'dem-utm12.tif')
  await pick(page, 'Profile', 'Freehand')
  const { x, y } = await middle(page)
  await page.mouse.move(x - 90, y - 20)
  await page.mouse.click(x - 90, y - 20)
  for (let i = 1; i <= 12; i++) {
    await page.mouse.move(x - 90 + i * 15, y - 20 + Math.sin(i) * 12, { steps: 3 })
    await page.waitForTimeout(20)
  }
  await page.mouse.click(x + 90, y - 20 + Math.sin(12) * 12)
  await expect(page.getByRole('slider', { name: /Position along the profile/ })).toBeVisible({ timeout: 20000 })
})

test('a band drawn in two channels is listed once in Statistics', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await openRaster(page, 'ortho-rgb.tif')
  await page.getByRole('button', { name: 'Style', exact: true }).click()
  const red = page.getByRole('button', { name: 'Red band' })
  await red.click()
  await page.getByRole('option').nth(1).click()
  await pick(page, 'Area statistics', 'Rectangle')
  await rectangle(page)
  await expect(page.getByRole('table', { name: 'Statistics per band' })).toBeVisible({ timeout: 20000 })
  await expect(page.getByRole('table', { name: 'Statistics per band' }).locator('thead th')).toHaveCount(3)
  expect(errors).toEqual([])
})

test('a raster goes on drawing and answering after its worker failed', async ({ page }) => {
  await page.addInitScript(() => {
    const made: Worker[] = []
    const Real = window.Worker
    window.Worker = class extends Real {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        made.push(this)
      }
    }
    ;(window as unknown as { crashWorkers(): number }).crashWorkers = () => {
      const all = made.splice(0)
      for (const w of all) {
        w.terminate()
        w.dispatchEvent(new ErrorEvent('error', { message: 'out of memory' }))
      }
      return all.length
    }
  })
  await openRaster(page, 'dem-utm12.tif')
  expect(await page.evaluate(() => (window as unknown as { crashWorkers(): number }).crashWorkers())).toBeGreaterThan(0)
  await pick(page, 'Area statistics', 'Rectangle')
  await rectangle(page)
  await expect(page.getByRole('table', { name: 'Statistics per band' })).toBeVisible({ timeout: 30000 })
  // And the next raster opens.
  await page.locator('input[type="file"]').setInputFiles(fixture('raster/ortho-rgb.tif'))
  await expect(page.getByText('ortho-rgb.tif').first()).toBeVisible()
  await page.locator('.canvas-host[data-raster-ready]').waitFor({ state: 'attached', timeout: 60000 })
})

test('a save that fails says so', async ({ page }) => {
  await openRaster(page, 'dem-utm12.tif')
  await pick(page, 'Area statistics', 'Rectangle')
  await rectangle(page)
  await expect(page.getByRole('table', { name: 'Statistics per band' })).toBeVisible({ timeout: 20000 })
  await page.evaluate(() => {
    const fail = () => {
      throw new Error('The disk is full.')
    }
    URL.createObjectURL = fail
    ;(window as unknown as { showSaveFilePicker: unknown }).showSaveFilePicker = async () => fail()
  })
  await page.getByRole('button', { name: 'Save as' }).click()
  await page.getByRole('menuitem', { name: /Statistics \(CSV\)/ }).click()
  await expect(page.getByText(/Could not save .*area-statistics\.csv: The disk is full/)).toBeVisible()
})

test('a dialog that cannot be fetched says so', async ({ page }) => {
  await page.route(/assets\/PrintComposer-.*\.js/, (r) => r.abort())
  await openFile(page, fixture('sample.geojson'), '?e2e=1')
  await page.getByRole('button', { name: 'Print map…' }).click()
  await expect(page.getByText(/could not be loaded/)).toBeVisible()
})

test('the table headers work from the keyboard: Enter sorts, a filter takes spaces', async ({ page }) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'se-keys-')), 'cities.geojson')
  const names = ['Ogden', 'New York', 'Provo', 'Newark']
  fs.writeFileSync(file, JSON.stringify({ type: 'FeatureCollection', features: names.map((name, i) => ({ type: 'Feature', properties: { name }, geometry: { type: 'Point', coordinates: [i, i] } })) }))
  await openFile(page, file)
  const filter = grid(page).getByLabel('Filter name')
  await filter.click()
  await page.keyboard.type('New York', { delay: 20 })
  await expect(filter).toHaveValue('New York')
  await expect.poll(() => rowCount(page)).toBe(1)
  await filter.fill('')
  await expect.poll(() => rowCount(page)).toBe(4)
  await grid(page).getByRole('button', { name: /^name/ }).first().focus()
  await page.keyboard.press('Enter')
  await expect(grid(page).locator('tbody tr').filter({ hasText: /Ogden|York|Provo|Newark/ }).first()).toContainText('New York')
})

test('the Print dialog holds the focus from the start and after an export, and Escape closes it', async ({ page }) => {
  await openFile(page, fixture('sample.geojson'), '?e2e=1')
  const dialog = page.getByRole('dialog', { name: 'Print map' })
  const inside = () => dialog.evaluate((d) => d.contains(document.activeElement))
  await page.getByRole('button', { name: 'Print map…' }).click()
  const png = dialog.getByRole('button', { name: 'Export PNG' })
  await expect(png).toBeEnabled({ timeout: 30000 })
  await expect(png).toBeFocused()
  await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')])
  await expect(png).toBeEnabled()
  await expect(png).toBeFocused()
  await page.keyboard.press('Tab')
  expect(await inside()).toBe(true)
  await page.keyboard.press('Shift+Tab')
  await expect(png).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('an atlas being made can be stopped, and its settings are fixed meanwhile', async ({ page }) => {
  test.setTimeout(120000)
  await page.route('https://tiles.openfreemap.org/**', (r) => r.abort())
  await openFile(page, fixture('world-boundaries.geojson'), '?e2e=1')
  await page.getByRole('button', { name: 'Print map…' }).click()
  const dialog = page.getByRole('dialog', { name: 'Print map' })
  await dialog.getByRole('switch', { name: 'Generate a multi-page map series' }).click()
  const zip = dialog.getByRole('button', { name: 'Export PNG ZIP' })
  await expect(zip).toBeEnabled({ timeout: 40000 })
  let saved = false
  page.on('download', () => (saved = true))
  await zip.click()
  const stop = dialog.getByRole('button', { name: 'Stop' })
  await expect(stop).toBeVisible()
  expect(await dialog.getByRole('textbox', { name: 'Title', exact: true }).evaluate((el) => !!el.closest('[inert]'))).toBe(true)
  await stop.click()
  await expect(zip).toBeEnabled({ timeout: 30000 })
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  expect(saved).toBe(false)
})

test('Undo and Redo work on finished shapes', async ({ page }) => {
  await openFile(page, fixture('world-boundaries.geojson'), '?e2e=1')
  await hook(page, 'jumpTo', -100, 40, 3)
  await page.waitForTimeout(800)
  await pick(page, 'Draw', 'Rectangle')
  const bar = page.getByRole('group', { name: 'Drawn shapes' })
  const labels = page.locator('.map-view .shape-label')
  await rectangle(page)
  await expect(labels).toHaveCount(1)
  await rectangle(page, 110, 90)
  await expect(labels).toHaveCount(2)
  const undo = tools(page, 'Draw').getByRole('button', { name: 'Undo', exact: true })
  const redo = tools(page, 'Draw').getByRole('button', { name: 'Redo', exact: true })
  await undo.click()
  await expect(labels).toHaveCount(1)
  await undo.click()
  await expect(bar).toHaveCount(0)
  await redo.click()
  await redo.click()
  await expect(labels).toHaveCount(2)
  // A deleted shape comes back too.
  await tools(page, 'Draw').getByRole('button', { name: 'Edit shapes', exact: true }).click()
  const { x, y } = await middle(page)
  await page.mouse.click(x, y)
  await tools(page, 'Draw').getByRole('button', { name: 'Delete selected shape' }).click()
  await expect(labels).toHaveCount(1)
  await undo.click()
  await expect(labels).toHaveCount(2)
})

test('the selected row stays highlighted on the map after Load all', async ({ page }) => {
  await page.route('https://tiles.openfreemap.org/**', (r) => r.abort())
  await openFile(page, fixture('world-boundaries.geojson'), '?e2e=1&tileRows=10')
  await expect.poll(async () => (await hook<{ mode: string }>(page, 'drawState')).mode).toBe('tiles')
  // By keyboard: the row is selected and not ticked (a ticked row has a highlight of its own).
  await grid(page).focus()
  await page.keyboard.press('ArrowDown')
  await expect(grid(page).locator('tr[aria-selected="true"]')).toHaveCount(1)
  await page.locator('.status-bar').getByRole('button', { name: 'Load all' }).click()
  await expect.poll(async () => (await hook<{ mode: string }>(page, 'drawState')).mode).toBe('geojson')
  // Afghanistan, the first row.
  await hook(page, 'jumpTo', 66, 34, 4)
  await page.waitForTimeout(1500)
  const picture = async () => (await hook<{ base64: string }>(page, 'captureMap', 1, false)).base64
  const selected = await picture()
  expect(await picture()).toBe(selected)
  await grid(page).focus()
  await page.keyboard.press('Escape')
  await expect(grid(page).locator('tr[aria-selected="true"]')).toHaveCount(0)
  await page.waitForTimeout(500)
  expect(await picture()).not.toBe(selected)
})
