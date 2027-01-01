// Whole-file facts for formats read in parts (spec 007 FR-001,
// contracts/core-data-access.md readFacts): the Parquet footer and `geo`
// metadata, the FlatGeobuf header. No full scan: a 762 MB GeoParquet answers
// in under 50 ms, a 1.45 GB FlatGeobuf in 38 ms (research §2, §4). Whole-read
// formats take their facts from the parsed table instead (openFile).
import type { AsyncDuckDBConnection } from '@duckdb/duckdb-wasm'
import { reprojectToWgs84Sql } from '../crs.js'
import type { Bbox } from '../models.js'
import { quoteIdent, singleRow } from '../query/util.js'

const literal = (s: string): string => `'${s.replace(/'/g, "''")}'`

/** What a CRS description says: its own EPSG code, or only a name. */
export interface DescribedCrs {
  srid: number | null
  /** The name of a CRS that has no EPSG code of its own (a custom projection), or null. */
  unnumbered: string | null
}

const NOT_DESCRIBED: DescribedCrs = { srid: null, unnumbered: null }
const numbered = (authority: unknown, code: unknown): number | null => {
  if (/^EPSG$/i.test(String(authority)) && /^\d{4,6}$/.test(String(code))) return Number(code)
  // OGC:CRS84 is WGS84 as longitude, latitude: the order every geometry here has.
  return /^OGC$/i.test(String(authority)) && /^CRS84$/i.test(String(code)) ? 4326 : null
}

interface ProjJson {
  type?: unknown
  name?: unknown
  id?: { authority?: unknown; code?: unknown }
  ids?: Array<{ authority?: unknown; code?: unknown }>
  components?: ProjJson[]
  source_crs?: ProjJson
}

function fromProjJson(crs: ProjJson): DescribedCrs {
  const srid = [crs.id, ...(Array.isArray(crs.ids) ? crs.ids : [])].map((id) => numbered(id?.authority, id?.code)).find((n) => n !== null) ?? null
  if (srid !== null) return { srid, unnumbered: null }
  // A compound CRS is placed by its horizontal part, a bound one by the CRS it wraps.
  const inner = crs.components?.[0] ?? crs.source_crs
  if (inner && typeof inner === 'object') return fromProjJson(inner)
  // Longitude and latitude on another datum: drawn as WGS84 it is at most a couple of hundred meters off, and said to be assumed.
  if (crs.type === 'GeographicCRS' || crs.type === 'GeodeticCRS') return NOT_DESCRIBED
  return { srid: null, unnumbered: typeof crs.name === 'string' && crs.name ? crs.name : 'unnamed' }
}

/** The direct members of a WKT node, `KEYWORD[a,B[...],C[...]]`. */
function wktMembers(node: string): string[] {
  const open = node.indexOf('[')
  const out: string[] = []
  let depth = 0
  let quoted = false
  let from = open + 1
  for (let i = open; i < node.length; i++) {
    const c = node[i]
    if (c === '"') quoted = !quoted
    if (quoted) continue
    if (c === '[') depth++
    else if (c === ']') depth--
    if ((c === ',' && depth === 1) || (c === ']' && depth === 0)) {
      out.push(node.slice(from, i).trim())
      from = i + 1
      if (depth === 0) break
    }
  }
  return out
}

function fromWkt(node: string): DescribedCrs {
  const members = wktMembers(node)
  for (const m of members) {
    const id = /^(?:AUTHORITY|ID)\s*\[\s*"([^"]+)"\s*,\s*"?([\w.]+)"?/i.exec(m)
    const srid = id ? numbered(id[1], id[2]) : null
    if (srid !== null) return { srid, unnumbered: null }
  }
  const inner = /^(COMPD_CS|COMPOUNDCRS|BOUNDCRS|SOURCECRS)\b/i.test(node) ? members.find((m) => /^[A-Z_]+\s*\[/i.test(m)) : undefined
  if (inner) return fromWkt(inner)
  if (/^(GEOGCS|GEOGCRS|GEODCRS|GEODETICCRS|GEOGRAPHICCRS)\b/i.test(node)) return NOT_DESCRIBED
  return { srid: null, unnumbered: members[0]?.replace(/^"|"$/g, '') || 'unnamed' }
}

