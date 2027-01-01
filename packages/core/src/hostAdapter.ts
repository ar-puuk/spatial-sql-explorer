// HostAdapter — the only way packages/core and packages/ui touch the host
// platform (Constitution Principle II). See
// specs/001-quick-look/contracts/host-adapter.md for the full contract.

import type { GdbHost } from './gdb/types.js'

export type ThemeKind = 'light' | 'dark' | 'high-contrast' | 'high-contrast-light'

/** Light or dark, for choices that only have two variants (e.g. the default basemap). */
export function themeAppearance(theme: ThemeKind): 'light' | 'dark' {
  return theme === 'dark' || theme === 'high-contrast' ? 'dark' : 'light'
}

export interface OpenedFileRef {
  /** Opaque to packages/core and packages/ui — never a raw filesystem path or File object. */
  id: string
  /** Display name only (e.g. for error messages); not a path to read from directly. */
  displayName: string
  /**
   * Stable identity for per-file persisted state, e.g. query history (spec
   * 002). The same value is returned when the same file is opened again later.
   * Opaque: used only as part of a state key, never read as a path.
   */
  stateKey: string
}

/** The QGIS-convention style file found next to the data (`<basename>.qml`), as text (spec 003). */
export interface StyleSidecarText {
  fileName: string
  text: string
}

/**
 * How a shell hands the opened file to core (spec 007, data-model.md). Core
 * passes `handle` and `url` straight to the engine, which reads them in parts
 * (research §2–§3); only `bytes` is ever held in memory whole.
 * - `handle`: web. An opaque File handle; core never calls the File API on it.
 * - `url`: VS Code. The extension host's loopback range server.
 * - `bytes`: the whole file (VS Code fallback, FlatGeobuf "load for queries").
 * Sidecars are the primary's same-basename data files (Shapefile .dbf/.shx/.prj/.cpg).
 */
export type FileSource =
  | { kind: 'handle'; name: string; size: number; handle: unknown; sidecars: Array<{ name: string; handle: unknown }>; styleSidecar: StyleSidecarText | null }
  | { kind: 'url'; name: string; size: number; url: string; sidecars: Array<{ name: string; url: string }>; styleSidecar: StyleSidecarText | null }
  | {
      kind: 'bytes'
      name: string
      size: number
      bytes: Uint8Array
      sidecars: Array<{ name: string; bytes: Uint8Array }>
      styleSidecar: StyleSidecarText | null
      /** Set when the shell fell back to a whole transfer because partial reads failed (FR-015). */
      fallbackReason?: string
    }

/** Thrown by `getFileSource(ref, { rangeOnly: true })` when the shell can only hand over the whole file. */
export class RangeNotSupportedError extends Error {
  constructor(readonly reason: string) {
    super(`This file cannot be read in parts here (${reason}), and a raster is too large to read whole.`)
    this.name = 'RangeNotSupportedError'
  }
}

export interface StatusFields {
  crs?: string
  /** `null` clears it (a raster has no feature count). */
  featureCount?: number | null
  /** Spec 026: free text for the count item instead of a feature count (a raster: "2,595 x 3,383 px, 1 band"); `null` clears it. */
  summary?: string | null
  /** Spec 007: `rows` when invalid geometry isn't known yet (large files read in parts), so the count never over-claims. */
  countLabel?: 'features' | 'rows'
  /** `elevation`: meters, while terrain is on and the point is over it. */
  cursor?: { lon: number; lat: number; elevation?: number | null } | null
  /** Spec 010: how the map draws the result (VS Code: a status bar item). */
  drawMode?: 'geojson' | 'tiles'
  /** Spec 010: "Load all" is offered (tiles mode). */
  drawLoadAllAvailable?: boolean
  /** Spec 026: the value of each band under the cursor of an open raster ("Band 1 412.5 · Band 2 no data"), '' or null to clear. VS Code shows it beside the cursor item; the web shell has no status bar. */
  pixel?: string | null
}

export interface HostAdapter {
  getTheme(): ThemeKind

  /** Returns an unsubscribe function. */
  onThemeChange(cb: (theme: ThemeKind) => void): () => void

  openFiles(): Promise<OpenedFileRef[]>

  /**
   * The opened file for the engine (spec 007). `whole: true` asks for the
   * bytes (FlatGeobuf "load for queries"); otherwise shells return a handle
   * or a URL the engine reads in parts. `rangeOnly: true` (spec 026, a raster): never fall back to a
   * whole-file transfer; a shell that cannot read in parts throws `RangeNotSupportedError` instead, because
   * a raster can be many gigabytes and its reader only ever asks for the parts it draws.
   */
  getFileSource(ref: OpenedFileRef, options?: { whole?: boolean; rangeOnly?: boolean }): Promise<FileSource>

  /** Bytes [offset, offset + length) of the opened file, without reading the rest (PMTiles, spec 007). */
  readRange(ref: OpenedFileRef, offset: number, length: number): Promise<Uint8Array>

  /**
   * Saves content to a user-chosen location: VS Code shows a save dialog
   * defaulting to `name` next to the opened file; the web shell downloads it.
   * Resolves `{ saved: false }` if the user cancels.
   */
  saveFile(name: string, content: Uint8Array | string, options?: SaveOptions): Promise<SaveResult>

