// Spec 008 research §15 (constitution IV): the SQL engine is downloaded, not
// bundled. Every piece of engine code (DuckDB-WASM's worker and wasm, its
// extensions, sql.js) comes from a pinned URL and is checked against the
// SHA-256 recorded at build time (scripts/engine-assets.mjs) before it runs.
// A file that doesn't match is refused, never executed.
import assets from './engineAssets.json'
import type { HostAdapter } from './hostAdapter.js'

export const ENGINE_ASSETS = assets
export type ExtensionName = keyof typeof assets.extensions.files

/** Where engine files come from: the pinned CDNs, or (tests) a local mirror with the same paths and the same hashes. */
export interface EngineSource {
  /** e.g. `/engine-mirror`: `https://cdn.jsdelivr.net/npm/…` → `<mirror>/npm/…`, `https://extensions.duckdb.org/…` → `<mirror>/extensions/…`, `https://community-extensions.duckdb.org/…` → `<mirror>/community-extensions/…`. */
  mirror?: string
  /** The host's local copy (offline after first use); without it, every start downloads. */
  host?: Pick<HostAdapter, 'engineFile' | 'pruneEngineFiles'>
  /** Which gdal3.js build this shell runs (the browser's or the extension host's), so the prefetch fetches only that one. */
  gdalTarget?: 'web' | 'node'
}

/** Every engine file's SHA-256: what a host keeps (anything else is an old version). */
export function engineHashes(): string[] {
  return [assets.duckdb.worker.sha256, assets.duckdb.wasm.sha256, assets.sqljs.wasm.sha256, ...Object.values(assets.extensions.files).map((f) => f.sha256), ...Object.values(assets.gdal.files).map((f) => f.sha256), ...Object.values(assets.raster).map((f) => f.sha256)]
}

const CDN_HOSTS = ['cdn.jsdelivr.net', 'extensions.duckdb.org', 'community-extensions.duckdb.org']

/** Whether this version pins a file for the extension at all (A5 has none that works with DuckDB 2 yet). */
export const isExtensionPinned = (name: string): boolean => name in assets.extensions.files

export function engineUrl(url: string, source: EngineSource = {}): string {
  if (!source.mirror) return url
  const m = source.mirror.replace(/\/$/, '')
  return url
    .replace('https://cdn.jsdelivr.net/', `${m}/`)
    .replace('https://extensions.duckdb.org/', `${m}/extensions/`)
    .replace('https://community-extensions.duckdb.org/', `${m}/community-extensions/`)
}

/** The engine could not be downloaded, or a download didn't match its recorded hash. */
export class EngineLoadError extends Error {
  constructor(
    message: string,
    readonly kind: 'network' | 'integrity'
  ) {
    super(message)
    this.name = 'EngineLoadError'
  }
}

async function sha256(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buf)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Downloads `url` and returns its bytes only if their SHA-256 is `expected`.
 * The browser's HTTP cache serves repeat loads (pinned URLs never change).
 */
export async function fetchVerified(url: string, expected: string, label: string, source: EngineSource = {}, what = 'SQL engine'): Promise<ArrayBuffer> {
  const from = engineUrl(url, source)
  const host = source.host
  if (host?.engineFile) {
    // The host's local copy (downloaded once from the same URL). Its hash is
    // checked here too; a copy that doesn't match is replaced once.
    const file = { name: from.split('/').pop() ?? label, url: from, sha256: expected }
    for (const refresh of [false, true]) {
      let buf: ArrayBuffer
      try {
        buf = await host.engineFile(file, { refresh })
      } catch (err) {
        // The host's own download names the file; the message uses the friendly label.
        // (the host words its message for the SQL engine; this file may be another engine's)
        if (err instanceof EngineLoadError) throw new EngineLoadError(err.message.split(file.name).join(label).split('its SQL engine').join(`its ${what}`), err.kind)
        throw new EngineLoadError(`Spatial Explorer could not download its ${what} (${label}): ${err instanceof Error ? err.message : String(err)}. The first start needs an internet connection to ${CDN_HOSTS.join(' and ')}; after that it works offline.`, 'network')
      }
      if ((await sha256(buf)) === expected) return buf
    }
    throw new EngineLoadError(`Spatial Explorer refused to run its ${what}: ${label} from ${new URL(from, globalThis.location?.href ?? 'http://localhost/').host} does not match the expected file, even after downloading it again.`, 'integrity')
  }
  return fetchFromNetwork(from, expected, label, what)
}

