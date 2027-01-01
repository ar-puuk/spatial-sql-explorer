// Spec 010 phase 9: SQL can read other workspace files by their path relative
// to the workspace root (VS Code) or by the name of a file the user added (web):
// `SELECT * FROM layer JOIN ST_Read('data/links.shp') …`. The engine only reads
// registered files under /se-source/, and DuckDB's file_search_path does not
// make relative paths work there (research.md S4: refused by the access check;
// GDAL ignores it). So each referenced literal is rewritten to its registered
// path before the statement runs, and error positions are mapped back.
import { tokenize } from './scanner.js'
import { SOURCE_DIR } from '../duckdbService.js'

/** Data files a query can name (spec 010 T061, plus the formats the app opens). */
export const WORKSPACE_DATA_EXTENSIONS = ['geojson', 'json', 'shp', 'gpkg', 'fgb', 'flatgeobuf', 'parquet', 'geoparquet', 'csv', 'tsv', 'gml', 'kml', 'gpx', 'sqlite', 'db', 'xlsx'] as const

/** Where workspace files are registered with the engine. */
export const WORKSPACE_DIR = `${SOURCE_DIR}ws/`

/** Functions whose first argument is a file, or a list of files. */
const READERS = new Set([
  'st_read', 'st_read_meta', 'read_parquet', 'parquet_scan', 'parquet_metadata', 'parquet_schema', 'parquet_file_metadata', 'parquet_kv_metadata',
  'read_csv', 'read_csv_auto', 'sniff_csv', 'read_json', 'read_json_auto', 'read_json_objects', 'read_json_objects_auto',
  'read_ndjson', 'read_ndjson_auto', 'read_ndjson_objects', 'read_xlsx', 'sqlite_scan', 'sqlite_query', 'read_text', 'read_blob',
])
/** Words that start a statement or subquery: a FROM inside their parentheses lists tables (not one inside `trim(… FROM …)`). */
const SELECT_STARTS = new Set(['select', 'from', 'with', 'describe', 'desc', 'summarize', 'pivot', 'unpivot', 'explain', 'show', 'create', 'values'])
/** Words that end a FROM list. */
const AFTER_FROM = new Set(['where', 'group', 'having', 'window', 'qualify', 'order', 'limit', 'offset', 'union', 'intersect', 'except', 'select', 'using', 'on', 'sample', 'set'])

const EXTENSION = new RegExp(`\\.(${WORKSPACE_DATA_EXTENSIONS.join('|')})$`, 'i')

/** A path the workspace could hold: relative, inside the root, a data file. */
export function isWorkspacePath(p: string): boolean {
  if (!p || !EXTENSION.test(p)) return false
  if (/^[a-z][a-z0-9+.-]*:/i.test(p)) return false // a scheme (http:, s3:) or a drive letter (C:)
  if (p.startsWith('/') || p.startsWith('\\') || p.includes('\\')) return false
  if (p.split('/').some((s) => s === '..' || s === '.')) return false
  if (p.startsWith(SOURCE_DIR.slice(1))) return false
  return true
}

export interface PathLiteral {
  /** The path, unescaped (`''` collapsed). */
  path: string
  /** The literal's offsets in the SQL (quotes included). */
  from: number
  to: number
  /** The first argument of a file reader (ST_Read, read_parquet, …) or a FROM/JOIN 'file' table; otherwise an ordinary value. */
  asFile: boolean
}

/** One level of parentheses or brackets while walking a statement. */
interface Frame {
  /** Inside the first argument of a file reader. */
  fileArg: boolean
  /** A bracketed list: every item is like the first. */
  list: boolean
  /** A statement's or subquery's own level, where FROM lists tables. */
  query: boolean
  /** In a FROM list, where the next item is a table. */
  inFrom: boolean
}

