// Runs an export plan on the query session's exclusive, cancellable
// connection (spec 005 research §1, §3, §7). Engine formats are written by
// DuckDB COPY into the in-memory file system under the already-allowed source
// directory, copied out, and always dropped. GeoParquet is written as WKB with
// our own `geo` metadata, because DuckDB's default makes QGIS read projected
// data as WGS84. Spec 010: GDAL's FlatGeobuf writer and the excel extension's
// xlsx writer are the engine's too; their files
// go through cleanEngineFile (a WASM bug prepends one byte).
import type { AsyncDuckDB, AsyncDuckDBConnection } from '@duckdb/duckdb-wasm'
import { SOURCE_DIR } from '../duckdbService.js'
import type { Geometry } from 'geojson'
import { quoteLiteral, singleRow, streamRows, yieldToUi } from '../query/util.js'
import { cleanEngineFile } from './engineFile.js'
import { exportFormat, XLSX_MAX_ROWS } from './formats.js'
import { writeGeoJson } from './geojson.js'
import { GEOJSON_JSON_PREFIX, type ExportPlan } from './plan.js'
import { projjsonFor, wktFor } from './projjson.js'
import { writerColumnsOf, type RowWriter } from './writers/common.js'
import { kmlWriter } from './writers/kml.js'
import { shapefileWriter } from './writers/shapefile.js'
import { geoPackageWriter } from './writers/geopackage.js'

export interface ExportHooks {
  /** Rows written so far, or null while an engine COPY runs (no row progress). */
  onProgress?(rowsWritten: number | null): void
}

/** Spec 008: what JS writers need from the shell. */
export interface ExportAssets {
  /** sql.js's wasm, for GeoPackage (research §3). */
  /** Spec 008 research §15: sql.js's wasm, downloaded and hash-checked on first use. */
  loadSqlWasm?: () => Promise<ArrayBuffer>
}

export interface ExportResult {
  bytes: Uint8Array
  rows: number
  /** The plan's notices, made exact where the run learned more (e.g. empty geometries). */
  notices: string[]
}

let counter = 0
/** In-memory target for one export; `__se_` names are protected from user DDL. */
export function exportTarget(extension: string): string {
  counter += 1
  return `${SOURCE_DIR}__se_export-${counter}${extension}`
}

/** COPY options per format (research §2/§3). */
export function copyOptions(format: ExportPlan['format'], geo?: string): string {
  if (format === 'csv') return '(FORMAT CSV, HEADER)'
  if (format === 'json') return '(FORMAT JSON, ARRAY true)'
  if (format === 'geojsonseq') return '(FORMAT JSON)'
  const kv = geo ? `, KV_METADATA {geo: '${geo.replace(/'/g, "''")}'}` : ''
  return `(FORMAT PARQUET, GEOPARQUET_VERSION 'NONE'${kv})`
}

/** GeoParquet geometry type names from ST_GeometryType's. */
const GEOPARQUET_TYPES: Record<string, string> = {
  POINT: 'Point',
  LINESTRING: 'LineString',
  POLYGON: 'Polygon',
  MULTIPOINT: 'MultiPoint',
  MULTILINESTRING: 'MultiLineString',
  MULTIPOLYGON: 'MultiPolygon',
  GEOMETRYCOLLECTION: 'GeometryCollection',
}

