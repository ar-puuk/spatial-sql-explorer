// Nothing of an earlier result, query, style or file is left in a later one.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'
import { chooseStyleType, editor, fixture, grid, openFile, openStyle, rowCount, runQuery, setQuery, showSql, writeParcels, writePoints } from './helpers'

const e2e = <T>(page: Page, fn: string, ...args: unknown[]): Promise<T> =>
  page.evaluate(([f, a]) => (window as unknown as { __spatialExplorerE2E: Record<string, (...x: unknown[]) => unknown> }).__spatialExplorerE2E[f as string](...(a as unknown[])) as never, [fn, args] as const)
const points = (rows: Array<Record<string, unknown>>, name = 'points.geojson'): string => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'se-stale-')), name)
  const features = rows.map((properties, i) => ({ type: 'Feature', properties, geometry: { type: 'Point', coordinates: [-111 - (i % 50) / 100, 40 + Math.floor(i / 50) / 100] } }))
  fs.writeFileSync(file, JSON.stringify({ type: 'FeatureCollection', features }))
  return file
}
const legend = (page: Page) => page.getByRole('region', { name: 'Legend' })

test('a big query that fails part way leaves the result on show working', async ({ page }) => {
  await openFile(page, points(Array.from({ length: 200 }, (_, i) => ({ n: i }))), '?e2e=1&materializeCap=20')
  await runQuery(page, 'SELECT n, n * 2 AS twice, geom FROM layer WHERE n < 12')
  await expect.poll(() => rowCount(page)).toBe(12)
  // The first rows are fine; a later one fails once the whole result is measured.
  await runQuery(page, "SELECT n, CASE WHEN n > 150 THEN ST_GeomFromText('not a shape ' || n) ELSE geom END AS geom FROM layer")
  await page.getByRole('tab', { name: 'Table' }).click()
  await page.getByRole('textbox', { name: 'Filter twice' }).fill('20')
  await expect.poll(() => rowCount(page)).toBe(1)
  await expect(grid(page)).toContainText('10')
})

test('changing the result CRS keeps what is being typed', async ({ page }) => {
  await openFile(page, points([{ n: 1 }, { n: 2 }]), '?e2e=1')
  await runQuery(page, 'SELECT n, geom FROM layer WHERE n = 2')
  await expect.poll(() => rowCount(page)).toBe(1)
  await setQuery(page, 'SELECT 1 AS half_written FROM')
  await page.getByRole('button', { name: /Result CRS/ }).click()
  const pop = page.getByRole('dialog', { name: 'Result CRS' })
  await pop.getByRole('textbox').fill('4269')
  await pop.getByRole('textbox').press('Enter')
  // The run that follows shows its table; the chip and the editor are on the SQL tab.
  await expect(async () => {
    await showSql(page)
    await expect(page.getByRole('button', { name: /Result CRS/ })).toContainText('4269', { timeout: 1000 })
  }).toPass({ timeout: 20000 })
  await expect(editor(page)).toContainText('half_written')
  expect(await rowCount(page)).toBe(1)
})

test('a row can be left out of a large "select all"', async ({ page }) => {
  test.setTimeout(120000)
  await openFile(page, writePoints(60000), '?e2e=1')
  await page.getByRole('checkbox', { name: 'Select all matching rows' }).check()
  await page.getByRole('checkbox', { name: 'Select row 3', exact: true }).uncheck()
  await expect.poll(async () => (await e2e<{ count: number }>(page, 'selectionState')).count, { timeout: 20000 }).toBe(59999)
})