/** Every plain string literal that looks like a workspace data file, and whether the statement reads it. Comments are skipped by the tokenizer. */
export function pathLiterals(sql: string): PathLiteral[] {
  const tokens = tokenize(sql)
  const out: PathLiteral[] = []
  const word = (i: number): string => (tokens[i]?.type === 'word' ? tokens[i].text.toLowerCase() : '')
  const top = (): Frame => ({ fileArg: false, list: false, query: true, inFrom: false })
  const frames: Frame[] = [top()]
  tokens.forEach((t, i) => {
    const frame = frames[frames.length - 1]
    if (t.type === 'lparen') {
      const query = SELECT_STARTS.has(word(i + 1))
      // `FROM ('a.parquet' JOIN …)`: parentheses around tables are still the FROM list.
      const tables = !query && frame.inFrom && (/^(from|join)$/.test(word(i - 1)) || tokens[i - 1]?.text === ',' || tokens[i - 1]?.type === 'lparen')
      frames.push({ fileArg: READERS.has(word(i - 1)), list: false, query: query || tables, inFrom: tables })
      return
    }
    if (t.text === '[' && t.type === 'punct') {
      frames.push({ fileArg: frame.fileArg && (tokens[i - 1]?.type === 'lparen' || frame.list), list: true, query: false, inFrom: false })
      return
    }
    if (t.type === 'rparen' || (t.text === ']' && t.type === 'punct')) {
      if (frames.length > 1) frames.pop()
      return
    }
    if (t.type === 'semicolon') {
      frames.splice(0, frames.length, top())
      return
    }
    if (t.type === 'word' && frame.query) {
      const w = t.text.toLowerCase()
      if (w === 'from' && word(i - 1) !== 'distinct') frame.inFrom = true
      else if (w === 'join') frame.inFrom = true
      else if (AFTER_FROM.has(w)) frame.inFrom = false
      return
    }
    // The reader's other arguments (a layer's name, options) are not files; a list's items all are.
    if (t.text === ',' && frame.fileArg && !frame.list) {
      frame.fileArg = false
      return
    }
    if (t.type !== 'string' || !t.text.startsWith("'") || t.text.length < 2 || !t.text.endsWith("'")) return
    const path = t.text.slice(1, -1).replace(/''/g, "'")
    if (!isWorkspacePath(path)) return
    const prev = tokens[i - 1]
    const asFile =
      (frame.fileArg && (prev?.type === 'lparen' || prev?.text === '[' || prev?.text === ',')) ||
      (frame.inFrom && (/^(from|join)$/.test(word(i - 1)) || prev?.text === ',' || prev?.type === 'lparen')) ||
      (frame.query && /^(describe|desc|summarize|table)$/.test(word(i - 1)))
    out.push({ path, from: t.from, to: t.to, asFile })
  })
  return out
}

/** The distinct workspace files a statement reads, in order. */
export function referencedPaths(sql: string): string[] {
  return [...new Set(pathLiterals(sql).filter((l) => l.asFile).map((l) => l.path))]
}

export interface Rewritten {
  text: string
  /** Maps an offset in `text` back to the original statement (inside a rewritten literal: its start). */
  toOriginal(offset: number): number
}

/** Rewrites each literal that is read as a file and is in `registered` to its engine path (`/se-source/ws/<path>`). */
export function rewritePaths(sql: string, registered: ReadonlySet<string>): Rewritten {
  const edits: Array<{ from: number; to: number; text: string }> = []
  for (const l of pathLiterals(sql)) if (l.asFile && registered.has(l.path)) edits.push({ from: l.from, to: l.to, text: `'${(WORKSPACE_DIR + l.path).replace(/'/g, "''")}'` })
  if (!edits.length) return { text: sql, toOriginal: (o) => o }
  let text = ''
  let at = 0
  // Each edit's position in the rewritten text, to map back.
  const spans: Array<{ newFrom: number; newTo: number; from: number; to: number }> = []
  for (const e of edits) {
    text += sql.slice(at, e.from)
    const newFrom = text.length
    text += e.text
    spans.push({ newFrom, newTo: text.length, from: e.from, to: e.to })
    at = e.to
  }
  text += sql.slice(at)
  return {
    text,
    toOriginal(offset) {
      let shift = 0
      for (const s of spans) {
        if (offset < s.newFrom) break
        if (offset < s.newTo) return s.from
        shift = s.to - s.newTo
      }
      return offset + shift
    },
  }
}