/** The GeoParquet 1.1 `geo` metadata for the exported geometry column. */
async function geoMetadata(db: AsyncDuckDB, conn: AsyncDuckDBConnection, plan: ExportPlan, isCancelled: () => boolean): Promise<string> {
  const g = `"${plan.geometryColumn}"`
  const stats = await singleRow<{ types: unknown; minx: number | null; miny: number | null; maxx: number | null; maxy: number | null }>(
    conn,
    `SELECT list(DISTINCT ST_GeometryType(geo)::VARCHAR) AS types, min(ST_XMin(geo)) AS minx, min(ST_YMin(geo)) AS miny, max(ST_XMax(geo)) AS maxx, max(ST_YMax(geo)) AS maxy
     FROM (SELECT ST_GeomFromWKB(${g}) AS geo FROM (${plan.sql}) WHERE ${g} IS NOT NULL)`,
    isCancelled
  )
  const raw = Array.isArray(stats.types) ? stats.types : ((stats.types as { toArray?: () => unknown[] } | null)?.toArray?.() ?? [])
  const types = [...new Set(raw.map((t) => GEOPARQUET_TYPES[String(t).toUpperCase()]).filter(Boolean))].sort()
  const column: Record<string, unknown> = { encoding: 'WKB', geometry_types: types }
  if (stats.minx !== null && stats.miny !== null && stats.maxx !== null && stats.maxy !== null) column.bbox = [stats.minx, stats.miny, stats.maxx, stats.maxy]
  // WGS84 lon/lat is GeoParquet's default (OGC:CRS84): no `crs` member.
  if (plan.crs.srid !== null && plan.crs.srid !== 4326) column.crs = await projjsonFor(db, conn, plan.crs.srid, isCancelled)
  return JSON.stringify({ version: '1.1.0', primary_column: plan.geometryColumn, columns: { [plan.geometryColumn as string]: column } })
}

/** Rows written without a geometry (missing or invalid in the source). */
async function emptyGeometries(conn: AsyncDuckDBConnection, plan: ExportPlan, isCancelled: () => boolean): Promise<number> {
  if (!plan.geometryColumn || plan.format === 'parquet') return 0
  if (!plan.includeGeometry) return 0
  const col = exportFormat(plan.format).writer === 'js' ? '"__se_geojson"' : plan.format === 'geojsonseq' ? 'geometry' : plan.format === 'csv' && plan.csvGeometry === 'xy' ? null : `"${plan.geometryColumn}"`
  if (!col) return 0 // X/Y: counted through the same CASE guard, reported by the plan
  const row = await singleRow<{ n: bigint | number }>(conn, `SELECT count(*) AS n FROM (${plan.sql}) WHERE ${col} IS NULL`, isCancelled)
  return Number(row.n)
}

/** Rows of an X/Y file whose geometry is more than one point. */
async function manyPointRows(conn: AsyncDuckDBConnection, plan: ExportPlan, isCancelled: () => boolean): Promise<number> {
  if (plan.format !== 'csv' || plan.csvGeometry !== 'xy' || !plan.includeGeometry || !plan.geometryColumn) return 0
  // The plan's own rows (narrowed to the filter or the selection), with the geometry as it is.
  const from = plan.sql.slice(`SELECT ${plan.select} FROM `.length)
  const row = await singleRow<{ n: bigint | number }>(conn, `SELECT count(*) AS n FROM ${from} WHERE ST_NPoints("${plan.geometryColumn.replace(/"/g, '""')}") > 1`, isCancelled)
  return Number(row.n)
}

/** Whether a shape has heights: its first place has more than two numbers. */
function hasHeights(g: Geometry): boolean {
  if (g.type === 'GeometryCollection') return g.geometries.some(hasHeights)
  let c: unknown = g.coordinates
  while (Array.isArray(c) && Array.isArray(c[0])) c = c[0]
  return Array.isArray(c) && c.length > 2
}

function exactNotices(plan: ExportPlan, empty: number): string[] {
  const generic = /^Rows without valid geometry|^\d+ rows? (has|have) no valid geometry/
  const rest = plan.notices.filter((n) => !generic.test(n))
  if (empty > 0) rest.push(`${empty} ${empty === 1 ? 'row has' : 'rows have'} no valid geometry: written with an empty geometry.`)
  return rest
}

/** The base name of the exported file, e.g. `parcels` (a GeoPackage table, a Shapefile's parts). */
const baseOf = (plan: ExportPlan): string => plan.layerName