for (const tool of [
  { button: 'Bin into cells…', dialog: 'Bin into cells' },
  { button: 'Dot density…', dialog: 'Dot density' },
]) {
  test(`${tool.dialog}: Cancel gives the style back, and another file closes the dialog`, async ({ page }) => {
    test.setTimeout(120000)
    await openFile(page, writeParcels(300), '?e2e=1')
    await openStyle(page)
    await chooseStyleType(page, 'Categorized')
    await expect(legend(page)).toBeVisible()
    const style = JSON.stringify(await e2e(page, 'styleState'))
    await page.getByRole('button', { name: tool.button }).click()
    const dialog = page.getByRole('dialog', { name: tool.dialog })
    await expect(dialog).toBeVisible()
    await expect.poll(() => page.evaluate(() => JSON.stringify((window as unknown as { __spatialExplorerE2E: { styleState(): unknown } }).__spatialExplorerE2E.styleState())), { timeout: 30000 }).not.toBe(style)
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
    await expect.poll(async () => JSON.stringify(await e2e(page, 'styleState')), { timeout: 20000 }).toBe(style)
    await expect.poll(async () => (await e2e<{ rendered: number }>(page, 'filterState')).rendered).toBe(300)
    expect(JSON.stringify(await e2e(page, 'styleState'))).toBe(style)
    await page.getByRole('button', { name: tool.button }).click()
    await expect(dialog).toBeVisible()
    await page.locator('input[type="file"]').setInputFiles(points([{ n: 1 }, { n: 2 }]))
    await expect.poll(() => rowCount(page), { timeout: 30000 }).toBe(2)
    await expect(dialog).toBeHidden()
  })
}

test('search values of one file are not offered in the next', async ({ page }) => {
  await openFile(page, points([{ name: 'Alpha Street' }, { name: 'Beta' }]), '?e2e=1')
  const box = page.getByRole('combobox', { name: 'Search' })
  await box.fill('alpha')
  await expect(page.getByRole('option', { name: /Alpha Street/ })).toBeVisible()
  await page.locator('input[type="file"]').setInputFiles(points([{ name: 'Gamma' }, { name: 'Delta' }, { name: 'Eta' }], 'other.geojson'))
  await expect.poll(() => rowCount(page), { timeout: 30000 }).toBe(3)
  await box.click()
  await expect(page.getByRole('option', { name: /Alpha Street/ })).toHaveCount(0)
})

test.describe('styles', () => {
  const kinds = [
    { type: 'DOUBLE', sql: 'v::DOUBLE', labels: ['1', '1.5', '2'] },
    { type: 'DECIMAL', sql: 'v::DECIMAL(6,2)', labels: ['1', '1.5', '2'] },
    { type: 'DATE', sql: "DATE '2024-01-01' + (v * 2)::INTEGER", labels: ['2024-01-03', '2024-01-04', '2024-01-05'] },
  ]
  for (const k of kinds) {
    for (const [mode, search] of [
      ['in memory', '?e2e=1'],
      ['in memory, counted by the engine', '?e2e=1&jenksSample=50'],
      ['tiles', '?e2e=1&tileRows=10'],
      ['tiles, counted by the engine', '?e2e=1&tileRows=10&jenksSample=50'],
    ]) {
      test(`categories of a ${k.type} column are drawn and counted as the same values (${mode})`, async ({ page }) => {
        await openFile(page, points(Array.from({ length: 300 }, (_, i) => ({ v: [1, 1.5, 2][i % 3] }))), search)
        await openStyle(page)
        await runQuery(page, `SELECT ${k.sql} AS v, geom FROM layer`)
        await chooseStyleType(page, 'Categorized')
        for (const label of k.labels) await expect(legend(page)).toContainText(new RegExp(`(^|\\s|\\))${label.replace('.', '\\.')}\\s+100(\\s|$)`))
        // Every point is in a category: none has the color of "other values".
        const colors = (): Promise<string[]> =>
          page.locator('.canvas-host').evaluate((el) => {
            const map = (el as unknown as { seMap: { getLayer(id: string): unknown; queryRenderedFeatures(o: object): Array<{ layer: { paint: Record<string, unknown> } }> } }).seMap
            const list = map.getLayer('se-circle') ? map.queryRenderedFeatures({ layers: ['se-circle'] }) : []
            return [...new Set(list.map((f) => JSON.stringify(f.layer.paint['circle-color'])))]
          })
        await expect.poll(async () => (await colors()).length, { timeout: 20000 }).toBe(3)
      })
    }
  }

  test('one row an expression fails on does not lose the style', async ({ page }) => {
    await openFile(page, points([...Array.from({ length: 30 }, (_, i) => ({ lanes: String(i % 5) })), { lanes: 'unknown' }]), '?e2e=1')
    await openStyle(page)
    await chooseStyleType(page, 'Rules')
    const first = page.getByRole('textbox', { name: /^Condition of / }).first()
    await first.fill('CAST(lanes AS INTEGER) >= 3')
    await first.press('Enter')
    await expect(legend(page)).toContainText(/\s12(\s|$)/, { timeout: 15000 })
  })
})
