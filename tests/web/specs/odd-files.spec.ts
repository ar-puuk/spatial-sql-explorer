// Files that are a little unusual open and say what is wrong, instead of failing or landing in the wrong place:
// names with quotes and brackets, text among the coordinates, a projection without a code, a feed without colors.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect, type Page } from '@playwright/test'
import { unzipSync, zipSync } from 'fflate'
import { fixture, openFile, rowCount } from './helpers'

const own = (name: string): string => path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures', name)
const temp = (name: string, data: string | Uint8Array): string => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'se-odd-')), name)
  fs.writeFileSync(file, data)
  return file
}
const raw = <T>(page: Page, sql: string): Promise<T[]> =>
  page.evaluate((s) => (window as unknown as { __spatialExplorerE2E: { runRaw(s: string): Promise<never> } }).__spatialExplorerE2E.runRaw(s), sql)

const CSV = 'name,lon,lat\na,-111.9,40.7\nb,-111.8,40.8\n'

test.describe('file names with a quote or brackets', () => {
  for (const name of ["o'brien.csv", 'sites [final].csv', "o'brien.parquet", "o'brien.geojson", 'sites [final].geojson']) {
    test(name, async ({ page }) => {
      const data = name.endsWith('.csv')
        ? CSV
        : name.endsWith('.parquet')
          ? fs.readFileSync(own('custom-crs.parquet'))
          : JSON.stringify({ type: 'FeatureCollection', features: [0, 1].map((i) => ({ type: 'Feature', properties: { i }, geometry: { type: 'Point', coordinates: [-111 - i, 40] } })) })
      await openFile(page, temp(name, data), '?e2e=1')
      expect(await rowCount(page)).toBe(2)
    })
  }
})

test.describe('rows without a usable place', () => {
  const cases: Array<[string, string]> = [
    ['text in a coordinate column', 'name,lon,lat\na,-111.9,40.7\nb,N/A,N/A\nc,-111.8,40.8\n'],
    ['text in a coordinate column, far down', `name,lon,lat\n${Array.from({ length: 25000 }, (_, i) => `p${i},${-111 - i / 1e5},40`).join('\n')}\nlast,N/A,40\n`],
    ['a broken WKT', 'name,wkt\na,POINT(-111.9 40.7)\nb,not a shape\nc,POINT(-111.8 40.8)\n'],
  ]
  for (const [title, csv] of cases) {
    test(title, async ({ page }) => {
      await openFile(page, temp('sites.csv', csv), '?e2e=1')
      await expect(page.getByText('1 row has no geometry and is not drawn.')).toBeVisible()
      const [r] = await raw<{ n: number; drawn: number }>(page, 'SELECT count(*)::INTEGER AS n, count(geom)::INTEGER AS drawn FROM layer')
      expect(r.n).toBe(csv.trim().split('\n').length - 1)
      expect(r.drawn).toBe(r.n - 1)
    })
  }
})

test('a projection without an EPSG code is named, and not taken for its base system', async ({ page }) => {
  await openFile(page, own('custom-crs.parquet'), '?e2e=1')
  await expect(page.getByText("This file's coordinate system (My Albers) has no EPSG code")).toBeVisible()
})

test('a bounding box that is not numbers is left aside', async ({ page }) => {
  await openFile(page, own('bbox-not-numbers.parquet'), '?e2e=1')
  expect(await rowCount(page)).toBe(2)
})

test('a transit feed without the optional columns', async ({ page }) => {
  test.setTimeout(120000)
  const files = unzipSync(new Uint8Array(fs.readFileSync(fixture('gtfs-mini.zip'))))
  const without = (name: string, columns: string[]): void => {
    const key = Object.keys(files).find((n) => n.endsWith(name))!
    const rows = new TextDecoder().decode(files[key]).trim().split(/\r?\n/).map((l) => l.split(','))
    const keep = rows[0].map((h, i) => (columns.includes(h.trim()) ? -1 : i)).filter((i) => i >= 0)
    files[key] = new TextEncoder().encode(rows.map((r) => keep.map((i) => r[i] ?? '').join(',')).join('\n') + '\n')
  }
  without('routes.txt', ['route_color', 'route_short_name'])
  without('stops.txt', ['stop_name'])
  await openFile(page, temp('feed.zip', zipSync(files)), '?e2e=1')
  const [r] = await raw<{ n: number; colors: string }>(page, "SELECT count(*)::INTEGER AS n, string_agg(DISTINCT color, ' ') AS colors FROM layer")
  expect(r).toEqual({ n: 3, colors: '#888888' })
  expect(await raw(page, 'SELECT count(name)::INTEGER AS named FROM feed.stops')).toEqual([{ named: 5 }])
})