/** A JS writer for the plan's format (spec 008 research §3). */
async function writerFor(db: AsyncDuckDB, conn: AsyncDuckDBConnection, plan: ExportPlan, assets: ExportAssets, isCancelled: () => boolean): Promise<RowWriter> {
  const columns = writerColumnsOf(plan.writerColumns)
  // Unknown CRS: the viewer assumed WGS84 (crsAssumed), so the files say so too.
  const srid = plan.crs.srid ?? 4326
  switch (plan.format) {
    case 'kml':
      return kmlWriter(columns, baseOf(plan))
    case 'shapefile':
      return shapefileWriter(columns, baseOf(plan), await wktFor(db, conn, srid, isCancelled).catch(() => null))
    case 'geopackage': {
      if (!assets.loadSqlWasm) throw new Error('GeoPackage export is not available in this build (sql.js is missing).')
      return geoPackageWriter(columns, {
        table: baseOf(plan),
        geometryColumn: plan.geometryColumn ?? 'geom',
        srid,
        wkt: await wktFor(db, conn, srid, isCancelled).catch(() => null),
        loadSqlWasm: assets.loadSqlWasm,
      })
    }
    default:
      throw new Error(`No writer for ${plan.format}.`)
  }
}

/**
 * Rows of the plan's SQL, fed to a JS writer batch by batch (the UI gets a
 * turn between batches). Geometry arrives as GeoJSON text, nested values as
 * JSON text under a marked name; both are parsed here.
 */
async function runWriter(conn: AsyncDuckDBConnection, plan: ExportPlan, writer: RowWriter, isCancelled: () => boolean, onProgress?: (rows: number) => void): Promise<{ bytes: Uint8Array; rows: number; empty: number; flattened: number }> {
  const keys = plan.writerColumns.map((c) => c.name)
  let rows = 0
  let empty = 0
  let flattened = 0
  await streamRows(conn, plan.sql, isCancelled, async (batch) => {
    for (const row of batch) {
      const values = keys.map((k) => {
        if (k in row) return row[k]
        const nested = row[GEOJSON_JSON_PREFIX + k]
        return nested === null || nested === undefined ? null : JSON.parse(String(nested))
      })
      const text = row.__se_geojson
      const geometry = plan.includeGeometry && text !== null && text !== undefined ? (JSON.parse(String(text)) as Geometry) : null
      if (plan.includeGeometry && !geometry) empty++
      if (geometry && hasHeights(geometry)) flattened++
      writer.add({ values, geometry })
      rows++
    }
    onProgress?.(rows)
    await yieldToUi()
  })
  return { bytes: await writer.finish(), rows, empty, flattened }
}

export async function runExport(
  db: AsyncDuckDB,
  conn: AsyncDuckDBConnection,
  plan: ExportPlan,
  isCancelled: () => boolean,
  hooks: ExportHooks = {},
  assets: ExportAssets = {}
): Promise<ExportResult> {
  if (plan.blocked) throw new Error(plan.blocked)
  const format = exportFormat(plan.format)

  if (plan.format === 'geojson') {
    const { bytes, rows, empty } = await writeGeoJson(conn, plan, isCancelled, hooks.onProgress)
    return { bytes, rows, notices: exactNotices(plan, empty) }
  }

  if (format.writer === 'js') {
    const writer = await writerFor(db, conn, plan, assets, isCancelled)
    const { bytes, rows, empty, flattened } = await runWriter(conn, plan, writer, isCancelled, hooks.onProgress)
    const notices = exactNotices(plan, empty)
    if (flattened > 0) notices.push(`${flattened} ${flattened === 1 ? 'shape has' : 'shapes have'} heights (Z), which this ${format.label} file leaves out. GeoParquet and GeoJSON keep them.`)
    return { bytes, rows, notices }
  }

  hooks.onProgress?.(null)
  if (format.writer === 'gdal' || format.writer === 'excel') {
    const empty = await emptyGeometries(conn, plan, isCancelled)
    const { bytes, rows } = await writeOneFile(db, conn, plan, empty, isCancelled)
    return { bytes, rows, notices: exactNotices(plan, empty) }
  }
  const target = exportTarget(format.extension)
  try {
    const geo = plan.format === 'geoparquet' ? await geoMetadata(db, conn, plan, isCancelled) : undefined
    let rows = 0
    await streamRows(conn, `COPY (${plan.sql}) TO '${target}' ${copyOptions(plan.format, geo)}`, isCancelled, (batch) => {
      rows = Number(batch[0]?.Count ?? rows)
    })
    const empty = await emptyGeometries(conn, plan, isCancelled)
    const bytes = await db.copyFileToBuffer(target)
    const notices = exactNotices(plan, empty)
    const centers = await manyPointRows(conn, plan, isCancelled)
    if (centers > 0) notices.push(`${centers} ${centers === 1 ? 'row holds' : 'rows hold'} several points: X and Y are their center.`)
    return { bytes, rows, notices }
  } finally {
    // A cancelled COPY leaves a partial file in memory (research §7).
    await db.dropFile(target).catch(() => {})
  }
}