/**
 * The CRS a file describes, from PROJJSON (an object or its text), WKT, `EPSG:<code>`, or a DuckDB type
 * (`GEOMETRY('EPSG:4326')`). Only the CRS's own id counts: a custom projection also names the EPSG codes of its base
 * CRS, its method and its units, and taking one of those would draw the layer in the wrong place.
 */
export function describeCrs(crs: unknown): DescribedCrs {
  if (crs && typeof crs === 'object') return fromProjJson(crs as ProjJson)
  if (typeof crs !== 'string') return NOT_DESCRIBED
  const typed = /^\s*GEOMETRY\s*(?:\(\s*'([\s\S]*)'\s*\))?\s*$/i.exec(crs)
  const text = (typed ? (typed[1] ?? '').replace(/''/g, "'") : crs).trim()
  if (!text) return NOT_DESCRIBED
  const code = /^(?:urn:ogc:def:crs:)?(EPSG|OGC):(?:[\d.]*:)?(\w+)$/i.exec(text)
  if (code) {
    const srid = numbered(code[1], code[2])
    return { srid, unnumbered: srid === null ? text : null }
  }
  if (text.startsWith('{')) {
    try {
      return fromProjJson(JSON.parse(text) as ProjJson)
    } catch {
      return { srid: null, unnumbered: 'unnamed' }
    }
  }
  return /^[A-Z_0-9]+\s*\[/i.test(text) ? fromWkt(text) : { srid: null, unnumbered: text }
}

/** The EPSG code of a described CRS (see `describeCrs`), or null. */
export const epsgFrom = (crs: unknown): number | null => describeCrs(crs).srid

/** What a GeoParquet column's `crs` says: absent means OGC:CRS84 (stated, not assumed), null means unknown. */
export const geoParquetCrs = (crs: unknown): DescribedCrs => (crs === undefined ? { srid: 4326, unnumbered: null } : describeCrs(crs))

/** Said over the map when a file's CRS can't be looked up by an EPSG code. */
export const unnumberedCrsNotice = (name: string): string =>
  `This file's coordinate system (${name}) has no EPSG code, so the layer can't be placed correctly: its coordinates are drawn as if they were longitude and latitude. Save it in a coordinate system with an EPSG code to see it in the right place.`

/** Four finite corners from GeoParquet's `bbox` (2D or 3D), or null: it is the file's own text, and goes into SQL. */
export function metadataBbox(bbox: unknown): Bbox | null {
  if (!Array.isArray(bbox) || (bbox.length !== 4 && bbox.length !== 6) || !bbox.every((v) => typeof v === 'number' && Number.isFinite(v))) return null
  const b = bbox as number[]
  return b.length === 6 ? [b[0], b[1], b[3], b[4]] : [b[0], b[1], b[2], b[3]]
}

export interface ParquetFacts {
  rows: number
  /** Every column the reader exposes, in order. */
  columns: Array<{ name: string; type: string }>
  geometryColumn: string
  /** SQL yielding a GEOMETRY in the source CRS. */
  geomExpr: string
  srid: number | null
  /** The name of a CRS without an EPSG code, or null. */
  unnumberedCrs: string | null
  /** The bbox covering struct column (GeoParquet 1.1 `covering.bbox`, or a struct named `bbox`), or null. */
  covering: string | null
  /** In the source CRS, from the `geo` metadata or the covering column's statistics. */
  sourceExtent: Bbox | null
  /** From the `geo` metadata (`Polygon`, `MultiPolygon`…), empty when not declared. */
  geometryTypes: string[]
}

interface GeoMetadata {
  primary_column?: string
  columns?: Record<string, { crs?: unknown; bbox?: unknown; geometry_types?: string[]; covering?: { bbox?: Record<string, string[]> } }>
}

const STRUCT_BBOX = /^STRUCT\(.*\bxmin\b.*\bymin\b.*\bxmax\b.*\bymax\b.*\)$/i

export async function parquetFacts(conn: AsyncDuckDBConnection, path: string, isCancelled: () => boolean): Promise<ParquetFacts> {
  const p = literal(path)
  const described = await conn.query(`DESCRIBE SELECT * FROM read_parquet(${p})`)
  const columns = described.toArray().map((r) => {
    const j = r.toJSON() as { column_name: string; column_type: string }
    return { name: String(j.column_name), type: String(j.column_type) }
  })
  const count = await singleRow<{ n: bigint | number }>(conn, `SELECT count(*) AS n FROM read_parquet(${p})`, isCancelled)

  let geo: GeoMetadata | null = null
  try {
    const meta = await conn.query(`SELECT decode(value) AS geo FROM parquet_kv_metadata(${p}) WHERE decode(key) = 'geo'`)
    const raw = meta.toArray()[0]?.toJSON().geo as string | undefined
    if (raw) geo = JSON.parse(raw) as GeoMetadata
  } catch {
    // Not GeoParquet metadata we can read; fall back to column types.
  }

  const primary = geo?.primary_column ?? null
  const pick =
    columns.find((c) => c.name === primary) ??
    columns.find((c) => c.type.toUpperCase().startsWith('GEOMETRY')) ??
    columns.find((c) => c.name.toLowerCase() === 'geometry' || c.name.toLowerCase() === 'geom')
  if (!pick) throw new Error('This Parquet file has no geometry column (no GeoParquet metadata, GEOMETRY column, or WKB "geometry" column).')
  const meta = geo?.columns?.[pick.name]
  const stated = geo ? geoParquetCrs(meta?.crs) : NOT_DESCRIBED
  const col = quoteIdent(pick.name)
  let geomExpr: string
  let srid: number | null
  if (pick.type.toUpperCase().startsWith('GEOMETRY')) {
    // Current DuckDB decodes GeoParquet geometry to GEOMETRY (typed with its CRS).
    geomExpr = col
    srid = epsgFrom(pick.type) ?? stated.srid
  } else if (pick.type.toUpperCase() === 'BLOB') {
    geomExpr = `ST_GeomFromWKB(${col})`
    srid = stated.srid
  } else {
    throw new Error(`The Parquet column "${pick.name}" (${pick.type}) is not a geometry or WKB column.`)
  }

  // Covering: GeoParquet 1.1 names it (`covering.bbox.xmin = ["bbox", "xmin"]`); older writers just add a `bbox` struct.
  const declared = meta?.covering?.bbox?.xmin?.[0]
  const covering =
    (declared && columns.some((c) => c.name === declared) ? declared : null) ??
    columns.find((c) => c.name.toLowerCase() === 'bbox' && STRUCT_BBOX.test(c.type.replace(/\s+/g, ' ')))?.name ??
    null

  let sourceExtent = metadataBbox(meta?.bbox)
  if (!sourceExtent && covering) {
    // Row-group statistics answer these without reading the data.
    const c = quoteIdent(covering)
    const e = await singleRow<{ x0: number | null; y0: number | null; x1: number | null; y1: number | null }>(
      conn,
      `SELECT min(${c}.xmin) AS x0, min(${c}.ymin) AS y0, max(${c}.xmax) AS x1, max(${c}.ymax) AS y1 FROM read_parquet(${p})`,
      isCancelled
    )
    if (e.x0 !== null && e.y0 !== null && e.x1 !== null && e.y1 !== null) sourceExtent = [e.x0, e.y0, e.x1, e.y1]
  }

  return {
    rows: Number(count.n),
    columns,
    geometryColumn: pick.name,
    geomExpr,
    srid,
    covering,
    sourceExtent,
    geometryTypes: (Array.isArray(meta?.geometry_types) ? meta.geometry_types : []).map((t) => String(t).replace(/\s*Z$/i, '')),
    unnumberedCrs: srid === null ? (stated.unnumbered ?? describeCrs(pick.type).unnumbered) : null,
  }
}

/** A source-CRS extent as WGS84 (envelope corners reprojected by the engine). */
export async function extentToWgs84(conn: AsyncDuckDBConnection, extent: Bbox | null, srid: number | null, isCancelled: () => boolean): Promise<Bbox | null> {
  if (!extent) return null
  if (srid === null || srid === 4326) return extent
  const env = `ST_MakeEnvelope(${extent.join(', ')})`
  const w = reprojectToWgs84Sql(env, srid)
  const r = await singleRow<{ x0: number; y0: number; x1: number; y1: number }>(
    conn,
    `SELECT ST_XMin(w) AS x0, ST_YMin(w) AS y0, ST_XMax(w) AS x1, ST_YMax(w) AS y1 FROM (SELECT ${w} AS w)`,
    isCancelled
  )
  return [r.x0, r.y0, r.x1, r.y1]
}
