// What the map, the table and an export show must be the open file's own
// rows: a style file can't change them, an export holds the rows on show,
// two opens don't mix, and large totals are numbers.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'
import { exportDialog, exportVia, fixture, grid, openFile, rowCount, runQuery } from './helpers'

const roads = fixture('roads-traffic.geojson')
const ROADS = 2000

const e2e = <T>(page: Page, fn: string, ...args: unknown[]): Promise<T> =>
  page.evaluate(([f, a]) => (window as unknown as { __spatialExplorerE2E: Record<string, (...x: unknown[]) => unknown> }).__spatialExplorerE2E[f as string](...(a as unknown[])) as never, [fn, args] as const)

/** A QGIS style with one rule whose condition is `filter`. */
const rulesQml = (filter: string): string => {
  const line = '<layer class="SimpleLine" enabled="1" locked="0" pass="0"><Option type="Map"><Option name="line_color" type="QString" value="255,0,0,255"/><Option name="line_width" type="QString" value="1"/></Option></layer>'
  const symbol = (n: number): string => `<symbol type="line" name="${n}" alpha="1" clip_to_extent="1" force_rhr="0">${line}</symbol>`
  return `<!DOCTYPE qgis PUBLIC 'http://mrcc.com/qgis.dtd' 'SYSTEM'><qgis version="3.34.0" styleCategories="Symbology"><renderer-v2 type="RuleRenderer" symbollevels="0" forceraster="0" enableorderby="0"><rules key="{r}"><rule filter="${filter}" key="{a}" label="busy" symbol="0"/><rule filter="ELSE" key="{b}" label="Everything else" symbol="1"/></rules><symbols>${symbol(0)}${symbol(1)}</symbols></renderer-v2></qgis>`
}

test.describe('a style file beside the data', () => {
  const total = async (page: Page): Promise<number> => (await e2e<Array<{ s: number }>>(page, 'runRaw', 'SELECT sum(aadt)::INTEGER AS s FROM layer'))[0].s

  async function openStyled(page: Page, filter: string): Promise<void> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'se-style-'))
    const qml = path.join(dir, 'roads-traffic.qml')
    fs.writeFileSync(qml, rulesQml(filter))
    await openFile(page, [roads, qml], '?e2e=1')
    await expect(page.locator('.map-view .legend')).toContainText('busy')
  }

  test('styles the map, and a condition hiding a second statement changes nothing', async ({ page }) => {
    await openStyled(page, 'aadt &gt; 5000')
    const before = await total(page)
    expect(before).toBeGreaterThan(0)
    for (const hidden of [
      'true --&#13;) AS v FROM layer; UPDATE __se_source SET aadt = 0; --',
      "$é$ ' $é$ = '') AS v FROM layer; UPDATE __se_source SET aadt = 0; -- '",
    ]) {
      await openStyled(page, hidden)
      await page.waitForTimeout(1000)
      expect(await total(page)).toBe(before)
    }
  })
})

test('EXPLAIN explains a query, and runs nothing else', async ({ page }) => {
  await openFile(page, roads, '?e2e=1')
  await runQuery(page, 'EXPLAIN ANALYZE DELETE FROM __se_source WHERE __se_rowid > 5')
  await expect(page.getByText("Spatial Explorer doesn't modify data").first()).toBeVisible()
  expect(await e2e(page, 'runRaw', 'SELECT count(*)::INTEGER AS n FROM layer')).toEqual([{ n: ROADS }])
  await runQuery(page, 'EXPLAIN ANALYZE SELECT count(*) FROM layer')
  await expect(grid(page)).toContainText('explain_value')
})

test.describe('totals and decimals', () => {
  test('a sum of integers and a DECIMAL column are numbers in the table', async ({ page }) => {
    await openFile(page, roads, '?e2e=1')
    await runQuery(page, 'SELECT functional_class, sum(aadt) AS total, (-1.25)::DECIMAL(5,2) AS d, 123456789012345678901::HUGEINT AS big, [1.5::DECIMAL(5,2)] AS list, \'ab\'::BLOB AS bytes FROM layer GROUP BY 1')
    const cells = grid(page).getByRole('gridcell')
    await expect(cells.filter({ hasText: '-1.25' }).first()).toBeVisible()
    await expect(cells.filter({ hasText: '123456789012345678901' }).first()).toBeVisible()
    await expect(cells.filter({ hasText: '[1.5]' }).first()).toBeVisible()
    // Only the real BLOB column is shown as bytes.
    await expect(grid(page)).toContainText('<2 bytes>')
    await expect(grid(page)).not.toContainText('<16 bytes>')
  })
})