/** GDAL driver and options (spec 010, research.md S7: only FlatGeobuf writes correctly and fast in WASM). */
function gdalCopyOptions(plan: ExportPlan, layerName: string, emptyGeometries: number): string {
  // Unknown CRS: the viewer assumed WGS84 (crsAssumed), so the files say so too.
  const srs = `SRS 'EPSG:${plan.crs.srid ?? 4326}'`
  const name = `LAYER_NAME ${quoteLiteral(layerName)}`
  switch (plan.format) {
    case 'flatgeobuf':
      // A spatial index (readers can filter by box), unless a row has no geometry: GDAL refuses that
      // with an index ("NULL geometry not supported with spatial index"). Such a file is valid (QGIS
      // reads it), but DuckDB's own reader can't open one (nor one from the former JS writer).
      return `(FORMAT GDAL, DRIVER 'FlatGeobuf', ${srs}, ${name}${emptyGeometries > 0 ? ", LAYER_CREATION_OPTIONS ('SPATIAL_INDEX=NO')" : ''})`
    default:
      throw new Error(`No GDAL writer for ${plan.format}.`)
  }
}

/** Copies the engine's file out, cleaned (cleanEngineFile). */
async function readEngineFile(db: AsyncDuckDB, path: string, kind: string, name: string): Promise<Uint8Array> {
  return cleanEngineFile(await db.copyFileToBuffer(path), kind, name)
}

/** FlatGeobuf (GDAL) and xlsx (excel): one COPY, one file. */
async function writeOneFile(db: AsyncDuckDB, conn: AsyncDuckDBConnection, plan: ExportPlan, emptyGeometries: number, isCancelled: () => boolean): Promise<{ bytes: Uint8Array; rows: number }> {
  const format = exportFormat(plan.format)
  const target = exportTarget(format.extension)
  // Excel's sheet limit: the plan already says only the first rows are written.
  const [sql, options] = plan.format === 'xlsx' ? [`${plan.sql} LIMIT ${XLSX_MAX_ROWS - 1}`, '(FORMAT xlsx, HEADER true)'] : [plan.sql, gdalCopyOptions(plan, baseOf(plan), emptyGeometries)]
  try {
    let rows = 0
    await streamRows(conn, `COPY (${sql}) TO '${target}' ${options}`, isCancelled, (batch) => {
      rows = Number(batch[0]?.Count ?? rows)
    })
    return { bytes: await readEngineFile(db, target, format.extension.slice(1), format.label), rows }
  } finally {
    await dropFiles(db, conn, target)
  }
}

/** Drops every file the export left under `prefix` (GDAL may write side files). */
async function dropFiles(db: AsyncDuckDB, conn: AsyncDuckDBConnection, prefix: string): Promise<void> {
  const files: string[] = [prefix]
  await streamRows(conn, `SELECT file FROM glob(${quoteLiteral(prefix + '*')})`, () => false, (batch) => {
    for (const r of batch) files.push(String(r.file))
  }).catch(() => {})
  for (const f of files) await db.dropFile(f).catch(() => {})
}

/** Engine and allocation failures that mean "too big" (FR-011). */
export function exportErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  if (err instanceof RangeError || /out of memory|memory limit|could not allocate|allocation failed/i.test(message)) {
    return 'The export ran out of memory. Filter the result or choose GeoParquet (smallest).'
  }
  return message.split('\n')[0]
}