  /**
   * Writes `name` directly next to the opened data file (the QGIS style
   * sidecar convention), asking before overwriting an existing file. Only
   * hosts with filesystem access implement it — the web shell cannot write
   * next to a picked file, so UI falls back to `saveFile` (a download).
   */
  saveSidecar?(name: string, content: string): Promise<SaveResult>

  /** Lets the user pick one text file (e.g. a style to import). Resolves null if cancelled. */
  pickTextFile(options: { title: string; extensions: readonly string[] }): Promise<{ name: string; text: string } | null>

  setStatus(fields: StatusFields): void

  /**
   * Small user preferences that must survive closing the viewer (e.g. the
   * blank basemap color). VS Code: the extension's globalState, so a choice
   * applies to every file and window. Web: localStorage. Never IndexedDB
   * inside the webview (CLAUDE.md). Values must be JSON-serializable.
   */
  loadState<T>(key: string): Promise<T | undefined>
  saveState(key: string, value: unknown): Promise<void>

  /**
   * Spec 010: a basemap provider's API key (names `basemapKey.<provider>`).
   * VS Code: SecretStorage. Web: localStorage (this browser only). A null
   * value removes it.
   */
  getSecret?(name: string): Promise<string | undefined>
  setSecret?(name: string, value: string | null): Promise<void>

  /**
   * Spec 010 phase 9: data files a query can name, by their path relative to
   * the workspace root (VS Code) or the name of a file the user added (web).
   * Paths use '/'.
   */
  listWorkspaceFiles?(): Promise<WorkspaceFile[]>
  /** The engine source of each path (primary + same-basename sidecars, names `ws/<path>`), or why it can't be read. */
  resolveWorkspaceFiles?(paths: string[]): Promise<WorkspaceResolution[]>
  /** Web: lets the user add files (a picker); VS Code omits it (the workspace is the folder). */
  addWorkspaceFiles?(files?: File[]): Promise<WorkspaceFile[]>
  onWorkspaceFilesChanged?(cb: () => void): () => void
  /** Where secrets live, for the key form's wording. */
  readonly secretLocation?: 'vscode' | 'browser'

  /**
   * Fires when the opened file changes on disk (spec.md edge case: stale data
   * must not be presented as current without an indication). Optional: only
   * hosts that can watch files implement it (VS Code). Returns unsubscribe.
   */
  onSourceChanged?(cb: () => void): () => void

  /** Re-opens the current file from disk. Paired with onSourceChanged. */
  reloadSource?(): void

  /**
   * One line of diagnostic output: query text, outcome, timing (spec 002,
   * FR-010). VS Code writes it to the "Spatial Explorer" output channel;
   * hosts without one omit it. Never carries file contents.
   */
  log?(line: string): void

  /**
   * A user setting the host owns (spec 008). VS Code: the
   * `spatialExplorer.placeSearch.enabled` setting. Hosts without settings
   * omit it, and callers treat `undefined` as the default (enabled).
   */
  getPreference?(key: 'placeSearch.enabled'): boolean | undefined

  /** Spec 008: called when a `getPreference` value changes (VS Code: the setting was edited). */
  onPreferenceChange?(cb: () => void): () => void

  /**
   * Spec 008 research §15: a local copy of a piece of the SQL engine, so it
   * works offline after the first use. Returns the file's bytes from the
   * host's copy, downloading it once from `file.url` (the pinned jsDelivr or
   * DuckDB URL) when there is none, or when `refresh` asks for a new one.
   * VS Code: the extension host downloads into its global storage. Web: the
   * browser's Cache Storage. The core checks the SHA-256 of whatever comes
   * back. Hosts without it omit it: the core downloads every time.
   * `cacheOnly` only makes sure the copy exists (the background prefetch of
   * the optional engines) and returns an empty buffer, so a 28 MB file is not
   * read into memory for nothing.
   */
  engineFile?(file: EngineFileRef, options?: { refresh?: boolean; cacheOnly?: boolean }): Promise<ArrayBuffer>

  /** Drops local engine copies other than these SHA-256s (an upgrade's leftovers). */
  pruneEngineFiles?(keep: string[]): Promise<void>

  /** Spec 013: reads File Geodatabases (a .gdb folder or .gdb.zip). Hosts without it refuse them. */
  gdb?: GdbHost
}

/** One piece of the SQL engine: where it comes from and what it must hash to. */
export interface EngineFileRef {
  /** e.g. `duckdb-base.wasm`, `spatial.duckdb_extension.wasm`. */
  name: string
  url: string
  sha256: string
}

/** Spec 005: data exports may be large and binary; hosts pick a dialog default and filters by kind. */
export interface SaveOptions {
  /** Spec 008: `image` is a map PNG (VS Code: a PNG save dialog; web: a download). */
  kind?: 'style' | 'data' | 'image'
}

export interface SaveResult {
  saved: boolean
  /** Display location for confirmation messages (a file name or path). */
  location?: string
}

/** Spec 010 phase 9: a data file a query can name. */
export interface WorkspaceFile {
  /** Relative to the workspace root (VS Code) or the file's name (web), with '/'. */
  path: string
  size: number
  /** The file this viewer opened (the `layer` table). */
  open?: boolean
}

/** How a referenced path reaches the engine: a source, or why not (`missing`: no such file). */
export type WorkspaceResolution = { path: string; source: FileSource } | { path: string; error: string; missing?: boolean }
