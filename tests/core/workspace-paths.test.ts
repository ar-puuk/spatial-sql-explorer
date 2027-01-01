// Spec 010 phase 9 (T063): workspace file paths in SQL, their rewrite to the
// engine paths, and error offsets mapped back (research.md S4: relative paths
// can't reach the engine as they are).
import { describe, expect, it } from 'vitest'
import { isWorkspacePath, pathLiterals, referencedPaths, rewritePaths } from '@spatial-explorer/core'

describe('referencedPaths', () => {
  it('finds a relative data file in a reader call', () => {
    expect(referencedPaths("SELECT * FROM ST_Read('data/a.shp')")).toEqual(['data/a.shp'])
  })
  it('leaves file-like values alone wherever a value can be', () => {
    const q = (sql: string) => pathLiterals(sql).filter((l) => l.asFile).map((l) => l.path)
    for (const sql of [
      "SELECT * FROM layer WHERE name = 'x.csv'",
      "SELECT * FROM layer WHERE name IN ('x.csv', 'y.csv')",
      "SELECT 'x.csv', 'y.csv' FROM layer",
      "SELECT * FROM layer WHERE name IS DISTINCT FROM 'x.csv'",
      "SELECT trim('.csv' FROM 'x.csv') FROM layer",
      "SELECT * FROM layer JOIN b ON b.f = 'x.csv'",
      "SELECT * FROM (VALUES ('x.csv'), ('y.csv')) t(f)",
      "SELECT list_contains(['x.csv', 'y.csv'], name) FROM layer",
    ])
      expect(q(sql), sql).toEqual([])
    // Only what follows the file in a reader's arguments is a value.
    expect(q("SELECT * FROM ST_Read('a.gpkg', layer = 'b.shp')")).toEqual(['a.gpkg'])
    expect(q("SELECT 'x.csv' AS f, * FROM 'a.parquet' WHERE g = 'x.csv'")).toEqual(['a.parquet'])
  })
  it('finds files in lists, FROM lists, subqueries and DESCRIBE', () => {
    expect(referencedPaths("SELECT * FROM read_parquet(['a.parquet', 'b.parquet'], union_by_name = true)")).toEqual(['a.parquet', 'b.parquet'])
    expect(referencedPaths("SELECT * FROM layer, 'a.parquet' b LEFT JOIN ('c.parquet' JOIN 'd.parquet' USING (id)) ON true")).toEqual(['a.parquet', 'c.parquet', 'd.parquet'])
    expect(referencedPaths("WITH x AS (FROM 'a.csv') SELECT * FROM x WHERE id IN (SELECT id FROM 'b.csv')")).toEqual(['a.csv', 'b.csv'])
    expect(referencedPaths("SUMMARIZE 'a.csv'")).toEqual(['a.csv'])
  })
  it('marks reader arguments and FROM/JOIN file tables as files', () => {
    const l = pathLiterals("SELECT * FROM 'b.parquet' JOIN read_csv_auto('c.csv') USING (id)")
    expect(l.map((x) => [x.path, x.asFile])).toEqual([
      ['b.parquet', true],
      ['c.csv', true],
    ])
  })
  it('ignores absolute paths, parent folders, URLs and drive letters', () => {
    for (const p of ['/etc/passwd.csv', '../x.shp', 'a/../../x.shp', 'https://x.org/a.parquet', 'C:/data/a.csv', 's3://b/a.parquet', 'se-source/a.csv'])
      expect(isWorkspacePath(p), p).toBe(false)
    expect(referencedPaths("SELECT * FROM ST_Read('/etc/passwd.csv')")).toEqual([])
    expect(referencedPaths("SELECT * FROM ST_Read('../x.shp')")).toEqual([])
  })
  it('ignores literals in comments and non-data names', () => {
    expect(referencedPaths("-- ST_Read('a.shp')\nSELECT 'readme.md', /* 'b.gpkg' */ 1")).toEqual([])
  })
  it("unescapes '' in a path", () => {
    expect(referencedPaths("SELECT * FROM ST_Read('it''s.geojson')")).toEqual(["it's.geojson"])
  })
})

describe('rewritePaths', () => {
  const sql = "SELECT * FROM ST_Read('data/a.shp') WHERE x = 1 AND bogus"
  const r = rewritePaths(sql, new Set(['data/a.shp']))
  it('rewrites registered paths to /se-source/ws/', () => {
    expect(r.text).toBe("SELECT * FROM ST_Read('/se-source/ws/data/a.shp') WHERE x = 1 AND bogus")
  })
  it('maps offsets after a rewritten literal back to the original', () => {
    expect(sql.slice(r.toOriginal(r.text.indexOf('bogus')))).toBe('bogus')
    expect(r.toOriginal(r.text.indexOf('SELECT'))).toBe(0)
    // Inside the rewritten literal: its start.
    expect(r.toOriginal(r.text.indexOf('se-source'))).toBe(sql.indexOf("'data"))
  })
  it('leaves a value equal to a registered path as typed', () => {
    const both = "SELECT * FROM 'a.parquet' WHERE src = 'a.parquet'"
    expect(rewritePaths(both, new Set(['a.parquet'])).text).toBe("SELECT * FROM '/se-source/ws/a.parquet' WHERE src = 'a.parquet'")
  })
  it('leaves unregistered literals as they are', () => {
    expect(rewritePaths(sql, new Set()).text).toBe(sql)
  })
})
