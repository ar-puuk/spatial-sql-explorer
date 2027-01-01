// What a written file holds for values its format has no word for: NaN and infinity in JSON, several points in an X/Y
// file, heights in a 2D format; and dot density over a column with a NaN.
import { test, expect, type Page } from '@playwright/test'
import { exportDialog, exportVia, fixture, openFile, openQueryPanel, runQuery, showSql, status } from './helpers'
import { dotQuerySql, dotTotalsSql } from '../../../packages/core/src/dots/dotSql'
import { blockSql } from '../../../packages/core/src/printBlocks'

const SQL = `SELECT * FROM (VALUES
  (1, 'nan'::DOUBLE, [1.5, 'inf'::DOUBLE, -2.0], {'t': 'x,NaN "q" -Infinity', 'v': '-inf'::DOUBLE}, ST_GeomFromText('POINT Z (1 2 30)')),
  (2, 2.5, [0.1], {'t': 'plain', 'v': 7.0}, ST_GeomFromText('MULTIPOINT (3 4)')),
  (3, 'inf'::DOUBLE, NULL, NULL, ST_GeomFromText('MULTIPOINT (0 0, 2 4)'))) t(id, d, list, st, geom)`

async function open(page: Page): Promise<void> {
  await page.route('https://tiles.openfreemap.org/**', (r) => r.abort())
  await openFile(page, fixture('sample.geojson'), '?e2e=1')
  await openQueryPanel(page)
  await showSql(page)
  await runQuery(page, SQL)
  await expect(status(page)).toContainText('✓ 3 rows')
}
const saidOnSave = (page: Page) => exportDialog(page)

const properties = { d: [null, 2.5, null], list: [[1.5, null, -2], [0.1], null], st: [{ t: 'x,NaN "q" -Infinity', v: null }, { t: 'plain', v: 7 }, null] }

test('GeoJSON, newline-delimited GeoJSON and JSON write NaN and infinity as null, also inside nested values', async ({ page }) => {
  test.setTimeout(120000)
  await open(page)
  const fc = JSON.parse((await exportVia(page, { format: 'GeoJSON' })).bytes.toString('utf8')) as { features: Array<{ properties: Record<string, unknown> }> }
  const lines = (await exportVia(page, { format: 'GeoJSON (newline-delimited)' })).bytes.toString('utf8').trim().split('\n').map((l) => JSON.parse(l) as { properties: Record<string, unknown> })
  for (const features of [fc.features, lines]) {
    for (const [name, want] of Object.entries(properties)) expect(features.map((f) => f.properties[name]), name).toEqual(want)
  }
  await exportDialog(page).getByLabel(/Include geometry|With geometry/).uncheck().catch(() => exportDialog(page).getByRole('switch', { name: /geometry/i }).click())
  const json = JSON.parse((await exportVia(page, { format: 'JSON' })).bytes.toString('utf8')) as Array<Record<string, unknown>>
  for (const [name, want] of Object.entries(properties)) expect(json.map((r) => r[name]), name).toEqual(want)
})

test('CSV with X and Y takes multipoints: one point as it is, several as their center, and says so', async ({ page }) => {
  await open(page)
  const { bytes } = await exportVia(page, { format: 'CSV', geometry: 'X / Y columns' })
  const rows = bytes.toString('utf8').trim().split(/\r?\n/)
  expect(rows[0]).toMatch(/,x,y$/)
  expect(rows.slice(1).map((r) => r.split(',').slice(-2).map(Number))).toEqual([[1, 2], [3, 4], [1, 2]])
  await expect(saidOnSave(page)).toContainText('1 row holds several points: X and Y are their center.')
})

test('a 2D format says that heights are left out', async ({ page }) => {
  await open(page)
  await exportVia(page, { format: 'KML' })
  await expect(saidOnSave(page)).toContainText('1 shape has heights (Z), which this KML file leaves out.')
})

test('dot density and a chart leave a NaN or an infinity out instead of failing', async ({ page }) => {
  await open(page)
  const run = (sql: string) => page.evaluate((q) => (window as unknown as { __spatialExplorerE2E: { runRaw(s: string): Promise<Array<Record<string, unknown>>> } }).__spatialExplorerE2E.runRaw(q), sql)
  await run(`CREATE OR REPLACE TEMP TABLE squares AS SELECT * FROM (VALUES ('nan'::DOUBLE, 0), ('inf'::DOUBLE, 1), (500.0, 2)) t(pop, i), LATERAL (SELECT ST_MakeEnvelope(i, 0, i + 0.5, 0.5) AS geom)`)
  const facts = { geom: '"geom"', srid: 4326, columns: [{ name: 'pop', type: 'DOUBLE' }], source: 'squares' }
  const [dots] = await run(`SELECT count(*)::DOUBLE AS n FROM (${dotQuerySql({ columns: ['pop'], perDot: 100 }, facts)!.sql})`)
  expect(Number(dots.n)).toBe(5)
  const [total] = await run(dotTotalsSql(['pop'], { source: 'squares' })!)
  expect(Number(total.t0)).toBe(500)
  const groups = await run(blockSql({ kind: 'groups', category: 'i', valueField: 'pop', aggregation: 'sum', mode: 'all', bbox: null }, 'squares', null, null).main)
  expect(groups.map((g) => [g.label, Number(g.s)])).toEqual([['2', 500]])
})