test('Filter by shape: the table, the count and the exported file agree', async ({ page }) => {
  await openFile(page, roads, '?e2e=1')
  const b = (await page.locator('.canvas-host').boundingBox())!
  const [cx, cy] = [b.x + b.width / 2, b.y + b.height / 2]
  await page.locator('.map-view .corner').getByRole('button', { name: 'Draw', exact: true }).click()
  await page.getByRole('group', { name: 'Draw tools' }).getByRole('button', { name: 'Rectangle', exact: true }).click()
  await page.mouse.click(cx - 60, cy - 60)
  await page.waitForTimeout(80)
  await page.mouse.move(cx + 60, cy + 60, { steps: 6 })
  await page.waitForTimeout(80)
  await page.mouse.click(cx + 60, cy + 60)
  await page.getByRole('group', { name: 'Drawn shapes' }).getByRole('button', { name: 'Filter' }).click()
  const count = page.locator('.drawer-header > .count')
  await expect(count).toHaveText(/^[\d,]+ of 2,000 rows$/)
  const matching = Number(/^([\d,]+) of/.exec(await count.innerText())?.[1].replace(/,/g, ''))
  expect(matching).toBeGreaterThan(0)
  expect(matching).toBeLessThan(ROADS)
  await expect.poll(() => rowCount(page)).toBe(matching)

  await page.locator('[role="grid"][aria-label="Attribute table"] thead input[type="checkbox"]').first().click()
  for (const [scope, rows] of [['Filtered', matching], ['Selected', matching], ['All', ROADS]] as const) {
    if (!(await exportDialog(page).isVisible())) await page.getByRole('button', { name: 'Export data…' }).click()
    await exportDialog(page).getByRole('radio', { name: `${scope} (${rows.toLocaleString('en-US')})` }).click()
    const { bytes } = await exportVia(page, { format: 'GeoJSON' })
    expect((JSON.parse(bytes.toString('utf8')) as { features: unknown[] }).features, scope).toHaveLength(rows)
  }
})

test('Selected exports exactly the ticked rows, also one a later filter hides', async ({ page }) => {
  await openFile(page, roads, '?e2e=1')
  const boxes = grid(page).locator('tbody input[type="checkbox"]')
  await boxes.nth(0).click()
  await boxes.nth(1).click()
  await expect(page.getByRole('group', { name: 'Selection' })).toContainText('2 selected')
  await grid(page).getByRole('textbox', { name: 'Filter id', exact: true }).fill('1')
  await expect(page.locator('.drawer-header > .count')).toHaveText(/ of 2,000 rows$/)
  await page.getByRole('button', { name: 'Export data…' }).click()
  await exportDialog(page).getByRole('radio', { name: 'Selected (2)' }).click()
  const { bytes } = await exportVia(page, { format: 'GeoJSON' })
  const ids = (JSON.parse(bytes.toString('utf8')) as { features: Array<{ properties: { id: number } }> }).features.map((f) => f.properties.id)
  expect(ids).toEqual([1, 2])
})

test.describe('a file opened while another is still opening', () => {
  const input = (page: Page) => page.locator('input[type="file"]').first()

  /** The last file chosen is the one that is open: its name, its rows, its columns. */
  async function expectRoads(page: Page): Promise<void> {
    await expect.poll(() => rowCount(page).catch(() => -1), { timeout: 60000 }).toBe(ROADS)
    await expect(page.locator('header').first()).toContainText('roads-traffic')
    await expect(grid(page)).toContainText('aadt')
    // And stays so: nothing of the first file arrives late (its cancel gives up after 2 s).
    await page.waitForTimeout(3000)
    expect(await rowCount(page)).toBe(ROADS)
    const rows = await e2e<Array<{ n: number | bigint }>>(page, 'runRaw', 'SELECT count(*)::INTEGER AS n FROM layer WHERE aadt IS NULL OR aadt >= 0')
    expect(Number(rows[0].n)).toBe(ROADS)
    await expect(page.getByRole('dialog')).toHaveCount(0)
  }

  for (const delay of [0, 400, 600, 1200]) {
    test(`a geodatabase, then a GeoJSON ${delay} ms later`, async ({ page }) => {
      await openFile(page, fixture('points.csv'), '?e2e=1')
      await input(page).setInputFiles(fixture('network.gdb.zip'))
      await page.waitForTimeout(delay)
      await input(page).setInputFiles(roads)
      await expectRoads(page)
    })
  }

  test('three in a row, and one that is asking a question', async ({ page }) => {
    await openFile(page, fixture('points.csv'), '?e2e=1')
    await input(page).setInputFiles(fixture('world-boundaries.geojson'))
    await input(page).setInputFiles(fixture('network.gdb.zip'))
    await input(page).setInputFiles(roads)
    await expectRoads(page)
    await input(page).setInputFiles(fixture('two-datasets.zip'))
    await expect(page.getByRole('dialog')).toBeVisible()
    await input(page).setInputFiles(roads)
    await expectRoads(page)
  })

  test('a raster, then a GeoJSON; and a GeoJSON, then a raster', async ({ page }) => {
    await openFile(page, fixture('points.csv'), '?e2e=1')
    // A striped file is converted first, which can't be stopped half way.
    await input(page).setInputFiles(fixture('raster/striped.tif'))
    await page.waitForTimeout(300)
    await input(page).setInputFiles(roads)
    await expectRoads(page)
    await input(page).setInputFiles(fixture('world-boundaries.geojson'))
    await input(page).setInputFiles(fixture('raster/dem-3857.tif'))
    await expect.poll(async () => (await e2e<{ kind: string }>(page, 'raster')).kind, { timeout: 30000 }).toBe('raster')
    await page.waitForTimeout(3000)
    expect((await e2e<{ kind: string }>(page, 'raster')).kind).toBe('raster')
    await expect(page.locator('header').first()).toContainText('dem-3857')
  })
})