/** The download itself, checked; also what web hosts use to fill their local copy. */
export async function fetchFromNetwork(from: string, expected: string, label: string, what = 'SQL engine'): Promise<ArrayBuffer> {
  let res: Response
  try {
    res = await fetch(from, { credentials: 'omit' })
  } catch {
    throw new EngineLoadError(`Spatial Explorer could not download its ${what} (${label}). It needs an internet connection to ${CDN_HOSTS.join(' and ')} the first time; check the connection or proxy.`, 'network')
  }
  const host = new URL(from, globalThis.location?.href ?? 'http://localhost/').host
  if (!res.ok) throw new EngineLoadError(`Spatial Explorer could not download its ${what} (${label}): ${host} answered ${res.status}.`, 'network')
  const buf = await res.arrayBuffer()
  const got = await sha256(buf)
  if (got !== expected) {
    throw new EngineLoadError(`Spatial Explorer refused to run its ${what}: ${label} from ${host} does not match the expected file (SHA-256 ${got.slice(0, 12)}…, expected ${expected.slice(0, 12)}…).`, 'integrity')
  }
  return buf
}

let sqlWasm: Promise<ArrayBuffer> | null = null
/** sql.js's wasm (the GeoPackage writer), verified, downloaded on first use only. */
export function loadSqlWasm(source: EngineSource = {}): Promise<ArrayBuffer> {
  if (!sqlWasm) {
    const attempt = fetchVerified(assets.sqljs.wasm.url, assets.sqljs.wasm.sha256, 'sql.js', source)
    sqlWasm = attempt
    attempt.catch(() => {
      if (sqlWasm === attempt) sqlWasm = null
    })
  }
  return sqlWasm
}

/**
 * Makes the host keep a copy of every optional engine file (GDAL, sql.js, the raster engine and its
 * converter, about 50 MB), one at a time, in that order, in the background, so "offline after the first start" holds for every feature and
 * not only for the ones the user happened to open first. A failure is ignored: the feature that needs the
 * file says so when it is used, and the next start tries again (a copy already kept is only checked for).
 * Not run against a test mirror, where the tests count what a feature fetches.
 */
export async function prefetchOptionalEngineFiles(source: EngineSource): Promise<void> {
  const host = source.host
  if (!host?.engineFile || source.mirror) return
  // In order of need (DuckDB and its extensions are already in by now): GDAL reads geodatabases and GTFS feeds,
  // then the small sql.js (GeoPackage export), then the raster engine and, last, its converter (striped files only).
  // A feature opened meanwhile fetches its own files at once and does not wait for this queue.
  const files = [...(source.gdalTarget ? gdalFileRefs(source.gdalTarget) : []), assets.sqljs.wasm, assets.raster.whitebox, assets.raster.cogTiler, assets.raster.converter]
  for (const f of files) {
    const name = f.url.split('/').pop() ?? 'engine file'
    try {
      await host.engineFile({ name, url: f.url, sha256: f.sha256 }, { cacheOnly: true })
    } catch {
      // offline or blocked: left for the feature that needs it
    }
  }
}

// --- Spec 013: gdal3.js (GDAL 3.8.4 in WebAssembly, LGPL-2.1+), which reads File Geodatabases ---

export type GdalFileName = keyof typeof assets.gdal.files

/** The gdal3.js files a shell needs: the browser build (web worker) or the Node build (VS Code's extension host), plus the wasm and the data (PROJ, GDAL data). */
export function gdalFileRefs(target: 'web' | 'node'): Array<{ file: GdalFileName; name: string; url: string; sha256: string; bytes: number }> {
  const names: GdalFileName[] = [target === 'web' ? 'gdal3.js' : 'gdal3.node.js', 'gdal3WebAssembly.wasm', 'gdal3WebAssembly.data']
  return names.map((file) => ({ file, name: file, ...assets.gdal.files[file] }))
}

/** Downloads (or reads the host's copy of) one gdal3.js file, verified. */
export function loadGdalFile(file: GdalFileName, source: EngineSource = {}): Promise<ArrayBuffer> {
  const f = assets.gdal.files[file]
  return fetchVerified(f.url, f.sha256, `gdal3.js (${file})`, source)
}

// --- Spec 026: the raster engine (GeoTIFF reading and tiling), downloaded the first time a raster is opened ---

export type RasterEngineFile = keyof typeof assets.raster

/** Downloads (or reads the host's copy of) one raster engine wasm file, verified. `converter` is only needed for a striped GeoTIFF. */
/** Spec 027: what the raster engine weighs to download (the tiler and its core), for the message shown while it loads. */
export function rasterEngineBytes(): number {
  return assets.raster.whitebox.bytes + assets.raster.cogTiler.bytes
}

export function loadRasterFile(file: RasterEngineFile, source: EngineSource = {}): Promise<ArrayBuffer> {
  const f = assets.raster[file]
  return fetchVerified(f.url, f.sha256, `raster engine (${f.url.split('/').pop()})`, source, 'raster engine')
}
