// Reactive ViewerSession state (Svelte 5 runes) — the one place
// packages/ui holds mutable state. Business logic (parsing, DuckDB, style
// interchange) stays in packages/core; this just drives the UI from a
// ViewerSession and routes file I/O through the HostAdapter.
import { untrack } from 'svelte'
import {
  DEFAULT_LAYER_STYLE,
  BIN_PREFERENCE_KEY,
  DOT_LIMIT,
  MAX_DOTS,
  PREVIEW_DOT_LIMIT,
  dotStyle,
  estimateDots,
  isDotResult,
  suggestPerDot,
  type DotLayerInfo,
  type SnippetContext,
  type DotSpec,
  CELL_LIMIT,
  normalizeBinPreference,
  PREVIEW_CELL_LIMIT,
  estimateCells,
  getGridSystem,
  gridStyle,
  isBinResult,
  patchEncoding,
  suggestResolution,
  type BinLayerInfo,
  type BinSpec,
  type GridSystemId,
  createInitialViewerSession,
  exportStyle,
  importStyle,
  openFile,
  prewarmDuckDb,
  resolveBasemap,
  applyKey,
  basemapKeyName,
  BASEMAP_CATALOG,
  findGalleryBasemap,
  KEY_SIGNUP,
  resolveGalleryUrls,
  toCatalogEntry,
  themeAppearance,
  type BasemapCatalogEntry,
  type BasemapChoice,
  sanitizeStyle,
  setClassVisible,
  setChannelClass,
  type ChannelId,
  setSizeClassVisible,
  resolveStyle,
  type ResolvedStyle,
  type ResolveInput,
  sidecarStyleFileName,
  styleFileName,
  STYLE_FILE_EXTENSIONS,
  type DuckDbAssetUrls,
  type HostAdapter,
  type LayerStyle,
  type ValueHistogram,
  rendererOf,
  type QueryHistoryEntry,
  addHistoryEntry,
  historyEntryFromOutcome,
  loadHistory,
  recordHistory,
  type CatalogSnapshot,
  type QuerySession,
  type RunOutcome,
  planExport,
  loadCrsCatalog,
  activeExtrusion,
  autoExtrusionScale,
  extrusionColumn,
  exportErrorMessage,
  QueryCancelledError,
  type ExportPlan,
  type ExportRequest,
  type Bbox,
  type EngineError,
  type Layer,
  type OpenedFileRef,
  DEFAULT_QUERY,
  describeOutcome,
  layerFromResult,
  type StyleFormat,
  type ViewerSession,
  type DatasetFacts,
  type OpenPhase,
  type Feature,
  type DrawMode,
  type TablePage,
  PAGE_SIZE,
  ViewSkippedError,
  WorkPreemptedError,
  OutOfMemoryError,
  EMPTY_SELECTION,
  isEmptySelection,
  selectionSize,
  type ColumnFilter,
  type Selection,
} from '@spatial-explorer/core'
import { type GeometryIssueRow, type RasterFacts, capabilitiesFor, defaultRasterStyle, isRasterName, isRasterQml, pixelText, placeholderLayer, rasterEngineNote, rasterQmlNotes, rasterStyleFromQml, rasterStyleToQml, sanitizeRasterStyle, type Capabilities, type DemEncoding, type LayerKind, type PixelReading, type RasterStyle } from '@spatial-explorer/core'
import { openRaster, type OpenedRaster } from './raster/rasterSource.js'
import { createPixelProbe } from './raster/pixel.js'
import { colormapColors } from './raster/engine.js'
import { createRasterState } from './rasterState.svelte.js'
import { createProbeState, type Probe, type ProbeKind } from './raster/probeState.svelte.js'
import type { RasterHandle } from './raster/handle.js'
import { temporalColumns, timeFilter, nextWindow, type TimeColumn, type TimeDomain, normalizePrintLayoutConfig, type AtlasFeatureRow, type BlockSpec, type GroupRow, type LineBlockResult, type PrintLayoutConfig, type TableBlockResult, DRAWN_QUERY, shapesGeoJson, type DrawnShape, type ShapePurpose, type SpatialPredicate, type UnitSystem, clampExaggeration, readExaggeration, TERRAIN_EXAGGERATION, TERRAIN_FAILURE_MESSAGE, DEFAULT_MAP_CONTROLS, readMapControls, type MapControlsPrefs, clusterTiles, computedColumns, formatFromFileName, styleDataColumns, type ComputedColumn, type LabelPoint, type MapData, type RuleSuggestions, type SearchHit, type WorkspaceFile } from '@spatial-explorer/core'
import { DEFAULT_DOMAIN_DISPLAY, DOMAIN_DISPLAY_KEY, type ColumnDomains, type DomainDisplay } from '@spatial-explorer/core'
import { openTilesArchive, TILES_ONLY_REASON, type TilesArchive } from './pmtilesSource.js'
import type { MapCapture, MapShot } from './mapImage.js'
import type { PrintCamera } from './print/camera.js'
import type { DrawTool } from './draw/controller.js'
import { registerTileProvider } from './engineTiles.js'

/** Each store's tile URLs are its own (several viewers share the protocol in one page). */
let viewerSeq = 0

/** A short, stable hash of a string (tile URL keys). */
function hashKey(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

/** The attribute columns a style draws from (spec 010: engine tiles carry only these). */
function styleColumns(style: LayerStyle): string[] {
  // Spec 009: every channel's columns (color, bivariate axes, size).
  const cols = styleDataColumns(style)
  // Spec 008 US6: the extrusion's height column.
  const h = extrusionColumn(style)
  return h && !cols.includes(h) ? [...cols, h] : cols
}

/** A short-lived message shown in the style panel (save/import outcome, format caveats). */
/** The result of the last export (spec 005 data-model ExportOutcome). */
export type ExportOutcome =
  | { kind: 'saved'; location: string; rows: number; bytes: number; notices: string[]; durationMs: number }
  | { kind: 'notSaved' }
  | { kind: 'cancelled'; durationMs: number }
  | { kind: 'failed'; message: string }

export interface StyleNotice {
  kind: 'info' | 'warning' | 'error'
  text: string
}

/** Query lifecycle (spec 002 data-model.md, "Query state transitions"). */
export type QueryPhase = 'idle' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'refused'

export interface QueryTableInfo {
  name: string
  alias: string | null
  crsLabel: string
  rows: number
}

/** Spec 008 US7: what a map image export did. */
export type MapImageOutcome =
  | { kind: 'saved'; location: string; size: string; notes: string[] }
  | { kind: 'cancelled' }
  | { kind: 'failed'; message: string }

/** Spec 008: the engine's check of a typed EPSG code. */
export type ExportCrsCheck = { code: number; state: 'checking' } | { code: number; state: 'ok'; name: string } | { code: number; state: 'invalid'; reason: string }

/** Spec 010 layout (Option A): the side panel and the bottom panel, shared by both shells and remembered. */
export type SideTab = 'style' | 'labels' | 'basemap' | 'controls'
export interface LayoutState {
  sideOpen: boolean
  sideTab: SideTab
  /** Side panel width in px (240–560). */
  sideWidth: number
  bottomTab: 'table' | 'sql'
  bottomCollapsed: boolean
  /** Bottom panel height as a fraction of the main column (0.15–0.85). */
  bottomFraction: number
}
export const DEFAULT_LAYOUT: LayoutState = { sideOpen: false, sideTab: 'style', sideWidth: 300, bottomTab: 'table', bottomCollapsed: false, bottomFraction: 0.32 }

/** A saved layout, checked field by field (anything odd falls back to the default). */
export function readLayout(saved: unknown): LayoutState {
  const s = (saved && typeof saved === 'object' ? saved : {}) as Partial<Record<keyof LayoutState, unknown>>
  const num = (v: unknown, lo: number, hi: number, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d)
  return {
    sideOpen: typeof s.sideOpen === 'boolean' ? s.sideOpen : DEFAULT_LAYOUT.sideOpen,
    sideTab: s.sideTab === 'style' || s.sideTab === 'labels' || s.sideTab === 'basemap' || s.sideTab === 'controls' ? s.sideTab : DEFAULT_LAYOUT.sideTab,
    sideWidth: num(s.sideWidth, 240, 560, DEFAULT_LAYOUT.sideWidth),
    bottomTab: s.bottomTab === 'sql' ? 'sql' : 'table',
    bottomCollapsed: typeof s.bottomCollapsed === 'boolean' ? s.bottomCollapsed : DEFAULT_LAYOUT.bottomCollapsed,
    bottomFraction: num(s.bottomFraction, 0.15, 0.85, DEFAULT_LAYOUT.bottomFraction),
  }
}

/** The time slider (spec 020): a window over a date column, applied as that column's filter. */
export interface TimeSliderState {
  open: boolean
  /** The date and timestamp columns of the displayed result. */
  columns: TimeColumn[]
  column: string | null
  /** The column's whole span; null while it is read, or when no row has a time. */
  domain: TimeDomain | null
  loading: boolean
  /** The window, epoch milliseconds. */
  from: number
  to: number
  playing: boolean
}

const closedTime = (): TimeSliderState => ({ open: false, columns: [], column: null, domain: null, loading: false, from: 0, to: 0, playing: false })

/** The Bin into cells dialog (spec 017): the choices, what they mean for the layer, and what the map shows. */
export interface BinDialogState {
  open: boolean
  spec: BinSpec
  info: BinLayerInfo | null
  /** Which grid systems the engine could load. */
  support: Record<GridSystemId, boolean>
  /** About how many cells the spec gives. */
  estimate: number
  /** The query the spec writes, or null when it is not valid. */
  sql: string | null
  /** What `value` means ("Number of features"). */
  valueLabel: string
  problem: string | null
  /** A preview or the final run is in progress. */
  running: boolean
  /** The map shows exactly this spec. */
  previewed: boolean
  /** More cells than are drawn without asking. */
  overLimit: boolean
  /** Rows the user has selected (what "Selected rows only" would bin). */
  selectedCount: number
  /** Rows the shown cells leave out for having no location; null until a run has finished. */
  skipped: number | null
}

/** The Dot density dialog (spec 022): the choices, what they mean for the layer, and what the map shows. */
export interface DotDialogState {
  open: boolean
  spec: DotSpec
  info: DotLayerInfo | null
  /** About how many dots the spec gives. */
  estimate: number
  /** The query the spec writes, or null when it is not valid. */
  sql: string | null
  /** The legend title ("One dot = 500"). */
  label: string
  problem: string | null
  /** A preview or the final run is in progress. */
  running: boolean
  /** The map shows exactly this spec. */
  previewed: boolean
  /** More dots than are drawn without asking. */
  overLimit: boolean
}

export interface ViewerStore {
  readonly session: ViewerSession
  /** The open file's query session (spec 002), or null before a file is open. */
  readonly querySession: QuerySession | null
  // --- spec 002: query ---------------------------------------------------
  readonly queryText: string
  setQueryText(text: string): void
  readonly queryPhase: QueryPhase
  /** Spec 010: bumps when a query returns a result (the layout then shows the Table tab). */
  readonly resultSeq: number
  /** The status line text (FR-010), e.g. "✓ 8 rows · 8 mapped · 84 ms". */
  readonly queryStatus: string
  readonly queryError: EngineError | null
  /** Position of the last error in editor offsets, for the editor squiggle (FR-008). */
  readonly queryErrorRange: { from: number; to: number } | null
  readonly queryTable: QueryTableInfo | null
  readonly resultCrs: { label: string; source: 'layer' | 'detected' | 'engine' | 'override' } | null
  readonly crsOverride: number | null
  setCrsOverride(epsg: number | null): void
  readonly runStartedAt: number | null
  /** Spec 007: the attribute table pages the whole result (FR-011). */
  readonly tableTotal: number
  readonly tableSort: { column: string; dir: 'asc' | 'desc' } | null
  /** Bumps when the result or the sort changes: loaded pages are stale. */
  readonly tableRevision: number
  /** A big result whose pages and views re-run the query (said once in the table header). */
  readonly tableReRuns: boolean
  setTableSort(sort: { column: string; dir: 'asc' | 'desc' } | null): void
  /** One page of rows (PAGE_SIZE) at `offset`, in the current sort; null when there's nothing to page. */
  loadPage(offset: number): Promise<TablePage | null>
  /** Where a row sits in the table now (sort and filters applied), or null; for scrolling to a row whose page is not loaded. */
  rowPosition(id: string | number): Promise<number | null>
  // --- Spec 008 US2: columns, filters, selection --------------------------
  /** Columns hidden in the table (FR-008/FR-009): remembered per file for the file's own columns. */
  readonly hiddenColumns: ReadonlySet<string>
  setHiddenColumns(hidden: string[]): void
  /** The table filters (FR-010), as parsed: invalid ones carry `valid: false` and a reason. */
  readonly filters: readonly ColumnFilter[]
  /** Replaces the filter on `column` (null removes it). */
  setFilter(column: string, filter: ColumnFilter | null): void
  clearFilters(): void
  /** "N of M" (FR-011) while filters or "show selected only" narrow the rows; null otherwise or while counting. */
  readonly filterCounts: { total: number; matching: number } | null
  /** True while the narrowed rows are being counted. */
  readonly filtering: boolean
  /** The ticked rows (FR-012): ids, or every row matching the filters. */
  readonly selection: Selection
  readonly selectedCount: number
  toggleSelected(id: number, selected?: boolean): void
  /** Map click (FR-012): replace the selection with one feature; with `add`, toggle it instead (Ctrl/Cmd). */
  selectOnMap(id: number | null, add: boolean): void
  selectAllMatching(): void
  clearSelection(): void
  readonly showSelectedOnly: boolean
  setShowSelectedOnly(on: boolean): void
  zoomToSelection(): Promise<void>
  /** Fits the map to a WGS84 box once per new request. */
  readonly fitRequest: { bbox: [number, number, number, number]; seq: number } | null
  /** Spec 008 FR-023: flat map or globe, remembered for the user. */
  readonly projection: 'mercator' | 'globe'
  setProjection(projection: 'mercator' | 'globe'): void
  /** The map's camera after its last move (null before the first). */
  readonly mapCamera: { center: [number, number]; zoom: number; pitch: number; bearing: number } | null
  /** Spec 024: the feed's other layer (stops beside routes, or the reverse), drawn on the map with the same style and no part in the table; null for any other file. */
  readonly companionData: MapData | null
  /** The map's zoom as it moves (a frame at a time), or null before the first move; `mapCamera` has it only after the move ends. */
  readonly mapZoom: number | null
  setMapZoom(zoom: number): void
  /** The map moved: its camera and (spec 010) its WGS84 bounds. */
  setMapCamera(camera: { center: [number, number]; zoom: number; pitch: number; bearing: number }, bounds?: [number, number, number, number]): void
  /** The layer to draw: the result, or (for a table-only result) the previous one, dimmed (FR-006). */
  readonly mapLayer: Layer | null
  readonly mapDimmed: boolean
  /** Bumps after every finished run (test hooks wait on it). */
  readonly runCount: number
  // --- Spec 005: export ---------------------------------------------------
  readonly exportOpen: boolean
  /** Spec 008 US8: place search is on (VS Code: the `spatialExplorer.placeSearch.enabled` setting). */
  readonly placeSearchEnabled: boolean
  /** The host has a setting to turn place search off (VS Code), so the notice can point to it. */
  readonly placeSearchConfigurable: boolean
  /** Whether the place search privacy notice was already shown (asked once per user). */
  placeSearchNoticeShown(): Promise<boolean>
  /** Print text styles (constitution v1.10.0): whether the user agreed to fetch Google Fonts (null: not asked yet). */
  googleFontsConsent(): Promise<'granted' | 'denied' | null>
  /** Remembers the answer; null forgets it (the question is asked again). */
  setGoogleFontsConsent(value: 'granted' | 'denied' | null): void
  markPlaceSearchNoticeShown(): void
  /** Fits the map to a WGS84 box (a found place). */
  fitTo(bbox: [number, number, number, number]): void
  /** Spec 010 phase 10: text values of the displayed result containing `q` (the search box). */
  searchValues(q: string): Promise<SearchHit[]>
  /** Spec 018: whether the displayed result can be searched by words (text columns and the `fts` extension). */
  wordSearchAvailable(): Promise<boolean>
  /** Spec 018: rows whose text has every word of `q`, best first; `onIndexing` is called when the index is being built. */
  searchWords(q: string, onIndexing?: () => void): Promise<SearchHit[]>
  /** Spec 008 US7: the map image dialog. */
  readonly mapImageOpen: boolean
  openMapImage(): void
  closeMapImage(): void
  /** MapView hands over its capture once the map is ready. */
  setMapCapture(capture: MapCapture): void
  /** MapView hands over the composer's view of the map (zoom, extent box) once the map is ready. */
  setPrintCamera(camera: PrintCamera): void
  readonly printCamera: PrintCamera | null
  /** Spec 016: the map as captured for a page (cut to `clip` when given). */
  captureMap(opts: { ratio: number; clip?: [number, number, number, number] | null; mask?: GeoJSON.Feature | null }): Promise<MapShot>
  /** Spec 016: an atlas's coverage features (the displayed rows): ids, bounds, attributes and, for lines, geometry. */
  printAtlasFeatures(withGeometry: boolean, limit: number): Promise<{ rows: AtlasFeatureRow[]; attributes: string[]; truncated: boolean }>
  /** Spec 016: a feature's geometry (WGS84) by its row id: the polygon an atlas page masks around. */
  printFeatureGeometry(rowId: number): Promise<GeoJSON.Feature | null>
  /** Spec 016: what a data block shows, from the displayed rows. */
  printBlock(spec: BlockSpec): Promise<TableBlockResult | GroupRow[] | LineBlockResult | null>
  /** Issue 9: the rows of the open file whose geometry was repaired, could not be, or is missing (the notice's Details). */
  geometryIssues(): Promise<{ rows: GeometryIssueRow[]; total: number }>
  /** Spec 016: saves a page through the host (VS Code: a save dialog next to the data; web: a download). */
  savePrintFile(name: string, bytes: Uint8Array): Promise<{ saved: boolean; location?: string }>
  /** Spec 016: the composer's settings, remembered through HostAdapter.saveState('printLayout'). */
  loadPrintLayout(): Promise<PrintLayoutConfig | null>
  savePrintLayout(config: PrintLayoutConfig): void
  /** The open file's name without its extension: the base of the pages' file names. */
  readonly printBaseName: string
  /** Set when the basemap failed to load and fell back to blank: it is not in the page either. */
  readonly basemapMissingFromPrint: boolean
  openExport(): void
  closeExport(): void
  readonly exportRequest: ExportRequest
  setExportRequest(patch: Partial<ExportRequest>): void
  /** What an export would do now, or null when there's nothing to export. */
  readonly exportPlan: ExportPlan | null
  /** Spec 008: the engine's check of a typed EPSG code (export to another CRS). */
  readonly exportCrsCheck: ExportCrsCheck | null
  /** Spec 008: why the chosen output CRS can't be used yet (blocks the dialog's Export button only). */
  readonly exportCrsProblem: string | null
  /** Spec 008: the displayed data's WGS84 extent (the CRS picker suggests CRSs for it). */
  readonly exportExtent: Bbox | null
  /** Why Export is unavailable right now (a query is running, nothing open), or null. */
  readonly exportDisabled: string | null
  readonly exportPhase: 'idle' | 'running' | 'done' | 'failed' | 'cancelled'
  /** Rows written (null while an engine COPY runs) and when the export started. */
  readonly exportProgress: { rows: number | null; startedAt: number } | null
  readonly exportOutcome: ExportOutcome | null
  runExport(): Promise<void>
  cancelExport(): Promise<void>
  /** Text of the last statement that actually ran. */
  readonly lastRunText: string | null
  /** The displayed result's mapped geometry column, or null for a table-only result. */
  readonly resultGeometryColumn: string | null
  /** Recent queries for the open file, newest first (FR-016; US5). */
  readonly history: QueryHistoryEntry[]
  /** Puts a history entry in the editor without running it (FR-016). */
  loadFromHistory(entry: QueryHistoryEntry): void
  runQuery(selection: { from: number; to: number }): Promise<void>
  /** Live catalog for autocomplete (FR-015); refreshed after open and after temp DDL. */
  readonly catalog: CatalogSnapshot | null
  /** True when the editor holds edits that haven't run yet (Reset asks first). */
  readonly queryEdited: boolean
  /** The query showing the whole file, by the file's own name. */
  readonly defaultQuery: string
  /** FR-011: back to the view as opened: default query, rows, extent, style. */
  resetQuery(): Promise<void>
  cancelQuery(): Promise<void>
  readonly style: LayerStyle
  /** The style resolved against the displayed result (spec 003): what the map and legend draw. */
  readonly resolvedStyle: ResolvedStyle
  /** The displayed result without reactive proxies, for classification and pickers. */
  readonly displayedLayer: Layer | null
  /** Spec 007: a style is being classified over a big result (shown after 300 ms). */
  readonly classifying: boolean
  /** Spec 008 FR-003: the graduated column's value distribution, or null (not graduated, or loading). */
  readonly styleHistogram: ValueHistogram | null
  /** Spec 008 US6: the displayed polygons are extruded (the map draws them raised). */
  readonly extruded: boolean
  /** Spec 008 US6: polygons drawn flat by the extrusion, or null (unknown, or a constant height). */
  readonly extrusionFlat: number | null
  /** Spec 008 US6: a height scale that makes `column` visible at the layer's extent (1 when unknown). */
  suggestExtrusionScale(column: string): Promise<number>
  /** Spec 010: example rules from the data (a numeric column's median, a text column's most common value). */
  ruleSuggestions(): Promise<RuleSuggestions>
  /** Heatmap, automatic size: a radius in meters from the point spacing, or null. */
  suggestHeatmapRadius(): Promise<{ meters: number; latitude: number } | null>
  /** What the style panel resolves against: columns, rows, distinct counts. */
  readonly styleInput: ResolveInput | null
  /** Legend collapsed (spec 003 FR-010), remembered via HostAdapter state. */
  readonly legendCollapsed: boolean
  setLegendCollapsed(collapsed: boolean): void
  /** Spec 010: the panels' arrangement, remembered through HostAdapter.saveState('layout'). */
  readonly layout: LayoutState
  setLayout(patch: Partial<LayoutState>): void
  /** FR-009: hide or show one class on the map. */
  setClassVisible(key: string, visible: boolean): void
  /** Spec 011: shows or hides a class of another property set by a column (from the legend). */
  setChannelClassVisible(channel: ChannelId, key: string, visible: boolean): void
  /** Where the current style came from, e.g. "world.qml"; null for defaults or local edits. */
  readonly styleSource: string | null
  readonly styleNotice: StyleNotice | null
  /** True when the style was edited since it was loaded, imported or saved. */
  readonly styleDirty: boolean
  /** Bumps on every host theme change, so canvas colors can be re-read (CLAUDE.md theming). */
  readonly themeRevision: number
  /** Bumps when a feature should be zoomed to; MapView reacts to it. */
  readonly zoomRequest: { id: string | number; seq: number } | null
  readonly canSaveSidecar: boolean
  /** 'auto' (the initial value) follows the host theme (FR-009/FR-017) until the user picks one. */
  readonly basemapChoice: BasemapChoice
  /** User-chosen blank background color; null = match the host theme (the default). Remembered via HostAdapter.saveState. */
  readonly blankColor: string | null
  setBlankColor(color: string | null): void
  /** Spec 014: which map buttons show and where, a user preference remembered through HostAdapter state. */
  readonly mapControls: MapControlsPrefs
  setMapControls(prefs: MapControlsPrefs): void
  /** Spec 014: the columns a layer's hover tooltip can show, the ones it shows (the user's choice, else the first three), and the setter. */
  readonly tooltipAvailable: string[]
  readonly tooltipColumns: string[]
  setTooltipColumns(columns: string[]): void
  /** Spec 014: a feature's attributes by its stable id (the tooltip in tiles mode, where a tile carries only the style's columns). Cached. */
  tooltipRecord(id: number): Promise<Record<string, unknown> | null>
  /** Spec 014: 3D terrain. On or off for this session (the map opens flat); the exaggeration is remembered for the user. */
  readonly terrain: { on: boolean; exaggeration: number }
  setTerrain(on: boolean): void
  setTerrainExaggeration(value: number): void
  /** The tiles failed: terrain goes off and this says why (null: nothing to say). */
  readonly terrainNotice: string | null
  reportTerrainFailure(): void
  dismissTerrainNotice(): void
  /** Spec 014: shapes drawn on the map: scratch geometry for queries and filters (never edits to the data). */
  readonly shapes: readonly DrawnShape[]
  /** The open drawing tool (null: none): what it is for, and which tool. */
  readonly drawTool: { purpose: ShapePurpose; tool: DrawTool } | null
  /** Spec 027: what the last profile line or area drawn over the raster says. */
  readonly rasterProbe: Probe | null
  /** The latest profile and the latest area statistics (each in its tab of the bottom panel), and the tab shown. */
  readonly profileProbe: Probe | null
  readonly areaProbe: Probe | null
  readonly probeTab: ProbeKind
  setProbeTab(kind: ProbeKind): void
  /** Takes an answer (of one kind, or both) and its shape off the map. */
  clearRasterProbe(kind?: ProbeKind): void
  /** The place of the profile chart the pointer is on, marked on the map (null: none). */
  readonly probeMarker: [number, number] | null
  setProbeMarker(place: readonly number[] | null): void
  /** Saves the profile as a CSV file (a download on the web). */
  saveRasterExport(name: string, content: string | Uint8Array): Promise<void>
  /** Says over the map that something the person asked for failed. */
  noteFailure(text: string): void
  /** The name of the file that is open (for the names of what is saved from it). */
  readonly openFileName: string | null
  /** Opens a purpose's tools (draw, measure, select by shape); the same purpose again closes them. */
  toggleDrawPurpose(purpose: ShapePurpose): void
  setDrawTool(tool: DrawTool | null): void
  readonly drawUnits: UnitSystem
  setDrawUnits(units: UnitSystem): void
  /** The map reports its finished shapes (the `drawn` table follows). */
  setShapes(shapes: DrawnShape[]): void
  /** A shape was just drawn: one drawn to select rows selects them (`additive`: Ctrl or Cmd, adds). */
  onShapeDrawn(shape: DrawnShape, additive: boolean): void
  readonly shapesRequest: { seq: number; clear?: boolean; remove?: string[] } | null
  clearShapes(): void
  readonly shapePredicate: SpatialPredicate
  setShapePredicate(predicate: SpatialPredicate): void
  /** The rows are narrowed to those meeting the predicate against the shapes. */
  readonly shapeFilterOn: boolean
  setShapeFilter(on: boolean): void
  /** Selects the rows meeting the predicate against all the shapes; resolves to how many. */
  selectInShapes(additive?: boolean): Promise<number>
  /** Spec 023: what the snippet library fills its queries with (null before a layer is open). */
  readonly snippetContext: SnippetContext | null
  // --- Spec 017: Bin into cells (H3 and A5) ---
  readonly binDialog: BinDialogState
  /** Why Bin into cells is not available for what is open, or null. */
  readonly binUnavailable: string | null
  /** Spec 020: the time slider's state, why it is not available for what is open (or null), and its actions. */
  readonly timeSlider: TimeSliderState
  readonly timeSliderUnavailable: string | null
  openTimeSlider(): Promise<void>
  closeTimeSlider(): void
  setTimeColumn(column: string): Promise<void>
  setTimeWindow(from: number, to: number): void
  toggleTimePlay(): void
  openBinDialog(): Promise<void>
  /** Changes the choices; the preview redraws when the result would be small. */
  setBinSpec(patch: Partial<BinSpec>): void
  /** Keeps the bin (running it if the map does not show it yet), shows its SQL, closes the dialog. `confirmed` allows a very large result. */
  applyBin(confirmed?: boolean): Promise<void>
  /** Closes the dialog and restores the query, the result and the style from before. */
  cancelBin(): Promise<void>
  // --- Spec 022: Dot density ---
  readonly dotDialog: DotDialogState
  /** Why Dot density is not available for what is open (it needs a layer of polygons with a number column), or null. */
  readonly dotUnavailable: string | null
  openDotDialog(): Promise<void>
  /** Changes the choices; the preview redraws when the result would be small. */
  setDotSpec(patch: Partial<DotSpec>): void
  /** Keeps the dots (running them if the map does not show them yet), shows the SQL, closes the dialog. `confirmed` allows a very large result. */
  applyDots(confirmed?: boolean): Promise<void>
  /** Closes the dialog and restores the query, the result and the style from before. */
  cancelDots(): Promise<void>
  /** Puts a query for the shapes into the SQL editor. */
  insertShapesQuery(): boolean
  /** Shows the shapes as a layer (`SELECT * FROM drawn`), so every export format applies. */
  showShapesAsLayer(): Promise<void>
  exportShapes(): Promise<void>
  readonly shapesNotice: string | null
  readonly basemap: BasemapCatalogEntry
  /** Short FR-016 message after a basemap failure; null when fine. */
  readonly basemapNotice: string | null
  /** The opened file changed on disk since it was loaded (hosts that can watch files). */
  readonly sourceChanged: boolean
  reloadSource(): void
  setBasemap(choice: BasemapChoice): void
  /**
   * Spec 010: a "More basemaps…" entry. Reads the provider's key; without a
   * needed key it asks for one (`keyRequest`) and returns 'needsKey'.
   */
  chooseGalleryBasemap(id: string): Promise<'applied' | 'needsKey'>
  /** Which keyed providers have a stored key (never the keys themselves). */
  readonly basemapKeys: Readonly<Record<string, boolean>>
  /** Stores (or with null, removes) a provider's key, then retries a choice that was waiting for it. */
  setBasemapKey(provider: string, key: string | null, region?: string | null): Promise<void>
  /** Amazon Location: the AWS region its styles are served from (not a secret: a saved setting). */
  readonly awsRegion: string | null
  /** A gallery choice waiting for its provider's key (the gallery shows the key form). */
  readonly keyRequest: { basemapId: string; provider: string; providerName: string; needsRegion: boolean } | null
  cancelKeyRequest(): void
  /** A gallery entry's URLs with the stored key (previews); null when it needs a key the user hasn't given. */
  galleryPreviewUrls(id: string): Promise<{ url?: string; tiles?: string[] } | null>
  /** Where basemap keys are kept (the key form says so). */
  readonly keyStorage: 'vscode' | 'browser'
  reportBasemapFailure(message: string): void
  dismissBasemapNotice(): void
  prewarm(): void
  load(): Promise<void>
  /** Spec 008 US3: the layers of a multi-layer file, and the one shown; empty for single-layer files. */
  readonly fileLayers: ReadonlyArray<{ name: string; geometryType: string | null; featureCount: number | null; sqlName?: string }>
  /** Spec 010 phase 9: data files a query can name (VS Code: the workspace; web: the open file and added ones). */
  readonly workspaceFiles: ReadonlyArray<WorkspaceFile>
  /** Web: files can be added for queries (a picker or a drop). */
  readonly canAddWorkspaceFiles: boolean
  addWorkspaceFiles(files?: File[]): Promise<void>
  readonly activeLayer: string | null
  /**
   * Shows another layer of the file (FR-016). A layer with geometry is opened
   * as `layer`; a table without geometry is shown as a query result. Each
   * layer keeps its own style for the session.
   */
  switchLayer(name: string): Promise<void>
  /** Spec 007 US5: the open PMTiles archive (the map draws its tiles), or null. */
  readonly tiles: TilesArchive | null
  /** FR-009a: why SQL, the table, styling and export aren't available (PMTiles), or null. */
  readonly tilesOnlyReason: string | null
  /** A PMTiles feature clicked on the map: shown by the inspector. */
  inspectTileFeature(feature: Feature | null): void
  // --- spec 026: raster view ---------------------------------------------
  /** Which kind of layer is open. */
  readonly layerKind: LayerKind
  /** What the interface shows for it (a raster hides everything that needs rows). */
  readonly capabilities: Capabilities
  /** The open raster, or null. */
  readonly raster: RasterHandle | null
  /** How it is drawn, or null when no raster is open. */
  readonly rasterStyle: RasterStyle | null
  /** Bumped when the raster's picture changes: part of the tile URL. */
  readonly rasterVersion: number
  /** Spec 027: the version of the relief tiles and how they pack the values of the band drawn. */
  readonly rasterDemVersion: number
  readonly rasterDemEncoding: DemEncoding | null
  /** The band values under the cursor, or null. */
  readonly pixel: PixelReading | null
  /** The facts card is open. */
  readonly rasterCardOpen: boolean
  setRasterStyle(patch: Partial<RasterStyle>): void
  /** Replaces the whole style (the panel's edits that drop a key, like going back to one range for all bands). */
  replaceRasterStyle(style: RasterStyle): void
  /** Writes the style beside the file (VS Code) or downloads it (web), as a QGIS `.qml`. */
  saveRasterStyle(): Promise<void>
  /** Loads a QGIS raster style (.qml) the user picks. */
  importRasterStyle(): Promise<void>
  /** Back to the style the file starts with (its percentiles, a ramp or colors). */
  resetRasterStyle(): void
  setPixel(reading: PixelReading | null): void
  setRasterCardOpen(open: boolean): void
  /** Spec 007 FR-004: a whole read over the threshold, waiting for the user (ReadWholeDialog). */
  readonly wholeReadPrompt: { sizeBytes: number; format: string } | null
  answerWholeRead(open: boolean): void
  /** Spec 013: a zip holding several datasets, waiting for the person to choose one (ZipChoiceDialog). */
  readonly datasetPrompt: { datasets: Array<{ name: string; size: number }> } | null
  answerDataset(name: string | null): void
  /** Spec 013: a geodatabase layer that records no coordinate system, waiting for the person to name one (GdbCrsDialog). */
  readonly crsPrompt: { layerName: string } | null
  answerCrs(epsg: number | null | undefined): void
  /** Spec 013: what the open is doing, in words, while a geodatabase is read (null otherwise). */
  readonly openNote: string | null
  /** Spec 013: the coded domains of the open geodatabase layer (column to code to description), for display. */
  readonly columnDomains: ColumnDomains
  /** Descriptions (default) or codes; remembered. */
  readonly domainDisplay: DomainDisplay
  setDomainDisplay(mode: DomainDisplay): void
  /** Spec 007: the open in progress (null when none), its whole-file facts as soon as known, and Cancel (FR-001, FR-002). */
  readonly openPhase: OpenPhase | null
  readonly openStartedAt: number | null
  readonly openFacts: DatasetFacts | null
  cancelOpen(): Promise<void>
  /** Spec 010: how the map draws the displayed result: GeoJSON once, or engine tiles. Null before the first draw. */
  readonly drawMode: DrawMode | null
  /** GeoJSON mode: every mappable feature of the result (plain objects, never proxied). */
  readonly mapData: MapData | null
  /** GeoJSON mode, labels on: polygons' label points for the current mapData (null until read). */
  readonly labelPoints: readonly LabelPoint[] | null
  /** Tiles mode: the vector source URL template (`se-tiles://key/{z}/{x}/{y}`). */
  readonly tileUrl: string | null
  /** The GeoJSON load takes longer than 300 ms; drawProgress counts its features so far. */
  readonly drawLoading: boolean
  readonly drawProgress: number | null
  /** "Load all" was chosen for this result: the map offers "Draw as tiles" back. */
  readonly loadedAll: boolean
  /** Draws this result as GeoJSON whatever its size. */
  loadAll(): void
  /** Back to tiles after "Load all". */
  drawAsTiles(): void
  /** Test hook: engine calls made to draw (allFeatures and tiles). */
  readonly drawCalls: number
  /** A drawn feature (GeoJSON mode) as the inspector shows it, or null. */
  drawnFeature(id: string | number): Feature | null
  /** What the map should say about the drawing (FR-014 out of memory, FR-016 fallback). */
  readonly viewNotice: { text: string; kind: 'info' | 'warning'; dismissible: boolean } | null
  /** A selected feature outside the drawn set, fetched by id and drawn highlighted (FR-008). */
  readonly outsideFeature: Feature | null
  /** The full record of a map-selected feature (view rows carry only the style's columns). */
  readonly detailFeature: Feature | null
  /** The map drew the latest data (MapLibre idle after setData). */
  notifyPainted(): void
  dismissViewNotice(): void
  /** The map's last bounds (WGS84). */
  readonly lastViewBbox: [number, number, number, number] | null
  /** Moves the camera (test hooks); MapView applies each new request once. */
  readonly cameraRequest: { center: [number, number]; zoom: number; pitch?: number; bearing?: number; seq: number } | null
  /** Moves the map at once (spec 008: with tilt and rotation, for share links). */
  jumpTo(center: [number, number], zoom: number, pitch?: number, bearing?: number): void
  /** The opened file's size in bytes, when known (share links name the file by name and size). */
  readonly openedSize: number | null
  selectFeature(id: string | number | null): void
  zoomToFeature(id: string | number): void
  setCursor(coords: { lon: number; lat: number; elevation?: number | null } | null): void
  setStyle(patch: Partial<LayerStyle>): void
  /**
   * Spec 008 FR-004: shows `next` on the map and legend without committing it
   * (not marked modified, not saved). `null` restores the committed style. The
   * next `setStyle` commits on top of the committed style, not the preview.
   */
  previewStyle(next: LayerStyle | null): void
  resetStyle(): void
  saveStyle(): Promise<void>
  /** Spec 008 FR-006: the Save menu. `qml` is the sidecar (same as `saveStyle`); others are saved or downloaded. */
  saveStyleAs(format: StyleFormat): Promise<void>
  exportStyle(format: StyleFormat): Promise<void>
  importStyle(): Promise<void>
  dismissStyleNotice(): void
}

export function createViewerStore(hostAdapter: HostAdapter, duckdbAssets: DuckDbAssetUrls): ViewerStore {
  const session = $state<ViewerSession>(createInitialViewerSession())
  let style = $state<LayerStyle>({ ...DEFAULT_LAYER_STYLE })
  let styleSource = $state<string | null>(null)
  let styleNotice = $state<StyleNotice | null>(null)
  let styleDirty = $state(false)
  let themeRevision = $state(0)
  let zoomRequest = $state<{ id: string | number; seq: number } | null>(null)
  let basemapChoice = $state<BasemapChoice>('auto')
  let basemapNotice = $state<string | null>(null)
  // Falls back to blank after a failure, until the user picks again.
  let basemapFailed = $state(false)
  let sourceChanged = $state(false)
  let blankColor = $state<string | null>(null)
  const BLANK_COLOR_KEY = 'basemap.blankColor'
  // Spec 010 T042: the basemap choice is remembered; gallery entries with a key resolve here.
  const BASEMAP_CHOICE_KEY = 'basemap.choice'
  let resolvedGallery = $state.raw<BasemapCatalogEntry | null>(null)
  let basemapKeys = $state<Record<string, boolean>>({})
  let keyRequest = $state<{ basemapId: string; provider: string; providerName: string; needsRegion: boolean } | null>(null)
  const AWS_REGION_KEY = 'basemap.awsRegion'
  let awsRegion = $state<string | null>(null)
  void hostAdapter
    .loadState<string>(AWS_REGION_KEY)
    .then((saved) => {
      if (typeof saved === 'string' && /^[a-z]{2}(-[a-z]+)+-\d$/.test(saved)) awsRegion = saved
    })
    .catch(() => {})
  let basemapSeq = 0
  const LEGEND_COLLAPSED_KEY = 'legend.collapsed'
  // Spec 014: the hover tooltip's columns. A choice belongs to the layer's column set (a new layer starts over), not to the file.
  let tooltipChoice = $state<{ signature: string; columns: string[] } | null>(null)
  // A plain cache, not reactive state.
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  let tooltipCache: { seq: number; rows: Map<number, Record<string, unknown>> } = { seq: -1, rows: new Map() }
  // Spec 014: terrain. Off at every start (as the globe); the exaggeration is the user's.
  const TERRAIN_EXAGGERATION_KEY = 'terrain.exaggeration'
  let terrainOn = $state(false)
  let terrainExaggeration = $state<number>(TERRAIN_EXAGGERATION.default)
  let terrainNotice = $state<string | null>(null)
  void hostAdapter
    .loadState<unknown>(TERRAIN_EXAGGERATION_KEY)
    .then((saved) => {
      if (saved !== undefined) terrainExaggeration = readExaggeration(saved)
    })
    .catch(() => {})
  const MAP_CONTROLS_KEY = 'mapControls'
  // The second layout: positions of the legend, scale bar and north arrow changed, so earlier choices are left behind.
  const PRINT_LAYOUT_KEY = 'printLayout.2'
  // Spec 014: drawn shapes. Scratch geometry for this viewer; the unit system is the user's.
  const DRAW_UNITS_KEY = 'draw.units'
  let shapes = $state.raw<DrawnShape[]>([])
  let drawTool = $state.raw<{ purpose: ShapePurpose; tool: DrawTool } | null>(null)
  let shapesRequest = $state.raw<{ seq: number; clear?: boolean; remove?: string[] } | null>(null)
  let drawUnits = $state<UnitSystem>('metric')
  let shapePredicate = $state<SpatialPredicate>('intersects')
  let shapeFilterOn = $state(false)
  let shapesNotice = $state<string | null>(null)
  let drawnTimer: ReturnType<typeof setTimeout> | null = null
  void hostAdapter
    .loadState<unknown>(DRAW_UNITS_KEY)
    .then((saved) => {
      if (saved === 'metric' || saved === 'imperial') drawUnits = saved
    })
    .catch(() => {})
  let mapControls = $state<MapControlsPrefs>(DEFAULT_MAP_CONTROLS)
  let mapControlsTouched = false
  void hostAdapter
    .loadState<unknown>(MAP_CONTROLS_KEY)
    .then((saved) => {
      // A change made before the saved choices arrived wins.
      if (saved !== undefined && !mapControlsTouched) mapControls = readMapControls(saved)
    })
    .catch(() => {})
  let legendCollapsed = $state(false)
  const LAYOUT_KEY = 'layout'
  let layout = $state<LayoutState>({ ...DEFAULT_LAYOUT })
  let layoutTouched = false
  let layoutSave: ReturnType<typeof setTimeout> | null = null
  void hostAdapter
    .loadState<unknown>(LAYOUT_KEY)
    .then((saved) => {
      // A change made before the saved layout arrived wins.
      if (saved !== undefined && !layoutTouched) layout = readLayout(saved)
    })
    .catch(() => {})
  void hostAdapter
    .loadState<boolean>(LEGEND_COLLAPSED_KEY)
    .then((saved) => {
      if (typeof saved === 'boolean') legendCollapsed = saved
    })
    .catch(() => {})
  void hostAdapter
    .loadState<string | null>(BLANK_COLOR_KEY)
    .then((saved) => {
      if (typeof saved === 'string' && /^#[0-9a-f]{6}$/i.test(saved)) blankColor = saved
    })
    .catch(() => {})
  hostAdapter.onSourceChanged?.(() => {
    if (session.loadState === 'ready' || session.loadState === 'error') sourceChanged = true
  })

  session.basemapAppearance = themeAppearance(hostAdapter.getTheme())
  hostAdapter.onThemeChange((theme) => {
    const appearance = themeAppearance(theme)
    if (appearance !== session.basemapAppearance && basemapChoice === 'auto') {
      // A theme switch is a fresh attempt at the new default (FR-017).
      basemapFailed = false
      basemapNotice = null
    }
    session.basemapAppearance = appearance
    syncBasemapEnabled()
    themeRevision++
  })

  const basemap = $derived.by(() => {
    if (basemapFailed) return resolveBasemap('blank', session.basemapAppearance)
    if (resolvedGallery && resolvedGallery.id === basemapChoice) return resolvedGallery
    return resolveBasemap(basemapChoice, session.basemapAppearance)
  })

  function applyBasemapChoice(choice: BasemapChoice, persist: boolean): void {
    basemapChoice = choice
    basemapFailed = false
    basemapNotice = null
    syncBasemapEnabled()
    if (persist) void hostAdapter.saveState(BASEMAP_CHOICE_KEY, choice).catch(() => {})
  }

  async function readKey(provider: string): Promise<string | null> {
    try {
      return (await hostAdapter.getSecret?.(basemapKeyName(provider))) ?? null
    } catch {
      return null
    }
  }

  /**
   * A gallery choice with its key. Without a needed key: a user's pick asks for
   * one; a restored choice falls back to the theme default with a notice.
   */
  async function useGalleryBasemap(id: string, from: 'user' | 'restore'): Promise<'applied' | 'needsKey'> {
    const seq = ++basemapSeq
    const g = findGalleryBasemap(id)
    if (!g) {
      if (from === 'restore') applyBasemapChoice('auto', false)
      return 'applied'
    }
    // The same basemap as a featured row: that row is the choice (its preview, its theme default).
    if (g.featuredId) {
      basemapSeq++
      keyRequest = null
      applyBasemapChoice(g.featuredId, from === 'user')
      return 'applied'
    }
    const key = g.key === 'none' ? null : await readKey(g.provider)
    if (seq !== basemapSeq) return 'applied' // a newer choice won
    let urls: Awaited<ReturnType<typeof resolveGalleryUrls>>
    try {
      urls = await resolveGalleryUrls(g, key, g.region ? awsRegion : null)
    } catch (err) {
      // Google's session request failed: the key is likely wrong or lacks the Map Tiles API.
      if (seq !== basemapSeq) return 'applied'
      basemapNotice = `${g.name}: ${err instanceof Error ? err.message : String(err)}`
      return 'applied'
    }
    if (seq !== basemapSeq) return 'applied'
    if ('needsKey' in urls) {
      if (from === 'user') {
        keyRequest = { basemapId: g.id, provider: g.provider, providerName: g.providerName, needsRegion: !!g.region }
        return 'needsKey'
      }
      applyBasemapChoice('auto', true)
      basemapNotice = `${g.name} needs an API key. Showing ${resolveBasemap('auto', session.basemapAppearance).name}.`
      return 'needsKey'
    }
    resolvedGallery = toCatalogEntry(g, urls, key !== null && g.key !== 'none')
    keyRequest = null
    applyBasemapChoice(g.id, from === 'user')
    return 'applied'
  }

  // Which keyed providers have a key, and the remembered choice.
  void Promise.all(Object.keys(KEY_SIGNUP).map(async (p) => [p, (await readKey(p)) !== null] as const)).then((pairs) => {
    basemapKeys = Object.fromEntries(pairs)
  })
  void hostAdapter
    .loadState<string>(BASEMAP_CHOICE_KEY)
    .then((saved) => {
      // Only while nothing was chosen in this session.
      if (typeof saved !== 'string' || saved === 'auto' || basemapChoice !== 'auto' || basemapSeq > 0) return
      if (findGalleryBasemap(saved)) void useGalleryBasemap(saved, 'restore')
      else if (BASEMAP_CATALOG.some((e) => e.id === saved)) applyBasemapChoice(saved, false)
    })
    .catch(() => {})
  /** Keeps the session's informational flag in step with the derived entry. */
  function syncBasemapEnabled(): void {
    session.basemapEnabled = basemap.type !== 'blank'
  }
  syncBasemapEnabled()

  let currentFileName: string | null = null
  // The viewer's query session (spec 002). Deliberately not $state: it holds
  // live engine connections, which must never be proxied or posted.
  let querySession: QuerySession | null = null
  let workspaceFiles = $state.raw<WorkspaceFile[]>([])
  async function refreshWorkspaceFiles(): Promise<void> {
    if (!hostAdapter.listWorkspaceFiles) return
    try {
      workspaceFiles = await hostAdapter.listWorkspaceFiles()
    } catch {
      workspaceFiles = []
    }
  }
  hostAdapter.onWorkspaceFilesChanged?.(() => void refreshWorkspaceFiles())

  // --- spec 002: query state ------------------------------------------------
  let queryText = $state(DEFAULT_QUERY)
  let queryPhase = $state<QueryPhase>('idle')
  let resultSeq = $state(0)
  let queryStatus = $state('')
  let queryError = $state<EngineError | null>(null)
  let queryErrorRange = $state<{ from: number; to: number } | null>(null)
  let queryTable = $state<QueryTableInfo | null>(null)
  let resultCrs = $state<{ label: string; source: 'layer' | 'detected' | 'engine' | 'override' } | null>(null)
  let crsOverride = $state<number | null>(null)
  let runStartedAt = $state<number | null>(null)
  // Spec 007: the table's paging state.
  let tableSort = $state<{ column: string; dir: 'asc' | 'desc' } | null>(null)
  let tableRevision = $state(0)
  let mapLayer = $state.raw<Layer | null>(null)
  // The displayed result, unproxied: classification walks every row, which
  // must not create a reactive signal per attribute (spec 003 T012). Kept in
  // step with session.layer by setLayer().
  let displayedLayer = $state.raw<Layer | null>(null)
  /** The file's own result (its default view), reactive: the column view applies to its columns. */
  let initialLayerState = $state.raw<Layer | null>(null)
  function setLayer(l: Layer | null): void {
    displayedLayer = l
    session.layer = l
    // A new result: the table's loaded pages and sort belong to the old one.
    tableSort = null
    tableRevision++
    // ... and so do its filters and selection (the session clears its own).
    filters = []
    resetTimeSlider()
    filterCounts = null
    selection = EMPTY_SELECTION
    showSelectedOnly = false
    shapeFilterOn = false
    resultHidden = []
    // ... and the records fetched by row id: the same id is another row in the new result.
    recordSeq++
    detailFeature = null
    outsideFeature = null
  }
  /** Counts the results shown: a record fetched for an earlier one is dropped when it arrives. */
  let recordSeq = 0

  // --- Spec 008 US2: the column view, filters and selection (data-model.md) ----
  /** Hidden columns of the source's own column set, saved per file. */
  let savedHidden = $state.raw<string[]>([])
  /** Hidden columns of a query result with other columns: this result only. */
  let resultHidden = $state.raw<string[]>([])
  let columnsKey: string | null = null
  const columnNames = (l: Layer | null): string => (l ? l.columns.map((c) => c.name).join('\u0000') : '')
  const sourceColumns = $derived(columnNames(initialLayerState))
  const showsSourceColumns = $derived(!!displayedLayer && columnNames(displayedLayer) === sourceColumns)
  // Selections are immutable values, replaced whole ($state.raw): a plain Set is right here.
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  const hiddenColumns = $derived(new Set(showsSourceColumns ? savedHidden : resultHidden))

  function loadColumnView(key: string): void {
    columnsKey = key
    savedHidden = []
    void hostAdapter
      .loadState<{ hidden?: unknown }>(`columns:${key}`)
      .then((v) => {
        if (columnsKey === key && Array.isArray(v?.hidden)) savedHidden = v.hidden.filter((n): n is string => typeof n === 'string')
      })
      .catch(() => {})
  }

  let filters = $state.raw<ColumnFilter[]>([])
  /** A column filter or the shape filter is narrowing the rows. */
  const rowsFiltered = $derived(shapeFilterOn || filters.some((f) => f.valid))
  let filterCounts = $state.raw<{ total: number; matching: number } | null>(null)
  let filtering = $state(false)
  /** Bumps when the displayed rows are narrowed differently (filters, show selected only). */
  let narrowRevision = $state(0)
  let selection = $state.raw<Selection>(EMPTY_SELECTION)
  let showSelectedOnly = $state(false)
  /** Up to this many ids are listed when a row is unticked from "all matching". */
  const UNTICK_MAX = 1_000_000
  let fitRequest = $state.raw<{ bbox: [number, number, number, number]; seq: number } | null>(null)
  // Spec 008 US8: follows the host's setting live.
  let placeSearchEnabled = $state(hostAdapter.getPreference?.('placeSearch.enabled') !== false)
  hostAdapter.onPreferenceChange?.(() => (placeSearchEnabled = hostAdapter.getPreference?.('placeSearch.enabled') !== false))
  const PLACE_NOTICE_KEY = 'placeSearchNoticeShown'
  const FONTS_CONSENT_KEY = 'googleFontsConsent'
  // The map always opens flat; the globe is a view for this session, not
  // remembered (user decision, 2026-10-11).
  let projection = $state<'mercator' | 'globe'>('mercator')
  let mapZoom = $state.raw<number | null>(null)
  let companionData = $state.raw<MapData | null>(null)
  /** The open file's layers share one style (a GTFS feed). */
  let sharedStyle = false
  let mapCamera = $state.raw<{ center: [number, number]; zoom: number; pitch: number; bearing: number } | null>(null)

  /**
   * "Show selected only" follows the selection: a new selection is what's shown,
   * and an empty one (a click on empty map) shows every row again. Otherwise
   * the rows stay narrowed with no selection bar left to turn it off.
   */
  function followSelection(): void {
    if (!showSelectedOnly) return
    const qs = querySession
    if (isEmptySelection(selection)) showSelectedOnly = false
    void qs?.setShowSelectedOnly(showSelectedOnly ? selection : null).then(() => narrowed())
  }

  /** Spec 014: the `drawn` table follows the shapes (and a standing shape filter follows them too), after a moment of quiet. */
  function scheduleShapeSync(): void {
    if (drawnTimer) clearTimeout(drawnTimer)
    drawnTimer = setTimeout(() => {
      drawnTimer = null
      void syncShapes()
    }, 250)
  }
  async function syncShapes(): Promise<void> {
    const qs = querySession
    if (!qs) return
    await retryWhenBusy(qs, () => qs.setDrawnShapes(shapes)).catch(() => {})
    if (shapeFilterOn) applyShapeFilter()
  }
  /** Spec 014: selects the rows meeting the predicate against `list` (`additive`: on top of the current selection). */
  async function selectShapes(list: readonly DrawnShape[], additive: boolean): Promise<number> {
    const qs = querySession
    if (!qs || list.length === 0) return 0
    try {
      const ids = await retryWhenBusy(qs, () => qs.idsInShapes(list, shapePredicate))
      // Selections are immutable values, replaced whole ($state.raw): a plain Set is right here.
      // eslint-disable-next-line svelte/prefer-svelte-reactivity
      const next = new Set<number>(additive && selection.kind === 'ids' ? selection.ids : [])
      for (const id of ids) next.add(id)
      selection = { kind: 'ids', ids: next }
      followSelection()
      shapesNotice = ids.length === 0 ? 'No rows meet the condition against the shape.' : null
      return ids.length
    } catch (err) {
      if (!(err instanceof QueryCancelledError) && !noteOutOfMemory(err)) shapesNotice = `Selecting by shape failed: ${err instanceof Error ? err.message : String(err)}`
      return 0
    }
  }

  function applyShapeFilter(): void {
    const qs = querySession
    if (!qs) return
    qs.setSpatialFilter(shapeFilterOn && shapes.length > 0 ? { shapes, predicate: shapePredicate } : null)
    void narrowed()
  }

  /** After the rows were narrowed: new pages, a new view, the style and the count. */
  async function narrowed(): Promise<void> {
    const qs = querySession
    tableRevision++
    narrowRevision++
    void refreshDraw()
    if (!qs || (!rowsFiltered && !showSelectedOnly)) {
      filterCounts = null
      filtering = false
      return
    }
    const revision = narrowRevision
    filtering = true
    try {
      const counts = await retryWhenBusy(qs, () => qs.filterCounts())
      if (revision === narrowRevision) filterCounts = counts
      // Once counted, the narrowed rows may fall under (or over) the tile threshold.
      if (revision === narrowRevision && qs === querySession && qs.drawMode() !== drawMode) void refreshDraw()
    } catch (err) {
      if (!(err instanceof QueryCancelledError) && !noteOutOfMemory(err)) console.warn('Spatial Explorer: filter count failed', err)
    } finally {
      if (revision === narrowRevision) filtering = false
    }
  }

  function applyFilters(next: ColumnFilter[]): void {
    const qs = querySession
    filters = qs ? qs.setFilters(next) : next
    // "All matching" follows the new filters; a list of ids stays as it is.
    void narrowed()
  }
  // Spec 007 FR-012: styles are resolved by the engine over the whole result
  // (fetched values for small results, SQL statistics for big ones).
  let resolvedStyle = $state.raw<ResolvedStyle>(resolveStyle(DEFAULT_LAYER_STYLE, null))
  let styleDistinct = $state.raw<Record<string, number>>({})
  let classifying = $state(false)
  let styleGeneration = 0
  let distinctFor: Layer | null = null
  // Spec 008 FR-003: the graduated column's distribution, loaded once per result and column.
  let styleHistogram = $state.raw<ValueHistogram | null>(null)
  let histogramKey: { layer: Layer; column: string } | null = null
  /** The committed style while a preview is shown (FR-004), else null. */
  let previewBase: LayerStyle | null = null

  async function refreshHistogram(s: LayerStyle, layer: Layer | null, qs: QuerySession | null): Promise<void> {
    const r = rendererOf(s)
    if (r.kind !== 'graduated' || !(r.column || r.expression) || !layer || !qs) {
      histogramKey = null
      styleHistogram = null
      return
    }
    // Spec 010: an expression's values are charted like a column's.
    const column = r.expression ? `=${r.expression}` : r.column
    if (histogramKey && histogramKey.layer === layer && histogramKey.column === column) return
    const key = { layer, column }
    histogramKey = key
    styleHistogram = null
    try {
      const h = await retryWhenBusy(qs, () => qs.valueHistogram(r.column, r.expression))
      if (histogramKey === key) styleHistogram = h
    } catch (err) {
      if (!(err instanceof QueryCancelledError) && !noteOutOfMemory(err)) console.warn('Spatial Explorer: value distribution failed', err)
    }
  }

  // Spec 008 US6: how many polygons the extrusion draws flat.
  let extrusionFlat = $state<number | null>(null)
  let flatKey: string | null = null
  async function refreshFlat(s: LayerStyle, layer: Layer | null, qs: QuerySession | null): Promise<void> {
    const e = activeExtrusion(s, layer?.geometryType)
    if (!e || e.source.kind !== 'column' || !layer || !qs) {
      flatKey = null
      extrusionFlat = null
      return
    }
    const key = `${layer.id}\u0000${layer.totalRows}\u0000${e.source.column}\u0000${e.scale}`
    if (key === flatKey) return
    flatKey = key
    try {
      const n = await retryWhenBusy(qs, () => qs.extrusionFlatCount(e))
      if (flatKey === key) extrusionFlat = n
    } catch (err) {
      if (!(err instanceof QueryCancelledError) && !noteOutOfMemory(err)) console.warn('Spatial Explorer: flat count failed', err)
    }
  }

  async function refreshStyle(): Promise<void> {
    const generation = ++styleGeneration
    const s = style
    const layer = displayedLayer
    const qs = querySession
    if (!qs || !layer) {
      void refreshHistogram(s, layer, qs)
      void refreshFlat(s, layer, qs)
      resolvedStyle = resolveStyle(s, layer ? { columns: layer.columns, rowCount: layer.totalRows } : null)
      return
    }
    const slow = setTimeout(() => {
      if (generation === styleGeneration) classifying = true
    }, 300)
    try {
      if (distinctFor !== layer) {
        distinctFor = layer
        styleDistinct = await retryWhenBusy(qs, () => qs.distinctCounts()).catch(() => ({}))
      }
      const r = await retryWhenBusy(qs, () => qs.resolveStyle(s))
      if (generation === styleGeneration) {
        resolvedStyle = r
        // Spec 010: rules and expressions are computed per feature by the engine; new SQL, new drawing.
        if (computedKey(computedColumns(s, r)) !== drawnComputedKey) void refreshDraw()
        // After the style: the chart is secondary, and must not compete with it for the engine.
        void refreshHistogram(s, layer, qs).then(() => refreshFlat(s, layer, qs))
      }
    } catch (err) {
      if (!(err instanceof QueryCancelledError) && !noteOutOfMemory(err)) {
        console.warn('Spatial Explorer: style failed', err)
        if (generation === styleGeneration) styleNotice = { kind: 'error', text: `This style could not be drawn: ${(err instanceof Error ? err.message : String(err)).split('\n')[0]}` }
      }
    } finally {
      clearTimeout(slow)
      if (generation === styleGeneration) classifying = false
    }
  }

  /** Runs engine work, waiting out a running query or export (it never queues behind them). */
  async function retryWhenBusy<T>(qs: QuerySession, work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await work()
      } catch (err) {
        // Interrupted by user work: always ask again. Blocked by it: a few times.
        const preempted = err instanceof WorkPreemptedError
        const busy = err instanceof Error && /already running/.test(err.message)
        if (!preempted && (attempt >= 20 || !busy)) throw err
        await qs.whenIdle()
      }
    }
  }

  $effect.root(() => {
    $effect(() => {
      void style
      void displayedLayer
      void narrowRevision
      void untrack(() => refreshStyle())
      // Spec 010: GeoJSON carries every column; tiles carry the style's, so new ones need new tiles.
      untrack(() => {
        if (drawMode === 'tiles' && querySession && tileKeyOf(style) !== tileColumnsKey) drawTiles(querySession)
      })
    })
    // GeoJSON mode: labels turned on, or a new drawing while they are on, read the polygons' label points.
    $effect(() => {
      void mapData
      void style.labels?.enabled
      void untrack(() => refreshLabelPoints())
    })
  })
  let mapDimmed = $state(false)
  let runCount = $state(0)

  // --- Spec 005: export ------------------------------------------------------
  const EXPORT_PREFS_KEY = 'export.prefs'
  let exportOpen = $state(false)
  let mapImageOpen = $state(false)
  let mapCapture: MapCapture | null = null
  let printCamera: PrintCamera | null = null
  let savedExportPrefs = ''
  let exportRequest = $state<ExportRequest>({ format: 'geoparquet', crs: 'result', csvGeometry: 'wkt' })
  void hostAdapter
    .loadState<Partial<ExportRequest>>(EXPORT_PREFS_KEY)
    .then((saved) => {
      // Spec 007: older saved prefs may carry `rows` (the removed rows choice); only known fields are kept.
      if (saved && typeof saved === 'object') {
        const { format, crs, csvGeometry, crsCode } = { ...exportRequest, ...saved }
        exportRequest = { format, crs, csvGeometry, ...(typeof crsCode === 'number' ? { crsCode } : {}) }
      }
    })
    .catch(() => {})
  let exportPhase = $state<'idle' | 'running' | 'done' | 'failed' | 'cancelled'>('idle')
  let exportProgress = $state<{ rows: number | null; startedAt: number } | null>(null)
  let exportOutcome = $state.raw<ExportOutcome | null>(null)
  // The session's facts aren't reactive: runCount and the displayed layer
  // change whenever they do, so the plan re-derives from those.
  const exportPlan = $derived.by((): ExportPlan | null => {
    void runCount
    const layer = displayedLayer
    const facts = querySession?.lastResult
    if (!layer || !facts) return null
    const narrowedRows = rowsFiltered ? (filterCounts?.matching ?? null) : null
    const selected = isEmptySelection(selection) ? null : selectionSize(selection, filterCounts?.matching ?? facts.totalRows)
    return planExport($state.snapshot(exportRequest), { sourceName: currentFileName ?? 'layer', layer, facts, scopes: { filtered: narrowedRows, selected } })
  })
  // Spec 008 (user request): the output EPSG code, checked before export.
  // Codes in the CRS list were all tested against the engine when the list
  // was built, so they need no engine work; any other code is checked once
  // (PROJ), and every result is remembered. Only while the dialog is open,
  // and only when the code changes (not on every other export setting).
  let exportCrsCheck = $state.raw<ExportCrsCheck | null>(null)
  // A cache, not state: exportCrsCheck is what the UI reads.
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  const crsChecked = new Map<number, ExportCrsCheck>()
  const crsToCheck = $derived(exportOpen && exportRequest.crs === 'custom' && exportRequest.crsCode !== undefined ? exportRequest.crsCode : null)
  // A root: the VS Code webview creates the store outside any component.
  $effect.root(() => {
    $effect(() => {
      const code = crsToCheck
      const qs = querySession
      if (code === null || !qs) {
        exportCrsCheck = null
        return
      }
      const known = crsChecked.get(code)
      if (known) {
        exportCrsCheck = known
        return
      }
      let current = true
      const settle = (r: ExportCrsCheck) => {
        if (r.state !== 'checking') crsChecked.set(code, r)
        if (current) exportCrsCheck = r
      }
      // After the dialog has painted: the list is ~560 KB to parse.
      const wait = new Promise<void>((resolve) => setTimeout(resolve, 150))
      void wait
        .then(() => (current ? loadCrsCatalog() : Promise.reject(new Error('stale'))))
        .then((catalog) => catalog.byCode.get(code) ?? null)
        .catch(() => null)
        .then(async (listed) => {
          if (!current) return
          if (listed) return settle({ code, state: 'ok', name: listed.name })
          if (current) exportCrsCheck = { code, state: 'checking' }
          const r = await retryWhenBusy(qs, () => qs.describeCrs(code))
          settle(r.ok ? { code, state: 'ok', name: r.name } : { code, state: 'invalid', reason: r.reason })
        })
        .catch(() => {
          if (current) exportCrsCheck = { code, state: 'invalid', reason: `EPSG:${code} could not be checked.` }
        })
      return () => {
        current = false
      }
    })
  })
  const customCrsProblem = $derived(
    exportRequest.crs !== 'custom' || exportPlan?.crs.forced || !exportPlan?.includeGeometry
      ? null
      : exportRequest.crsCode === undefined
        ? 'Enter an EPSG code for the output CRS.'
        : exportCrsCheck?.state === 'invalid'
          ? exportCrsCheck.reason
          : exportCrsCheck?.state === 'checking'
            ? 'Checking the CRS…'
            : null
  )
  // Spec 007 T044: the opened file, to load it whole later, and its size.
  let openedRef: OpenedFileRef | null = null
  let openedSize = $state<number | null>(null)

  // Spec 007 US5: a PMTiles archive is drawn by the map from its tiles; there is no engine session.
  let tilesArchive = $state.raw<TilesArchive | null>(null)
  const tilesOnlyReason = $derived(tilesArchive ? TILES_ONLY_REASON : null)
  // Spec 026: the raster half of the store, and what the interface may show for the open layer.
  const rasterState = createRasterState()
  // The band values under the cursor: asked of the file while the cursor moves (one question at a time), shown on the
  // map and in VS Code's status bar.
  const pixelProbe = createPixelProbe(
    () => rasterState.handle,
    (reading) => {
      rasterState.setPixel(reading)
      hostAdapter.setStatus({ pixel: reading ? pixelText(reading) : null })
    }
  )
  // Spec 027: what a profile line or an area drawn over the raster says (one at a time).
  const rasterProbe = createProbeState(
    () => rasterState.handle,
    () => {
      const st = rasterState.style
      // A band can be drawn in two channels: it is read, and listed, once.
      return st ? (st.mode === 'rgb' ? st.bands.slice(0, 3).filter((b, i, all) => all.indexOf(b) === i) : [st.bands[0] ?? 1]) : [1]
    },
    (ids) => {
      shapesRequest = { seq: (shapesRequest?.seq ?? 0) + 1, remove: ids }
    }
  )
  const layerKind = $derived<LayerKind>(displayedLayer?.raster ? 'raster' : 'vector')
  const capabilities = $derived(capabilitiesFor(displayedLayer, { tilesOnly: tilesArchive !== null }))
  const exportDisabled = $derived(
    !displayedLayer
      ? 'Open a file first.'
      : tilesOnlyReason
        ? tilesOnlyReason
        : queryPhase === 'running'
          ? 'Wait for the running query to finish.'
          : (exportPlan?.blocked ?? null)
  )
  let lastRun: { text: string; selection: { from: number; to: number } } | null = null
  let lastRunText = $state<string | null>(null)
  // The view as opened, restored by Reset (FR-011). Kept as the original
  // object: re-running LIMIT 1000 would lose the whole-file fit and the
  // "Showing 1,000 of N" truncation.
  let initialLayer: Layer | null = null
  let catalog = $state.raw<CatalogSnapshot | null>(null)

  async function refreshCatalog(): Promise<void> {
    const qs = querySession
    if (!qs) return
    const snapshot = await retryWhenBusy(qs, () => qs.catalog()).catch(() => null)
    if (snapshot && qs === querySession) catalog = snapshot
  }
  let resultGeometryColumn = $state<string | null>('geom')
  let history = $state.raw<QueryHistoryEntry[]>([])
  /** OpenedFileRef.stateKey of the open file: history is per file. */
  let historyStateKey: string | null = null

  function remember(outcome: RunOutcome): void {
    const key = historyStateKey
    const entry = historyEntryFromOutcome(outcome)
    if (!key || !entry) return
    history = addHistoryEntry(history, entry)
    void recordHistory(hostAdapter, key, entry)
      .then((saved) => {
        if (key === historyStateKey) history = saved
      })
      .catch(() => {})
  }

  /** The query showing the whole file, by the file's own name (`SELECT * FROM us_counties`). */
  const defaultQuery = (): string => querySession?.defaultQuery ?? DEFAULT_QUERY

  function resetQueryState(): void {
    queryText = defaultQuery()
    queryPhase = 'idle'
    queryStatus = ''
    queryError = null
    queryErrorRange = null
    crsOverride = null
    runStartedAt = null
    mapLayer = null
    mapDimmed = false
    lastRun = null
    lastRunText = null
    resultGeometryColumn = 'geom'
    const t = querySession?.table
    queryTable = t ? { name: t.name, alias: t.alias, crsLabel: t.crs.label, rows: t.totals.rows } : null
    resultCrs = t ? { label: t.crs.label, source: 'layer' } : null
  }

  /** Runs the editor's text, or `text` without touching what is in the editor (the statement behind the result, run again). */
  async function runQuery(selection: { from: number; to: number }, text = queryText): Promise<void> {
    const qs = querySession
    if (!qs || queryPhase === 'running') return
    queryPhase = 'running'
    queryError = null
    queryErrorRange = null
    runStartedAt = performance.now()
    lastRun = { text, selection }
    // Spec 007 FR-009: no large-result prompt; any result size is shown by view and page.
    const outcome: RunOutcome = await qs.run({ editorText: text, selection, crsOverride })
    applyOutcome(outcome, text)
  }

  function applyOutcome(outcome: RunOutcome, text: string): void {
    runStartedAt = null
    queryStatus = describeOutcome(outcome)
    remember(outcome)
    switch (outcome.kind) {
      case 'result': {
        const built = outcome.result
        const previous = session.layer
        if (built.geometryColumn) {
          mapLayer = null
          mapDimmed = false
        } else {
          // FR-006: nothing to map; keep the last drawn layer, dimmed.
          mapLayer = mapDimmed ? mapLayer : previous
          mapDimmed = true
        }
        if (previous) setLayer(layerFromResult(displayedLayer ?? previous, built))
        session.selectedFeatureId = null
        resultCrs = built.resultCrs ? { label: built.resultCrs.crs.label, source: built.resultCrs.source } : resultCrs
        resultGeometryColumn = built.geometryColumn
        queryPhase = 'succeeded'
        resultSeq++
        lastRunText = outcome.statement.text
        loadedAll = false
        void refreshDraw()
        break
      }
      case 'ddl':
        queryPhase = 'succeeded'
        lastRunText = outcome.statement.text
        void refreshCatalog()
        break
      case 'refused':
        queryPhase = 'refused'
        break
      case 'error':
        queryPhase = 'failed'
        queryError = outcome.error
        lastRunText = outcome.statement.text
        // The position is in the text that ran: nothing to underline when the editor holds another.
        if (outcome.error.position && text === queryText) {
          // Underline the whole token at the error (an identifier, a quoted
          // name or a string), not a single character.
          const from = outcome.error.position.offset
          const token = /^("[^"]*"|'[^']*'|[\p{L}\p{N}_.$]+)/u.exec(queryText.slice(from))?.[0] ?? queryText.charAt(from)
          queryErrorRange = { from, to: Math.min(queryText.length, from + Math.max(1, token.length)) }
        }
        break
      case 'cancelled':
        queryPhase = 'cancelled'
        break
      case 'empty':
        queryPhase = 'idle'
        break
    }
    runCount++
  }

  async function resetQuery(): Promise<void> {
    if (queryPhase === 'running') await querySession?.cancel()
    const original = initialLayer
    resetQueryState()
    querySession?.showDefaultView()
    if (original) {
      setLayer(original)
      session.selectedFeatureId = null
      applyInitialStyle(original)
      loadedAll = false
      void refreshDraw()
    }
    queryStatus = 'Reset to the original view'
  }

  // --- Spec 017: Bin into cells -------------------------------------------------
  // The dialog only writes a query (QuerySession.binQuerySql) and runs it like any query, so the result has the
  // table, drawing, style panel and exports of every result. A preview is that same run, started after a pause.
  const closedBin = (): BinDialogState => ({
    open: false,
    spec: { system: 'h3', resolution: 5, measure: { kind: 'count' } },
    info: null,
    support: { h3: false, a5: false },
    estimate: 0,
    sql: null,
    valueLabel: '',
    problem: null,
    running: false,
    previewed: false,
    overLimit: false,
    selectedCount: 0,
    skipped: null,
  })
  let binDialog = $state<BinDialogState>(closedBin())
  /** What to put back when the dialog is cancelled. */
  interface BeforeDialog {
    text: string
    ranText: string | null
    style: LayerStyle
    styleSource: string | null
    styleNotice: StyleNotice | null
    styleDirty: boolean
    bottomTab: LayoutState['bottomTab']
    bottomCollapsed: boolean
  }
  let binPrev: BeforeDialog | null = null
  let binTimer: ReturnType<typeof setTimeout> | null = null
  let binRunId = 0
  /** The legend title the last bin gave its style (replaced only while the user has not renamed it). */
  let binTitle: string | null = null

  // --- Spec 020: the time slider ------------------------------------------------
  let timeSlider = $state<TimeSliderState>(closedTime())
  let timeTimer: ReturnType<typeof setTimeout> | null = null
  let playTimer: ReturnType<typeof setTimeout> | null = null
  let timeRun = 0
  const PLAY_MS = 700
  const TIME_DEBOUNCE_MS = 120

  function temporalOfLayer(): TimeColumn[] {
    return temporalColumns(displayedLayer?.columns ?? [])
  }
  function timeSliderUnavailable(): string | null {
    if (!queryTable) return 'Open a layer first.'
    return temporalOfLayer().length ? null : 'This layer has no date or time column.'
  }
  function stopPlay(): void {
    if (playTimer) clearTimeout(playTimer)
    playTimer = null
    if (timeSlider.playing) timeSlider = { ...timeSlider, playing: false }
  }
  /** A new result (its filters are cleared with it) or a closed slider: nothing keeps running. */
  function resetTimeSlider(): void {
    stopPlay()
    if (timeTimer) clearTimeout(timeTimer)
    timeTimer = null
    timeRun++
    if (timeSlider.open || timeSlider.column) timeSlider = closedTime()
  }
  /** The window as the column's filter (none when it is the whole span), at once. */
  function applyTimeWindow(): void {
    if (timeTimer) clearTimeout(timeTimer)
    timeTimer = null
    const t = timeSlider
    const col = t.columns.find((c) => c.name === t.column)
    if (!col || !t.domain) return
    const f = timeFilter(col.name, col.kind, t.from, t.to, t.domain)
    applyFilters([...filters.filter((x) => x.column !== col.name), ...(f ? [f] : [])])
  }
  async function loadTimeDomain(column: string): Promise<void> {
    const qs = querySession
    if (!qs) return
    const run = ++timeRun
    timeSlider = { ...timeSlider, column, domain: null, loading: true }
    const domain = await retryWhenBusy(qs, () => qs.timeExtent(column)).catch(() => null)
    if (run !== timeRun) return
    timeSlider = { ...timeSlider, domain, loading: false, from: domain?.min ?? 0, to: domain?.max ?? 0 }
  }

  function binUnavailable(): string | null {
    // `queryTable` is reactive state set when a layer opens; the session itself is a plain variable.
    if (!queryTable) return 'Open a layer first.'
    // The result on show is what the bin reads (reactive through its geometry column).
    if (!resultGeometryColumn) return 'The result on show has no geometry to put in cells.'
    if (querySession && !querySession.layerFactsForBin()) return 'This layer has no geometry to put in cells.'
    return null
  }

  /** The dialog's derived fields for `spec`; schedules the preview when the result would be small. */
  function updateBin(spec: BinSpec): void {
    const qs = querySession
    const info = binDialog.info
    const system = getGridSystem(spec.system)
    const estimate = system && info ? estimateCells(system, spec.resolution, info.extent, info.rows, { cover: spec.assign === 'cover', smooth: spec.smooth, featureSize: info?.featureSize }) : 0
    const query = qs?.binQuerySql(spec) ?? null
    const problem = query ? null : qs ? qs.binProblem(spec) : 'Open a layer first.'
    binDialog = { ...binDialog, spec, estimate, sql: query?.sql ?? null, valueLabel: query?.valueLabel ?? '', problem, overLimit: estimate > CELL_LIMIT, previewed: false, skipped: null }
    if (binTimer) clearTimeout(binTimer)
    binTimer = null
    if (binDialog.open && query && binDialog.support[spec.system] && estimate <= PREVIEW_CELL_LIMIT) {
      binTimer = setTimeout(() => void runBin(), 250)
    }
  }

  /** Runs the dialog's query; the first bin after a normal result gets the grid style, a rerun keeps the user's. */
  async function runBin(): Promise<void> {
    const qs = querySession
    const { sql, problem, valueLabel } = binDialog
    if (!qs || !sql || problem) return
    const id = ++binRunId
    await stopRunningQuery()
    if (id !== binRunId) return
    const wasBin = isBinResult(qs.lastResult?.columns ?? [])
    // "Selected rows only" reads a table of the selected rows (their ids are the engine's, not the query's).
    if (binDialog.spec.selectedOnly && !(await retryWhenBusy(qs, () => qs.prepareBinSelection(selection)))) {
      binDialog = { ...binDialog, spec: { ...binDialog.spec, selectedOnly: false }, previewed: false }
      return
    }
    if (id !== binRunId) return
    queryText = sql
    binDialog = { ...binDialog, running: true }
    await runQuery({ from: 0, to: queryText.length })
    if (id !== binRunId) return
    const ok = queryPhase === 'succeeded'
    if (ok) {
      previewBase = null
      if (!wasBin) {
        style = sanitizeStyle(gridStyle(valueLabel))
        styleDirty = true
      } else {
        // A rerun keeps the user's style; the legend title follows the measure unless they renamed it.
        style = sanitizeStyle(patchEncoding(style, 'color', (e) => (e.source.kind === 'column' && e.source.column === 'value' && e.legend?.title === binTitle ? { ...e, legend: { ...e.legend, title: valueLabel } } : e)))
      }
      binTitle = valueLabel
    }
    binDialog = { ...binDialog, running: false, previewed: ok }
    if (ok) {
      // Rows with no usable location are left out of the cells: say how many, in the dialog and the status line.
      const spec = binDialog.spec
      const skipped = await retryWhenBusy(qs, () => qs.binSkippedRows(spec)).catch(() => null)
      if (id !== binRunId) return
      binDialog = { ...binDialog, skipped }
      if (skipped) queryStatus = `${queryStatus} · ${skipped.toLocaleString('en-US')} ${skipped === 1 ? 'row has' : 'rows have'} no location and ${skipped === 1 ? 'is' : 'are'} not counted`
    }
  }

  async function openBinDialog(): Promise<void> {
    const qs = querySession
    if (!qs || binUnavailable()) return
    // What the dialog reads is fixed now: its own previews replace the result on show.
    qs.freezeGridSource()
    const base = qs.layerFactsForBin()
    // Lines and polygons: how big a feature is decides how many cells covering gives (the estimate, and so the preview).
    const featureSize = base && base.geometryType !== 'Point' ? await retryWhenBusy(qs, () => qs.featureSizeForBin()).catch(() => null) : null
    const info = base ? { ...base, featureSize } : null
    const support = await retryWhenBusy(qs, () => qs.gridSupport()).catch(() => ({ h3: false, a5: false }))
    if (!info) return
    // The grid system and kind of measure last kept, when they still make sense here.
    const saved = normalizeBinPreference(await hostAdapter.loadState<unknown>(BIN_PREFERENCE_KEY).catch(() => undefined))
    const system: GridSystemId = support[saved.system] ? saved.system : support.h3 || !support.a5 ? 'h3' : 'a5'
    const grid = getGridSystem(system)
    if (!grid) return
    const column = info.numericColumns[0]
    const measure: BinSpec['measure'] = saved.measureKind !== 'count' && column !== undefined ? { kind: saved.measureKind, column } : { kind: 'count' }
    const spec: BinSpec = { system, resolution: suggestResolution(grid, info.extent, info.rows), measure }
    binPrev = beforeDialog()
    binDialog = { ...closedBin(), open: true, info, support, selectedCount: info.selectable && selection.kind === 'ids' ? selection.ids.size : 0 }
    updateBin(spec)
  }

  function setBinSpec(patch: Partial<BinSpec>): void {
    if (!binDialog.open) return
    let spec: BinSpec = { ...binDialog.spec, ...patch }
    if (patch.system && patch.system !== binDialog.spec.system && binDialog.info && patch.resolution === undefined) {
      // Resolution numbers mean different sizes in the two systems: the other one starts from its own suggestion.
      const grid = getGridSystem(patch.system)
      if (grid) spec = { ...spec, resolution: suggestResolution(grid, binDialog.info.extent, binDialog.info.rows) }
    }
    // Spec 021: smoothing is for H3 and the measures that combine across cells; it and covering are alternatives.
    if (!getGridSystem(spec.system)?.diskSql || spec.measure.kind === 'median') spec = { ...spec, smooth: 0 }
    if (patch.assign === 'cover') spec = { ...spec, smooth: 0 }
    else if (patch.smooth && patch.smooth > 0) spec = { ...spec, assign: 'center' }
    updateBin(spec)
  }

  async function applyBin(confirmed = false): Promise<void> {
    if (!binDialog.open || binDialog.problem || !binDialog.sql) return
    if (binDialog.overLimit && !confirmed) return
    if (binTimer) clearTimeout(binTimer)
    binTimer = null
    if (!binDialog.previewed) await runBin()
    if (!binDialog.previewed) return
    void hostAdapter.saveState(BIN_PREFERENCE_KEY, { system: binDialog.spec.system, measureKind: binDialog.spec.measure.kind }).catch(() => {})
    binDialog = { ...binDialog, open: false }
    binPrev = null
    layout = { ...layout, bottomTab: 'sql', bottomCollapsed: false }
  }

  async function cancelBin(): Promise<void> {
    if (binTimer) clearTimeout(binTimer)
    binTimer = null
    const prev = binPrev
    binPrev = null
    const ran = binDialog.previewed || binDialog.running
    ++binRunId
    binDialog = { ...binDialog, open: false, running: false }
    if (!prev) return
    if (!ran) {
      queryText = prev.text
      return
    }
    await restoreBeforeDialog(prev)
  }

  /** Cancels the query in progress, if any, and waits until its outcome has been applied. */
  async function stopRunningQuery(): Promise<void> {
    if (queryPhase !== 'running') return
    await querySession?.cancel()
    for (let i = 0; i < 40 && queryPhase === 'running'; i++) await new Promise((r) => setTimeout(r, 50))
  }

  /** What a grid dialog replaced, put back when it is cancelled. */
  async function restoreBeforeDialog(prev: BeforeDialog): Promise<void> {
    const qs = querySession
    await stopRunningQuery()
    if (qs !== querySession) return // another file was opened meanwhile
    if (prev.ranText === null) await resetQuery()
    else await runQuery({ from: 0, to: prev.ranText.length }, prev.ranText)
    queryText = prev.text
    // After the reset, which starts the file's own style again.
    style = prev.style
    styleSource = prev.styleSource
    styleNotice = prev.styleNotice
    styleDirty = prev.styleDirty
    // Putting the original result back switches the bottom panel to its table; the user was on the tab they opened the dialog from.
    layout = { ...layout, bottomTab: prev.bottomTab, bottomCollapsed: prev.bottomCollapsed }
  }
  const beforeDialog = (): BeforeDialog => ({ text: queryText, ranText: lastRunText, style, styleSource, styleNotice, styleDirty, bottomTab: layout.bottomTab, bottomCollapsed: layout.bottomCollapsed })

  /** The open layer is going: the dialogs over it close, with nothing to put back. */
  function closeGridDialogs(): void {
    if (binTimer) clearTimeout(binTimer)
    if (dotTimer) clearTimeout(dotTimer)
    binTimer = dotTimer = null
    binPrev = dotPrev = null
    binRunId++
    dotRunId++
    if (binDialog.open) binDialog = closedBin()
    if (dotDialog.open) dotDialog = closedDots()
  }

  // --- Spec 022: Dot density ----------------------------------------------------
  // As with the bin: the dialog only writes a query (QuerySession.dotQuerySql) and runs it like any query.
  const closedDots = (): DotDialogState => ({
    open: false,
    spec: { columns: [], perDot: 1 },
    info: null,
    estimate: 0,
    sql: null,
    label: '',
    problem: null,
    running: false,
    previewed: false,
    overLimit: false,
  })
  let dotDialog = $state<DotDialogState>(closedDots())
  /** What to put back when the dialog is cancelled. */
  let dotPrev: BeforeDialog | null = null
  let dotTimer: ReturnType<typeof setTimeout> | null = null
  let dotRunId = 0
  /** The legend title the last dots gave their style (replaced only while the user has not renamed it). */
  let dotTitle: string | null = null

  function dotUnavailable(): string | null {
    if (!queryTable) return 'Open a layer first.'
    if (!resultGeometryColumn) return 'The result on show has no geometry to draw dots in.'
    return querySession?.dotUnavailable() ?? null
  }

  /** The dialog's derived fields for `spec`; schedules the preview when the result would be small. */
  function updateDots(spec: DotSpec): void {
    const qs = querySession
    const info = dotDialog.info
    const total = info ? spec.columns.reduce((sum, c) => sum + (info.totals[c] ?? 0), 0) : 0
    const estimate = estimateDots(total, spec.perDot)
    const query = qs?.dotQuerySql(spec) ?? null
    let problem = query ? null : qs ? qs.dotProblem(spec) : 'Open a layer first.'
    if (!problem && estimate > MAX_DOTS) problem = `That is about ${estimate.toLocaleString('en-US')} dots, more than the ${MAX_DOTS.toLocaleString('en-US')} this tool draws: let one dot stand for more.`
    dotDialog = { ...dotDialog, spec, estimate, sql: problem ? null : (query?.sql ?? null), label: query?.label ?? '', problem, overLimit: estimate > DOT_LIMIT, previewed: false }
    if (dotTimer) clearTimeout(dotTimer)
    dotTimer = null
    if (dotDialog.open && query && !problem && estimate <= PREVIEW_DOT_LIMIT) dotTimer = setTimeout(() => void runDots(), 250)
  }

  /** Runs the dialog's query; the first dots after a normal result get the dot style, a rerun keeps the user's. */
  async function runDots(): Promise<void> {
    const qs = querySession
    const { sql, problem, label } = dotDialog
    if (!qs || !sql || problem) return
    const id = ++dotRunId
    await stopRunningQuery()
    if (id !== dotRunId) return
    const wasDots = isDotResult(qs.lastResult?.columns ?? [])
    queryText = sql
    dotDialog = { ...dotDialog, running: true }
    await runQuery({ from: 0, to: queryText.length })
    if (id !== dotRunId) return
    const ok = queryPhase === 'succeeded'
    if (ok) {
      previewBase = null
      if (!wasDots) {
        style = sanitizeStyle(dotStyle(label))
        styleDirty = true
      } else {
        // A rerun keeps the user's style; the legend title follows the amount per dot unless they renamed it.
        style = sanitizeStyle(patchEncoding(style, 'color', (e) => (e.source.kind === 'column' && e.source.column === 'category' && e.legend?.title === dotTitle ? { ...e, legend: { ...e.legend, title: label } } : e)))
      }
      dotTitle = label
    }
    dotDialog = { ...dotDialog, running: false, previewed: ok }
  }

  async function openDotDialog(): Promise<void> {
    const qs = querySession
    if (!qs || dotUnavailable()) return
    qs.freezeGridSource()
    const info = await retryWhenBusy(qs, () => qs.layerFactsForDots()).catch(() => null)
    if (!info) return
    const column = info.numericColumns[0]
    if (column === undefined) return
    const spec: DotSpec = { columns: [column], perDot: suggestPerDot(info.totals[column] ?? 0) }
    dotPrev = beforeDialog()
    dotDialog = { ...closedDots(), open: true, info }
    updateDots(spec)
  }

  function setDotSpec(patch: Partial<DotSpec>): void {
    if (!dotDialog.open) return
    let spec: DotSpec = { ...dotDialog.spec, ...patch }
    const info = dotDialog.info
    // Another set of columns has another total: the amount per dot is chosen again for it.
    if (patch.columns && patch.perDot === undefined && info) spec = { ...spec, perDot: suggestPerDot(spec.columns.reduce((sum, c) => sum + (info.totals[c] ?? 0), 0)) }
    updateDots(spec)
  }

  async function applyDots(confirmed = false): Promise<void> {
    if (!dotDialog.open || dotDialog.problem || !dotDialog.sql) return
    if (dotDialog.overLimit && !confirmed) return
    if (dotTimer) clearTimeout(dotTimer)
    dotTimer = null
    if (!dotDialog.previewed) await runDots()
    if (!dotDialog.previewed) return
    dotDialog = { ...dotDialog, open: false }
    dotPrev = null
    layout = { ...layout, bottomTab: 'sql', bottomCollapsed: false }
  }

  async function cancelDots(): Promise<void> {
    if (dotTimer) clearTimeout(dotTimer)
    dotTimer = null
    const prev = dotPrev
    dotPrev = null
    const ran = dotDialog.previewed || dotDialog.running
    ++dotRunId
    dotDialog = { ...dotDialog, open: false, running: false }
    if (!prev) return
    if (!ran) {
      queryText = prev.text
      return
    }
    await restoreBeforeDialog(prev)
  }

  let outsideFeature = $state.raw<Feature | null>(null)
  /** The full record of a map-selected feature (tiles carry only the style's columns). */
  let detailFeature = $state.raw<Feature | null>(null)
  let fallbackDismissed = $state(false)
  // FR-014: a draw, table page or style that ran out of memory says so (the session has recovered).
  let memoryNotice = $state<string | null>(null)
  /** Something the person asked for failed (a drawing, a save, a part of the app that did not load). */
  let actionNotice = $state<string | null>(null)
  const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split('\n')[0]
  function noteOutOfMemory(err: unknown): boolean {
    if (!(err instanceof OutOfMemoryError)) return false
    memoryNotice = err.message
    return true
  }
  let lastViewBbox = $state.raw<[number, number, number, number] | null>(null)
  let cameraRequest = $state<{ center: [number, number]; zoom: number; pitch?: number; bearing?: number; seq: number } | null>(null)

  // --- Spec 010: drawing the displayed result --------------------------------
  // GeoJSON mode: every feature, read once, drawn from memory (panning does no
  // engine work). Tiles mode: MapLibre asks the engine for each tile it shows.
  const viewerId = `v${++viewerSeq}`
  let drawMode = $state<DrawMode | null>(null)
  let mapData = $state.raw<MapData | null>(null)
  let tileUrl = $state<string | null>(null)
  let drawLoading = $state(false)
  let drawProgress = $state<number | null>(null)
  let loadedAll = $state(false)
  let drawCalls = $state(0)
  let drawGeneration = 0
  let unregisterTiles: (() => void) | null = null
  /** The columns the current tiles carry (joined), clusters' settings and label points, to notice a style that needs other tiles. */
  let tileColumnsKey = ''
  const tileKeyOf = (s: LayerStyle): string => styleColumns(s).join('\u0000') + '\u0002' + JSON.stringify(clusterTiles(s)) + (tileLabels(s) ? '\u0003' : '')
  /** Tiles carry polygons' label points (one label each) while labels are on for a layer that may have polygons. */
  const tileLabels = (s: LayerStyle): boolean => !!s.labels?.enabled && (displayedLayer?.geometryType === 'Polygon' || displayedLayer?.geometryType === 'Mixed')
  /** Spec 010: the computed columns (rules, expressions) of the current drawing, as one key. */
  let drawnComputedKey = ''
  const computedKey = (c: readonly ComputedColumn[]): string => c.map((x) => `${x.name}=${x.sql}`).join('\u0000')
  /** The columns the current style needs computed by the engine for the map. */
  const currentComputed = (): ComputedColumn[] => computedColumns(style, resolvedStyle)

  /** Tiles mode: a new provider and URL for the current data and style columns. */
  function drawTiles(qs: QuerySession): void {
    unregisterTiles?.()
    const attrs = styleColumns(style)
    const computed = currentComputed()
    // Clusters are grouped in the engine's tiles: their settings are part of what a tile draws.
    const cluster = clusterTiles(style)
    const labels = tileLabels(style)
    tileColumnsKey = tileKeyOf(style)
    drawnComputedKey = computedKey(computed)
    const key = `${viewerId}-${qs.dataVersion}-${hashKey(tileColumnsKey + '\u0001' + drawnComputedKey)}`
    unregisterTiles = registerTileProvider(key, async (z, x, y) => {
      // A tile never blocks user work: skipped or interrupted, it asks again once the engine is free.
      for (;;) {
        try {
          drawCalls++
          return await qs.tile(z, x, y, attrs, computed, cluster, labels)
        } catch (err) {
          if (!(err instanceof ViewSkippedError || err instanceof QueryCancelledError) || qs !== querySession) throw err
          await qs.whenIdle()
        }
      }
    })
    tileUrl = `se-tiles://${key}/{z}/{x}/{y}`
    mapData = null
    drawMode = 'tiles'
    drawLoading = false
    drawProgress = null
    hostAdapter.setStatus({ drawMode: 'tiles', drawLoadAllAvailable: true })
  }

  /** Draws the displayed result in the mode its size calls for (after a new file, result, filter or Load all). */
  async function refreshDraw(): Promise<void> {
    const qs = querySession
    // A table-only result keeps the previous drawing, dimmed (spec 002 FR-006).
    if (!qs || !session.layer || mapDimmed) return
    const generation = ++drawGeneration
    if (qs.drawMode() === 'tiles') {
      drawTiles(qs)
      return
    }
    const slow = setTimeout(() => {
      if (generation === drawGeneration) drawLoading = true
    }, 300)
    const computed = currentComputed()
    try {
      const data = await retryWhenBusy(qs, () => {
        drawCalls++
        return qs.allFeatures(
          undefined,
          (n) => {
            if (generation === drawGeneration) drawProgress = n
          },
          computed
        )
      })
      // An older load never replaces a newer one; the previous drawing stays until this one arrives.
      if (generation !== drawGeneration || qs !== querySession) return
      unregisterTiles?.()
      unregisterTiles = null
      tileUrl = null
      mapData = data
      drawnComputedKey = computedKey(computed)
      drawMode = 'geojson'
      hostAdapter.setStatus({ drawMode: 'geojson', drawLoadAllAvailable: false })
    } catch (err) {
      if (!(err instanceof QueryCancelledError) && !noteOutOfMemory(err)) {
        console.warn('Spatial Explorer: drawing the result failed', err)
        if (generation === drawGeneration) actionNotice = `The map could not draw this result: ${messageOf(err)}`
      }
    } finally {
      clearTimeout(slow)
      if (generation === drawGeneration) {
        drawLoading = false
        drawProgress = null
      }
    }
  }

  /**
   * GeoJSON mode: polygons' label points (one label each, labelPoint.ts), read
   * once per drawing while labels are on; kept with the drawing they belong to.
   */
  let labelPoints = $state.raw<{ data: MapData; points: LabelPoint[] } | null>(null)
  let labelPointsFor: MapData | null = null
  async function refreshLabelPoints(): Promise<void> {
    const qs = querySession
    const data = mapData
    const polygons = displayedLayer?.geometryType === 'Polygon' || displayedLayer?.geometryType === 'Mixed'
    if (!qs || !data || drawMode !== 'geojson' || !style.labels?.enabled || !polygons || labelPointsFor === data) return
    labelPointsFor = data
    try {
      const points = await retryWhenBusy(qs, () => qs.labelPoints())
      if (mapData === data && qs === querySession) labelPoints = { data, points }
    } catch (err) {
      labelPointsFor = null
      if (!(err instanceof QueryCancelledError) && !noteOutOfMemory(err)) console.warn('Spatial Explorer: label points failed', err)
    }
  }

  /** A GeoJSON-mode feature as the inspector shows it: the row id, its geometry, its attributes. */
  function drawnFeature(id: string | number): Feature | null {
    const f = mapData?.features.find((x) => x.id === id)
    if (!f) return null
    // The map's promoteId copy of the row id isn't an attribute.
    const attributes = { ...((f.properties ?? {}) as Feature['attributes']) }
    delete attributes.__id
    return { id: f.id as number, geometry: f.geometry, attributes }
  }

  /** Spec 014: columns a tooltip can show: the layer's own, not geometry, blob or the app's `__se_` helpers. */
  const tooltipAvailable = $derived((displayedLayer?.columns ?? []).filter((c) => !c.name.startsWith('__se_') && !/^(GEOMETRY|BLOB|WKB)/i.test(c.type)).map((c) => c.name))
  const tooltipColumns = $derived(
    tooltipChoice && tooltipChoice.signature === tooltipAvailable.join('\u0001') ? tooltipChoice.columns.filter((c) => tooltipAvailable.includes(c)) : tooltipAvailable.slice(0, 3)
  )

  const viewNotice = $derived.by((): { text: string; kind: 'info' | 'warning'; dismissible: boolean } | null => {
    if (memoryNotice) return { text: memoryNotice, kind: 'warning', dismissible: true }
    if (actionNotice) return { text: actionNotice, kind: 'warning', dismissible: true }
    const facts = session.layer?.facts
    if (facts?.fallback && !fallbackDismissed) return { text: `Reading the whole file: ${facts.fallback}`, kind: 'warning', dismissible: true }
    if (facts?.notice && !fallbackDismissed) return { text: facts.notice, kind: 'info', dismissible: true }
    return null
  })

  // Spec 007: the open in progress.
  let openPhase = $state<OpenPhase | null>(null)
  let openStartedAt = $state<number | null>(null)
  let openFacts = $state<DatasetFacts | null>(null)
  /**
   * One open of a file. They share the engine and its `layer` view, so there is one at a time: a newer open cancels the
   * one before it and waits until that has ended, and an overtaken open changes nothing on screen any more.
   */
  interface FileOpen {
    /** By the person, or because a newer open took over. */
    cancelled: boolean
    interrupt: (() => Promise<void>) | null
  }
  let currentOpen: FileOpen | null = null
  /** Settles when the last open to use the engine has ended (never rejects). */
  let lastOpenEnded: Promise<void> = Promise.resolve()
  function startOpen(): FileOpen {
    const previous = currentOpen
    if (previous) {
      previous.cancelled = true
      void previous.interrupt?.().catch(() => {})
      // A question it was asking has no one to answer it now.
      answerWholeRead(false)
      answerDataset(null)
      answerCrs(undefined)
    }
    currentOpen = { cancelled: false, interrupt: null }
    return currentOpen
  }
  let openNote = $state<string | null>(null)
  let datasetPrompt = $state<{ datasets: Array<{ name: string; size: number }>; resolve: (name: string | null) => void } | null>(null)
  function answerDataset(name: string | null): void {
    const prompt = datasetPrompt
    datasetPrompt = null
    prompt?.resolve(name)
  }
  let crsPrompt = $state<{ layerName: string; resolve: (epsg: number | null | undefined) => void } | null>(null)
  /** What the person said for each layer without a CRS, this session (switching back does not ask again). */
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  const crsAnswers = new Map<string, number | null>()
  function answerCrs(epsg: number | null | undefined): void {
    const prompt = crsPrompt
    crsPrompt = null
    prompt?.resolve(epsg)
  }
  let columnDomains = $state.raw<ColumnDomains>({})
  let domainDisplay = $state<DomainDisplay>(DEFAULT_DOMAIN_DISPLAY)
  void hostAdapter
    .loadState<string>(DOMAIN_DISPLAY_KEY)
    .then((saved) => {
      if (saved === 'codes' || saved === 'descriptions') domainDisplay = saved
    })
    .catch(() => {})
  let wholeReadPrompt = $state<{ sizeBytes: number; format: string; resolve: (open: boolean) => void } | null>(null)

  function answerWholeRead(open: boolean): void {
    const prompt = wholeReadPrompt
    wholeReadPrompt = null
    prompt?.resolve(open)
  }


  // --- Spec 008 US3: layers of a multi-layer file -----------------------------
  let fileLayers = $state.raw<ReadonlyArray<{ name: string; geometryType: string | null; featureCount: number | null; sqlName?: string }>>([])
  let activeLayer = $state<string | null>(null)
  /** Each layer's style for this session (FR-016: switching back restores it). */
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  const layerStyles = new Map<string, { style: LayerStyle; styleSource: string | null; styleDirty: boolean }>()

  async function switchLayer(name: string): Promise<void> {
    const target = fileLayers.find((l) => l.name === name)
    if (!target || !openedRef || name === activeLayer) return
    if (target.geometryType === null) {
      // A table without geometry can't be `layer`: show it as a result (the map dims, the table lists it).
      queryText = `SELECT * FROM ${target.sqlName ?? `"${name.replace(/"/g, '""')}"`}`
      activeLayer = name
      await runQuery({ from: 0, to: queryText.length })
      return
    }
    if (activeLayer) layerStyles.set(activeLayer, { style, styleSource, styleDirty })
    // Spec 024: a feed's two layers are drawn together with one style, which the other layer starts with.
    if (sharedStyle) layerStyles.set(name, { style, styleSource, styleDirty })
    await load({ ref: openedRef, layer: name })
  }

  // --- Spec 026: the raster's style is kept for the file (the `.qml` beside it, else this viewer's saved state) ---
  let rasterPersistTimer: ReturnType<typeof setTimeout> | null = null
  /** An edit was made: the style is modified since it was saved, and is remembered for this file. `modified: false` is a reset. */
  function rasterStyleChanged(modified = true): void {
    styleDirty = modified ? true : styleSource !== null
    if (rasterPersistTimer) clearTimeout(rasterPersistTimer)
    rasterPersistTimer = setTimeout(() => {
      const st = rasterState.style
      if (openedRef && rasterState.handle) void hostAdapter.saveState(`raster:${openedRef.stateKey}`, modified ? st : null).catch(() => {})
    }, 400)
  }

  /** The style a raster starts with: its `.qml` (ours or QGIS's), else what this viewer saved for the file, else the file's default. */
  async function initialRasterStyle(ref: OpenedFileRef, facts: RasterFacts, sidecar: { fileName: string; text: string } | null): Promise<{ style: RasterStyle | null; source: string | null; notice: StyleNotice | null }> {
    let notice: StyleNotice | null = null
    if (sidecar) {
      if (isRasterQml(sidecar.text)) {
        try {
          const read = rasterStyleFromQml(sidecar.text, facts)
          return { style: read.style, source: sidecar.fileName, notice: read.notes.length > 0 ? { kind: 'warning', text: `${sidecar.fileName}: ${read.notes.join(' ')}` } : null }
        } catch (err) {
          notice = { kind: 'warning', text: `Ignored ${sidecar.fileName}: ${err instanceof Error ? err.message : String(err)}` }
        }
      } else notice = { kind: 'warning', text: `Ignored ${sidecar.fileName}: it is a style for a vector layer, not a raster.` }
    }
    try {
      const saved = sanitizeRasterStyle(await hostAdapter.loadState<unknown>(`raster:${ref.stateKey}`), facts)
      if (saved) return { style: saved, source: null, notice }
    } catch {
      // No saved state: the default.
    }
    return { style: null, source: null, notice }
  }

  /** The open layer leaves the screen (table, map, legend, any raster); its query session is returned to be disposed. */
  function closeCurrentLayer(): QuerySession | null {
    drawGeneration++
    unregisterTiles?.()
    unregisterTiles = null
    mapData = null
    companionData = null
    tileUrl = null
    drawMode = null
    setLayer(null)
    initialLayerState = null
    tilesArchive = null
    pixelProbe.leave()
    rasterProbe.clear()
    rasterState.clear()
    const previousSession = querySession
    querySession = null
    resetQueryState()
    catalog = null
    // What reads the layer's rows goes with it. Measuring needs no rows.
    closeGridDialogs()
    if (drawTool && drawTool.purpose !== 'measure') drawTool = null
    return previousSession
  }

  /**
   * Spec 026: opens a GeoTIFF or COG as the open layer. Prepare first (the engine, the header, statistics), then replace
   * the previous layer; a failure shows its message and leaves the previous layer (and its session) as they were.
   */
  async function loadRaster(open: FileOpen, ref: OpenedFileRef): Promise<void> {
    const abort = new AbortController()
    open.interrupt = async () => abort.abort()
    openStartedAt = performance.now()
    openPhase = 'converting'
    openNote = 'Opening the raster…'
    let opened: OpenedRaster
    const opening = hostAdapter.getFileSource(ref, { rangeOnly: true }).then((source) =>
      openRaster(source, duckdbAssets, {
        signal: abort.signal,
        onPhase: (phase) => {
          if (open.cancelled) return
          if (phase !== 'converting') openNote = phase === 'engine' ? rasterEngineNote() : 'Reading the raster…'
        },
        onNote: (text) => {
          if (!open.cancelled) openNote = text
        },
      })
    )
    try {
      // A conversion can't be stopped: when cancelled, go on without it and close what it gives.
      opened = await Promise.race([opening, new Promise<never>((_, reject) => abort.signal.addEventListener('abort', () => reject(new QueryCancelledError())))])
    } catch (err) {
      void opening.then(
        (late) => late.handle.dispose(),
        () => {}
      )
      if (open !== currentOpen) return
      open.interrupt = null
      openStartedAt = null
      openNote = null
      if (open.cancelled) {
        openPhase = 'cancelled'
        // Nothing was replaced: whatever was open stays.
        session.loadState = session.layer ? 'ready' : 'idle'
        return
      }
      openPhase = 'failed'
      session.loadState = 'error'
      session.loadError = { message: err instanceof Error ? err.message : String(err) }
      return
    }
    if (open !== currentOpen) {
      opened.handle.dispose()
      return
    }
    open.interrupt = null
    const previousSession = closeCurrentLayer()
    fileLayers = []
    activeLayer = null
    openedRef = ref
    currentFileName = ref.displayName
    historyStateKey = ref.stateKey
    history = []
    await previousSession?.dispose().catch(() => {})
    const layer = placeholderLayer(ref.id, opened.handle.facts, opened.styleSidecar)
    initialLayer = layer
    setLayer(layer)
    applySidecar(null)
    const start = await initialRasterStyle(ref, opened.handle.facts, opened.styleSidecar)
    rasterState.install(opened.handle, start.style)
    styleSource = start.source
    styleNotice = start.notice
    styleDirty = false
    openPhase = null
    openStartedAt = null
    openNote = null
    session.loadState = 'ready'
    const f = opened.handle.facts
    hostAdapter.setStatus({ crs: f.crs.label, featureCount: null, summary: `${f.width.toLocaleString('en-US')} × ${f.height.toLocaleString('en-US')} px, ${f.bands.length} ${f.bands.length === 1 ? 'band' : 'bands'}` })
  }

  async function load(options: { ref?: OpenedFileRef; layer?: string } = {}): Promise<void> {
    const open = startOpen()
    const keptStyle = options.layer !== undefined ? (layerStyles.get(options.layer) ?? { style: { ...DEFAULT_LAYER_STYLE }, styleSource: null, styleDirty: false }) : null
    if (options.layer === undefined) layerStyles.clear()
    session.loadState = 'loading'
    session.loadError = null
    session.selectedFeatureId = null
    openFacts = null
    outsideFeature = null
    detailFeature = null
    loadedAll = false
    fallbackDismissed = false
    memoryNotice = null
    actionNotice = null
    openPhase = null
    openStartedAt = null
    openNote = null
    columnDomains = {}
    let ref: OpenedFileRef
    try {
      // Asked for at once, before waiting for the open before this one: the web shell hands its files to whoever is asking.
      ref = options.ref ?? (await hostAdapter.openFiles())[0]
    } catch (err) {
      openEnded(open, err)
      return
    }
    if (open !== currentOpen) return
    const ended = lastOpenEnded.then(() => openRef(open, ref, options, keptStyle))
    lastOpenEnded = ended.catch(() => {})
    await ended
  }

  /** An open that didn't finish: cancelled (back to the empty state) or failed (its message). Nothing when a newer one took over. */
  function openEnded(open: FileOpen, err: unknown): void {
    if (open !== currentOpen) return
    open.interrupt = null
    openStartedAt = null
    setLayer(null)
    if (err instanceof QueryCancelledError || open.cancelled) {
      // FR-002: back to the empty state, no error (the previous file was
      // already closed: one `layer` per engine).
      openPhase = 'cancelled'
      openFacts = null
      session.loadState = 'idle'
      hostAdapter.setStatus({})
      return
    }
    openPhase = 'failed'
    session.loadState = 'error'
    session.loadError = { message: err instanceof Error ? err.message : String(err) }
  }

  /** The part of an open that replaces the layer and uses the engine; run one at a time (see FileOpen). */
  async function openRef(open: FileOpen, ref: OpenedFileRef, options: { layer?: string }, keptStyle: { style: LayerStyle; styleSource: string | null; styleDirty: boolean } | null): Promise<void> {
    if (open !== currentOpen) return
    try {
      if (open.cancelled) throw new QueryCancelledError()
      // The open before this one may have finished while this one waited for it.
      session.loadState = 'loading'
      // Spec 026: a raster is prepared (engine, header, statistics) BEFORE the previous layer goes, so a raster that
      // cannot be opened leaves what was on the map. Only a whole-file open (not a layer switch) can be a raster.
      if (options.layer === undefined && isRasterName(ref.displayName)) {
        await loadRaster(open, ref)
        return
      }
      // The previous file leaves the screen at once: its table, map and
      // legend don't wait for its session to close or the next file to open.
      const previousSession = closeCurrentLayer()
      if (options.layer === undefined) {
        fileLayers = []
        activeLayer = null
      }
      openedRef = ref
      currentFileName = ref.displayName
      historyStateKey = ref.stateKey
      loadColumnView(ref.stateKey)
      history = []
      void loadHistory(hostAdapter, ref.stateKey).then((list) => {
        if (ref.stateKey === historyStateKey) history = list
      })
      // One file per viewer: the previous file's views, tables and session
      // go before the next file's `layer` view is created.
      await previousSession?.dispose().catch(() => {})
      if (open.cancelled) throw new QueryCancelledError()
      openStartedAt = performance.now()
      openPhase = 'registering'
      if (formatFromFileName(ref.displayName) === 'pmtiles') {
        // US5: the map reads the archive itself; the engine isn't involved.
        const { layer, archive } = await openTilesArchive(ref, hostAdapter)
        if (open.cancelled) throw new QueryCancelledError()
        openPhase = null
        openStartedAt = null
        resetQueryState()
        catalog = null
        tilesArchive = archive
        initialLayer = layer
        setLayer(layer)
        session.loadState = 'ready'
        applySidecar(null)
        hostAdapter.setStatus({ crs: layer.sourceCrs.label, featureCount: layer.source.features, countLabel: 'features' })
        return
      }
      const opened = await openFile(
        ref,
        { hostAdapter, duckdbAssets },
        {
          onPhase: (phase, detail) => {
            if (open.cancelled) return
            openPhase = phase
            if (phase === 'converting') openNote = detail?.note ?? openNote
            else openNote = null
            if (detail?.sizeBytes !== undefined) openedSize = detail.sizeBytes
          },
          onFacts: (facts) => {
            if (open.cancelled) return
            openFacts = facts
            // File-level metadata (FR-006) before the first view (FR-001).
            hostAdapter.setStatus({ crs: facts.crs.label, featureCount: facts.rows - (facts.invalid ?? 0), countLabel: facts.invalid === null ? 'rows' : 'features' })
          },
          confirmWholeRead: (sizeBytes, format) => new Promise<boolean>((resolve) => (wholeReadPrompt = { sizeBytes, format, resolve })),
          chooseDataset: (datasets) => new Promise<string | null>((resolve) => (datasetPrompt = { datasets, resolve })),
          chooseCrs: async (layerName) => {
            const key = `${ref.stateKey}#${layerName}`
            if (crsAnswers.has(key)) return crsAnswers.get(key)
            const answer = await new Promise<number | null | undefined>((resolve) => (crsPrompt = { layerName, resolve }))
            if (answer !== undefined) crsAnswers.set(key, answer)
            return answer
          },
          onCancelHandle: (interrupt) => {
            open.interrupt = interrupt
            // Cancelled before there was anything to interrupt.
            if (open.cancelled) void interrupt().catch(() => {})
          },
          isCancelled: () => open.cancelled,
        },
        { layer: options.layer }
      )
      if (open !== currentOpen) {
        await opened.session.dispose().catch(() => {})
        return
      }
      open.interrupt = null
      openPhase = null
      openStartedAt = null
      openNote = null
      querySession = opened.session
      // The `drawn` table exists from the start (empty until a shape is drawn).
      void syncShapes()
      // Spec 010 phase 9: a query may name other workspace files.
      const resolveWorkspace = hostAdapter.resolveWorkspaceFiles?.bind(hostAdapter)
      opened.session.setWorkspace(resolveWorkspace ?? null)
      void refreshWorkspaceFiles()
      resetQueryState()
      catalog = null
      const layer = opened.layer
      columnDomains = layer.columnDomains ?? {}
      initialLayer = layer
      initialLayerState = layer
      fileLayers = layer.facts?.layers ?? []
      sharedStyle = layer.facts?.sharedStyle === true
      activeLayer = layer.facts?.activeLayer ?? null
      // Spec 008: the column view is per layer of a multi-layer file.
      if (activeLayer && historyStateKey) loadColumnView(`${historyStateKey}#${activeLayer}`)
      setLayer(layer)
      session.loadState = 'ready'
      // The map first: the SQL editor's catalog (only autocomplete reads it) waits for the drawing.
      void refreshDraw().finally(() => void refreshCatalog())
      void loadCompanion(opened.session)
      if (keptStyle) {
        // Switching layer keeps that layer's style.
        style = keptStyle.style
        styleSource = keptStyle.styleSource
        styleDirty = keptStyle.styleDirty
      } else applyInitialStyle(layer)
      // File-level metadata (FR-006): the whole file, not the displayed result.
      hostAdapter.setStatus({ crs: layer.sourceCrs.label, featureCount: layer.source.features, countLabel: layer.facts?.invalid === null ? 'rows' : 'features' })
    } catch (err) {
      openEnded(open, err)
    }
  }

  /** Spec 024: the feed's other layer, read once after the open for the map to draw beside the open one. */
  async function loadCompanion(qs: QuerySession): Promise<void> {
    if (!qs.hasCompanion) return
    try {
      const data = await retryWhenBusy(qs, () => qs.companionFeatures())
      if (qs === querySession) companionData = data
    } catch (err) {
      if (!(err instanceof QueryCancelledError) && !noteOutOfMemory(err)) {
        console.warn("Spatial Explorer: drawing the feed's other layer failed", err)
        if (qs === querySession) actionNotice = `The feed's other layer could not be drawn: ${messageOf(err)}`
      }
    }
  }

  async function cancelOpen(): Promise<void> {
    if (session.loadState !== 'loading' || !currentOpen) return
    currentOpen.cancelled = true
    await currentOpen.interrupt?.().catch(() => {})
  }

  /** The style a file opens with: its sidecar, else the one its format brings (a GTFS feed's), else the plain default. */
  function applyInitialStyle(layer: { styleSidecar: { fileName: string; text: string } | null; defaultStyle?: LayerStyle }): void {
    applySidecar(layer.styleSidecar)
    if (!layer.styleSidecar && layer.defaultStyle) style = sanitizeStyle(layer.defaultStyle)
  }

  function applySidecar(sidecar: { fileName: string; text: string } | null): void {
    style = { ...DEFAULT_LAYER_STYLE }
    styleSource = null
    styleNotice = null
    styleDirty = false
    if (!sidecar) return
    try {
      const result = importStyle(sidecar.fileName, sidecar.text)
      style = result.style
      styleSource = sidecar.fileName
      if (result.notes.length > 0) styleNotice = { kind: 'warning', text: `${sidecar.fileName}: ${result.notes.join(' ')}` }
    } catch (err) {
      // A malformed sidecar must never block viewing the data itself.
      styleNotice = { kind: 'warning', text: `Ignored ${sidecar.fileName}: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  async function saveStyle(): Promise<void> {
    if (!session.layer || !currentFileName) return
    const name = sidecarStyleFileName(currentFileName)
    const { text, notes } = exportStyle(style, 'qml', session.layer.geometryType, currentFileName, resolvedStyle, displayedLayer?.columns)
    try {
      const result = hostAdapter.saveSidecar ? await hostAdapter.saveSidecar(name, text) : await hostAdapter.saveFile(name, text)
      if (!result.saved) return
      styleSource = name
      styleDirty = false
      styleNotice = {
        kind: notes.length > 0 ? 'warning' : 'info',
        text: [`Saved ${result.location ?? name}. QGIS loads it automatically with the data.`, ...notes].join(' '),
      }
    } catch (err) {
      styleNotice = { kind: 'error', text: `Could not save ${name}: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  async function exportStyleAs(format: StyleFormat): Promise<void> {
    if (!session.layer || !currentFileName) return
    const name = styleFileName(currentFileName, format)
    const { text, notes } = exportStyle(style, format, session.layer.geometryType, currentFileName, resolvedStyle, displayedLayer?.columns)
    try {
      const result = await hostAdapter.saveFile(name, text)
      if (!result.saved) return
      styleNotice = { kind: notes.length > 0 ? 'warning' : 'info', text: [`Exported ${result.location ?? name}.`, ...notes].join(' ') }
    } catch (err) {
      styleNotice = { kind: 'error', text: `Could not export ${name}: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  async function importStyleFromFile(): Promise<void> {
    try {
      const picked = await hostAdapter.pickTextFile({ title: 'Import layer style', extensions: STYLE_FILE_EXTENSIONS })
      if (!picked) return
      const result = importStyle(picked.name, picked.text)
      style = result.style
      styleSource = picked.name
      styleDirty = false
      styleNotice = result.notes.length > 0 ? { kind: 'warning', text: result.notes.join(' ') } : { kind: 'info', text: `Applied ${picked.name}.` }
    } catch (err) {
      styleNotice = { kind: 'error', text: err instanceof Error ? err.message : String(err) }
    }
  }

  return {
    get openPhase() {
      return openPhase
    },
    get openStartedAt() {
      return openStartedAt
    },
    get openFacts() {
      return openFacts
    },
    cancelOpen,
    get session() {
      return session
    },
    get querySession() {
      return querySession
    },
    get queryText() {
      return queryText
    },
    setQueryText(text) {
      queryText = text
      // An edit invalidates the error squiggle (FR-008).
      if (queryErrorRange) queryErrorRange = null
    },
    get catalog() {
      return catalog
    },
    get queryEdited() {
      return queryText !== defaultQuery() && queryText !== (lastRunText ?? defaultQuery())
    },
    get defaultQuery() {
      return defaultQuery()
    },
    resetQuery,
    get resultSeq() {
      return resultSeq
    },
    get queryPhase() {
      return queryPhase
    },
    get queryStatus() {
      return queryStatus
    },
    get queryError() {
      return queryError
    },
    get queryErrorRange() {
      return queryErrorRange
    },
    get queryTable() {
      return queryTable
    },
    get resultCrs() {
      return resultCrs
    },
    get crsOverride() {
      return crsOverride
    },
    setCrsOverride(epsg) {
      crsOverride = epsg
      // Re-run what's displayed with the new CRS.
      if (lastRun && queryPhase !== 'running') {
        void runQuery(lastRun.selection, lastRun.text)
      }
    },
    get runStartedAt() {
      return runStartedAt
    },
    get tableTotal() {
      if (rowsFiltered || showSelectedOnly) return filterCounts?.matching ?? 0
      return displayedLayer?.totalRows ?? 0
    },
    get tableSort() {
      return tableSort
    },
    get tableRevision() {
      return tableRevision
    },
    get tableReRuns() {
      return querySession?.lastResult?.reRuns ?? false
    },
    setTableSort(sort) {
      tableSort = sort
      tableRevision++
    },
    async rowPosition(id) {
      const qs = querySession
      if (!qs || typeof id !== 'number') return null
      const sort = tableSort ? { column: tableSort.column, dir: tableSort.dir } : null
      try {
        return await retryWhenBusy(qs, () => qs.rowPosition(id, sort))
      } catch {
        return null
      }
    },
    async loadPage(offset) {
      const qs = querySession
      if (!qs) return null
      try {
        // Waits out style or map work holding the engine rather than leaving skeleton rows.
        const sort = tableSort ? { column: tableSort.column, dir: tableSort.dir } : null
        return await retryWhenBusy(qs, () => qs.page({ offset, limit: PAGE_SIZE, sort }))
      } catch (err) {
        // A page interrupted by user work: the table asks again when it next scrolls or redraws.
        if (err instanceof QueryCancelledError) return null
        if (noteOutOfMemory(err)) return null
        throw err
      }
    },
    get hiddenColumns() {
      return hiddenColumns
    },
    setHiddenColumns(hidden) {
      if (showsSourceColumns) {
        savedHidden = hidden
        if (columnsKey) void hostAdapter.saveState(`columns:${columnsKey}`, { hidden }).catch(() => {})
      } else resultHidden = hidden
    },
    get filters() {
      return filters
    },
    setFilter(column, filter) {
      applyFilters([...filters.filter((f) => f.column !== column), ...(filter ? [filter] : [])])
    },
    clearFilters() {
      applyFilters([])
    },
    get filterCounts() {
      return filterCounts
    },
    get filtering() {
      return filtering
    },
    get selection() {
      return selection
    },
    get selectedCount() {
      return selectionSize(selection, filterCounts?.matching ?? displayedLayer?.totalRows ?? 0)
    },
    toggleSelected(id, selected) {
      if (selection.kind === 'all-matching') {
        // Unticking one row of "all matching" turns the rule into the list of the other ids.
        if (selected === true) return
        const qs = querySession
        if (!qs) return
        const before = selection
        void retryWhenBusy(qs, () => qs.shownRowIds(UNTICK_MAX))
          .then((shown) => {
            if (selection !== before || qs !== querySession) return
            if (!shown) {
              memoryNotice = `All rows are still selected: with more than ${UNTICK_MAX.toLocaleString('en-US')} rows, single rows can't be left out. Filter the table instead.`
              return
            }
            // Selections are immutable values, replaced whole ($state.raw): a plain Set is right here.
            // eslint-disable-next-line svelte/prefer-svelte-reactivity
            const ids = new Set(shown)
            ids.delete(id)
            selection = { kind: 'ids', ids }
            followSelection()
          })
          .catch((err) => {
            if (!(err instanceof QueryCancelledError) && !noteOutOfMemory(err)) console.warn('Spatial Explorer: unticking a row failed', err)
          })
        return
      }
      // Selections are immutable values, replaced whole ($state.raw): a plain Set is right here.
      // eslint-disable-next-line svelte/prefer-svelte-reactivity
      const ids = new Set(selection.ids)
      const on = selected ?? !ids.has(id)
      if (on) ids.add(id)
      else ids.delete(id)
      selection = { kind: 'ids', ids }
      followSelection()
    },
    selectOnMap(id, add) {
      if (id === null) {
        if (!add) {
          selection = EMPTY_SELECTION
          followSelection()
        }
        return
      }
      if (add) {
        this.toggleSelected(id)
        return
      }
      // Selections are immutable values, replaced whole ($state.raw): a plain Set is right here.
      // eslint-disable-next-line svelte/prefer-svelte-reactivity
      selection = { kind: 'ids', ids: new Set([id]) }
      followSelection()
    },
    selectAllMatching() {
      selection = { kind: 'all-matching' }
      followSelection()
    },
    clearSelection() {
      selection = EMPTY_SELECTION
      followSelection()
    },
    get showSelectedOnly() {
      return showSelectedOnly
    },
    setShowSelectedOnly(on) {
      const qs = querySession
      if (!qs || on === showSelectedOnly) return
      showSelectedOnly = on
      void qs.setShowSelectedOnly(on ? selection : null).then(() => narrowed())
    },
    async zoomToSelection() {
      const qs = querySession
      if (!qs || isEmptySelection(selection)) return
      const bbox = await retryWhenBusy(qs, () => qs.selectionExtent(selection)).catch(() => null)
      if (bbox) fitRequest = { bbox, seq: (fitRequest?.seq ?? 0) + 1 }
    },
    get fitRequest() {
      return fitRequest
    },
    fitTo(bbox) {
      fitRequest = { bbox, seq: (fitRequest?.seq ?? 0) + 1 }
    },
    async printAtlasFeatures(withGeometry, limit) {
      const qs = querySession
      if (!qs) return { rows: [], attributes: [], truncated: false }
      return qs.printAtlasFeatures(withGeometry, limit).catch((err) => {
        console.warn('[print] the atlas could not read the layer:', err)
        return { rows: [], attributes: [], truncated: false }
      })
    },
    async printFeatureGeometry(rowId) {
      const qs = querySession
      if (!qs) return null
      const f = await retryWhenBusy(qs, () => qs.featureById(rowId)).catch(() => null)
      return f?.geometry ? { type: 'Feature', properties: {}, geometry: f.geometry } : null
    },
    async geometryIssues() {
      const qs = querySession
      if (!qs) return { rows: [], total: 0 }
      return retryWhenBusy(qs, () => qs.geometryIssues()).catch((err) => {
        console.warn('[geometry] the rows with geometry problems could not be listed:', err)
        return { rows: [], total: 0 }
      })
    },
    async printBlock(spec) {
      const qs = querySession
      if (!qs) return null
      return qs.printBlock(spec).catch((err) => {
        console.warn('[print] a data block could not be read:', err)
        return null
      })
    },
    async searchValues(q) {
      const qs = querySession
      if (!qs) return []
      // Waits for a running query or export; a search that fails says so in the box, never "nothing matches".
      return retryWhenBusy(qs, () => qs.searchValues(q))
    },
    async wordSearchAvailable() {
      const qs = querySession
      if (!qs) return false
      return (await qs.wordSearchColumns().catch(() => [])).length > 0
    },
    async searchWords(q, onIndexing) {
      const qs = querySession
      if (!qs) return []
      return retryWhenBusy(qs, () => qs.searchWords(q, 8, onIndexing))
    },
    get placeSearchEnabled() {
      return placeSearchEnabled
    },
    get placeSearchConfigurable() {
      return typeof hostAdapter.getPreference === 'function'
    },
    async placeSearchNoticeShown() {
      return (await hostAdapter.loadState<boolean>(PLACE_NOTICE_KEY).catch(() => null)) === true
    },
    markPlaceSearchNoticeShown() {
      void hostAdapter.saveState(PLACE_NOTICE_KEY, true).catch(() => {})
    },
    async googleFontsConsent() {
      const v = await hostAdapter.loadState<string>(FONTS_CONSENT_KEY).catch(() => null)
      return v === 'granted' || v === 'denied' ? v : null
    },
    setGoogleFontsConsent(value) {
      void hostAdapter.saveState(FONTS_CONSENT_KEY, value).catch(() => {})
    },
    get projection() {
      return projection
    },
    get mapCamera() {
      return mapCamera
    },
    get companionData() {
      return companionData
    },
    get mapZoom() {
      return mapZoom
    },
    setMapZoom(zoom) {
      mapZoom = zoom
    },
    setMapCamera(camera, bounds) {
      mapCamera = camera
      mapZoom = camera.zoom
      if (bounds) lastViewBbox = bounds
    },
    setProjection(next) {
      projection = next
    },
    get mapLayer() {
      return mapLayer
    },
    get mapDimmed() {
      return mapDimmed
    },
    get mapImageOpen() {
      return mapImageOpen
    },
    openMapImage() {
      mapImageOpen = true
    },
    closeMapImage() {
      mapImageOpen = false
    },
    setMapCapture(capture) {
      mapCapture = capture
    },
    setPrintCamera(camera) {
      printCamera = camera
    },
    get printCamera() {
      return printCamera
    },
    async captureMap(opts) {
      if (!mapCapture) throw new Error('The map is not ready yet.')
      return mapCapture(opts)
    },
    async savePrintFile(name, bytes) {
      return hostAdapter.saveFile(name, bytes, { kind: 'image' })
    },
    async loadPrintLayout() {
      return normalizePrintLayoutConfig(await hostAdapter.loadState<unknown>(PRINT_LAYOUT_KEY).catch(() => undefined))
    },
    savePrintLayout(config) {
      void hostAdapter.saveState(PRINT_LAYOUT_KEY, config).catch(() => {})
    },
    get printBaseName() {
      return (currentFileName ?? 'map').replace(/\.[^.]+$/, '')
    },
    get basemapMissingFromPrint() {
      return basemapFailed && !!basemapNotice
    },
    get exportOpen() {
      return exportOpen
    },
    openExport() {
      exportOpen = true
      // The output name is per export: back to the default each time.
      if (exportRequest.fileName !== undefined) exportRequest = { ...exportRequest, fileName: undefined }
      if (exportPhase !== 'running') {
        exportPhase = 'idle'
        exportOutcome = null
      }
    },
    closeExport() {
      if (exportPhase === 'running') return
      exportOpen = false
    },
    get exportRequest() {
      return exportRequest
    },
    setExportRequest(patch) {
      exportRequest = { ...exportRequest, ...patch }
      // Saved only when a remembered setting changes (not on every keystroke in the file name).
      const { format, crs, csvGeometry, crsCode } = exportRequest
      const prefs = JSON.stringify({ format, crs, csvGeometry, crsCode })
      if (prefs !== savedExportPrefs) {
        savedExportPrefs = prefs
        void hostAdapter.saveState(EXPORT_PREFS_KEY, { format, crs, csvGeometry, crsCode }).catch(() => {})
      }
    },
    get exportPlan() {
      return exportPlan
    },
    get exportCrsCheck() {
      return exportCrsCheck
    },
    get exportCrsProblem() {
      return customCrsProblem
    },
    get exportExtent() {
      return displayedLayer?.extent ?? null
    },
    get exportDisabled() {
      return exportDisabled
    },
    get exportPhase() {
      return exportPhase
    },
    get exportProgress() {
      return exportProgress
    },
    get exportOutcome() {
      return exportOutcome
    },
    async runExport() {
      const plan = exportPlan
      const qs = querySession
      if (!plan || !qs || exportDisabled || customCrsProblem || exportPhase === 'running') return
      exportPhase = 'running'
      exportOutcome = null
      const startedAt = performance.now()
      exportProgress = { rows: null, startedAt }
      try {
        const result = await qs.exportData(plan, { onProgress: (rows) => (exportProgress = { rows, startedAt }) }, selection)
        exportProgress = null
        const saved = await hostAdapter.saveFile(plan.fileName, result.bytes, { kind: 'data' })
        exportOutcome = saved.saved
          ? { kind: 'saved', location: saved.location ?? plan.fileName, rows: result.rows, bytes: result.bytes.length, notices: result.notices, durationMs: Math.round(performance.now() - startedAt) }
          : { kind: 'notSaved' }
        exportPhase = saved.saved ? 'done' : 'idle'
      } catch (err) {
        exportProgress = null
        if (err instanceof QueryCancelledError) {
          exportOutcome = { kind: 'cancelled', durationMs: Math.round(performance.now() - startedAt) }
          exportPhase = 'cancelled'
        } else {
          exportOutcome = { kind: 'failed', message: exportErrorMessage(err) }
          exportPhase = 'failed'
        }
      }
    },
    async cancelExport() {
      if (exportPhase === 'running') await querySession?.cancel()
    },
    get runCount() {
      return runCount
    },
    get lastRunText() {
      return lastRunText
    },
    get resultGeometryColumn() {
      return resultGeometryColumn
    },
    get history() {
      return history
    },
    loadFromHistory(entry) {
      if (queryPhase === 'running') return
      queryText = entry.text
      queryError = null
      queryErrorRange = null
      queryPhase = 'idle'
      queryStatus = 'Loaded from history · not run (Ctrl+Enter to run)'
    },
    runQuery,
    async cancelQuery() {
      await querySession?.cancel()
    },
    get resolvedStyle() {
      return resolvedStyle
    },
    get classifying() {
      return classifying
    },
    get styleHistogram() {
      return styleHistogram
    },
    get extruded() {
      return !tilesArchive && activeExtrusion(style, displayedLayer?.geometryType) !== null
    },
    get extrusionFlat() {
      return extrusionFlat
    },
    async ruleSuggestions() {
      const qs = querySession
      if (!qs) return {}
      return retryWhenBusy(qs, () => qs.ruleSuggestions()).catch(() => ({}))
    },
    async suggestHeatmapRadius() {
      const qs = querySession
      if (!qs) return null
      return retryWhenBusy(qs, () => qs.suggestHeatmapRadius()).catch(() => null)
    },
    async suggestExtrusionScale(column) {
      const qs = querySession
      const layer = displayedLayer
      if (!qs || !layer) return autoExtrusionScale(null, null)
      try {
        return autoExtrusionScale(await retryWhenBusy(qs, () => qs.extrusionHigh(column)), layer.extent)
      } catch (err) {
        if (!(err instanceof QueryCancelledError) && !noteOutOfMemory(err)) console.warn('Spatial Explorer: height scale failed', err)
        return autoExtrusionScale(null, null)
      }
    },
    get styleInput() {
      const l = displayedLayer
      return l ? { columns: l.columns, rowCount: l.totalRows, distinct: styleDistinct } : null
    },
    get displayedLayer() {
      return displayedLayer
    },
    get legendCollapsed() {
      return legendCollapsed
    },
    get layout() {
      return layout
    },
    setLayout(patch) {
      layoutTouched = true
      layout = { ...layout, ...patch }
      // Drags change the layout on every move: save once they settle.
      if (layoutSave) clearTimeout(layoutSave)
      layoutSave = setTimeout(() => void hostAdapter.saveState(LAYOUT_KEY, layout).catch(() => {}), 300)
    },
    setLegendCollapsed(collapsed) {
      legendCollapsed = collapsed
      void hostAdapter.saveState(LEGEND_COLLAPSED_KEY, collapsed).catch(() => {})
    },
    setClassVisible(key, visible) {
      // Spec 009: size channel classes are keyed `size:…`.
      style = key.startsWith('size:') ? setSizeClassVisible(style, key, visible) : setClassVisible(style, key, visible)
      styleDirty = true
    },
    setChannelClassVisible(channel, key, visible) {
      style = setChannelClass(style, channel, key, { visible })
      styleDirty = true
    },
    get style() {
      return style
    },
    get styleSource() {
      return styleSource
    },
    get styleNotice() {
      return styleNotice
    },
    get styleDirty() {
      return styleDirty
    },
    get themeRevision() {
      return themeRevision
    },
    get zoomRequest() {
      return zoomRequest
    },
    get canSaveSidecar() {
      return typeof hostAdapter.saveSidecar === 'function'
    },
    get sourceChanged() {
      return sourceChanged
    },
    reloadSource() {
      sourceChanged = false
      hostAdapter.reloadSource?.()
    },
    get basemapChoice() {
      return basemapChoice
    },
    get blankColor() {
      return blankColor
    },
    setBlankColor(color) {
      blankColor = color
      void hostAdapter.saveState(BLANK_COLOR_KEY, color).catch(() => {})
    },
    get mapControls() {
      return mapControls
    },
    get tooltipAvailable() {
      return tooltipAvailable
    },
    get tooltipColumns() {
      return tooltipColumns
    },
    setTooltipColumns(columns) {
      tooltipChoice = { signature: tooltipAvailable.join('\u0001'), columns }
    },
    get shapes() {
      return shapes
    },
    get drawTool() {
      return drawTool
    },
    toggleDrawPurpose(purpose) {
      if (drawTool?.purpose === purpose) {
        drawTool = null
        return
      }
      // The first tool of each purpose: a rectangle selects, a line measures, a polygon draws.
      drawTool = { purpose, tool: purpose === 'select' ? 'rectangle' : purpose === 'measure' || purpose === 'profile' ? 'line' : 'polygon' }
    },
    setDrawTool(tool) {
      drawTool = tool === null ? null : { purpose: drawTool?.purpose ?? 'draw', tool }
    },
    get drawUnits() {
      return drawUnits
    },
    setDrawUnits(units) {
      drawUnits = units
      void hostAdapter.saveState(DRAW_UNITS_KEY, units).catch(() => {})
    },
    setShapes(next) {
      shapes = next
      shapesNotice = null
      scheduleShapeSync()
    },
    onShapeDrawn(shape, additive) {
      if (shape.purpose === 'select') void selectShapes([shape], additive)
      else if (shape.purpose === 'profile' || shape.purpose === 'area') {
        rasterProbe.start(shape)
        // The answer shows in the bottom panel, opened for it.
        layout = { ...layout, bottomCollapsed: false }
      }
    },
    get rasterProbe(): Probe | null {
      return rasterProbe.probe
    },
    get profileProbe(): Probe | null {
      return rasterProbe.profileProbe
    },
    get areaProbe(): Probe | null {
      return rasterProbe.areaProbe
    },
    get probeTab(): ProbeKind {
      return rasterProbe.tab
    },
    setProbeTab(kind) {
      rasterProbe.setTab(kind)
    },
    clearRasterProbe(kind) {
      rasterProbe.clear(kind)
    },
    get probeMarker() {
      return rasterProbe.marker
    },
    setProbeMarker(place) {
      rasterProbe.setMarker(place)
    },
    async saveRasterExport(name, content) {
      try {
        await hostAdapter.saveFile(name, content, { kind: 'data' })
      } catch (err) {
        actionNotice = `Could not save ${name}: ${messageOf(err)}`
      }
    },
    noteFailure(text) {
      actionNotice = text
    },
    get openFileName() {
      return currentFileName
    },
    get shapesRequest() {
      return shapesRequest
    },
    clearShapes() {
      shapesRequest = { seq: (shapesRequest?.seq ?? 0) + 1, clear: true }
      shapes = []
      shapesNotice = null
      if (shapeFilterOn) shapeFilterOn = false
      scheduleShapeSync()
      applyShapeFilter()
    },
    get shapePredicate() {
      return shapePredicate
    },
    setShapePredicate(predicate) {
      shapePredicate = predicate
      if (shapeFilterOn) applyShapeFilter()
    },
    get shapeFilterOn() {
      return shapeFilterOn
    },
    setShapeFilter(on) {
      if (on === shapeFilterOn || (on && shapes.length === 0)) return
      shapeFilterOn = on
      // The `drawn` table is only needed by queries; the filter reads the shapes themselves.
      applyShapeFilter()
    },
    async selectInShapes(additive = false) {
      return selectShapes(shapes, additive)
    },
    get binDialog() {
      return binDialog
    },
    get timeSlider() {
      return timeSlider
    },
    get timeSliderUnavailable() {
      return timeSliderUnavailable()
    },
    async openTimeSlider() {
      if (timeSliderUnavailable()) return
      const columns = temporalOfLayer()
      const keep = timeSlider.column && columns.some((c) => c.name === timeSlider.column) ? timeSlider.column : columns[0].name
      timeSlider = { ...closedTime(), open: true, columns }
      await loadTimeDomain(keep)
    },
    closeTimeSlider() {
      const column = timeSlider.column
      resetTimeSlider()
      // Closing lifts the slider's own filter; any other column's filter stays.
      if (column) applyFilters(filters.filter((f) => f.column !== column))
    },
    async setTimeColumn(column) {
      if (!timeSlider.open || column === timeSlider.column) return
      stopPlay()
      const previous = timeSlider.column
      if (previous) applyFilters(filters.filter((f) => f.column !== previous))
      await loadTimeDomain(column)
    },
    setTimeWindow(from, to) {
      if (!timeSlider.open || !timeSlider.domain) return
      stopPlay()
      timeSlider = { ...timeSlider, from: Math.min(from, to), to: Math.max(from, to) }
      if (timeTimer) clearTimeout(timeTimer)
      timeTimer = setTimeout(applyTimeWindow, TIME_DEBOUNCE_MS)
    },
    toggleTimePlay() {
      const t = timeSlider
      if (!t.open || !t.domain) return
      if (t.playing) {
        stopPlay()
        return
      }
      const col = t.columns.find((c) => c.name === t.column)
      if (!col) return
      timeSlider = { ...t, playing: true }
      const step = (): void => {
        const now = timeSlider
        if (!now.playing || !now.domain) return
        const next = nextWindow(now.from, now.to, now.domain, col.kind)
        timeSlider = { ...now, from: next.from, to: next.to }
        applyTimeWindow()
        playTimer = setTimeout(step, PLAY_MS)
      }
      step()
    },
    get snippetContext() {
      void queryTable // a new layer is a new context
      // The workspace's other files (as paths from its root) stand in for "another file" in the combining snippets.
      return querySession?.snippetContext(workspaceFiles.filter((f) => !f.open).map((f) => f.path)) ?? null
    },
    get binUnavailable() {
      return binUnavailable()
    },
    openBinDialog,
    setBinSpec,
    applyBin,
    cancelBin,
    get dotDialog() {
      return dotDialog
    },
    get dotUnavailable() {
      return dotUnavailable()
    },
    openDotDialog,
    setDotSpec,
    applyDots,
    cancelDots,
    insertShapesQuery() {
      const sql = querySession?.shapesQuerySql(shapes, shapePredicate)
      if (!sql) return false
      queryText = sql
      layout = { ...layout, bottomTab: 'sql', bottomCollapsed: false }
      return true
    },
    async showShapesAsLayer() {
      const qs = querySession
      if (!qs || shapes.length === 0) return
      if (drawnTimer) clearTimeout(drawnTimer)
      drawnTimer = null
      await retryWhenBusy(qs, () => qs.setDrawnShapes(shapes))
      queryText = DRAWN_QUERY
      await runQuery({ from: 0, to: queryText.length })
    },
    async exportShapes() {
      if (shapes.length === 0) return
      const result = await hostAdapter.saveFile('drawn-shapes.geojson', JSON.stringify(shapesGeoJson(shapes), null, 2), { kind: 'data' })
      shapesNotice = result.saved ? `Saved ${result.location ?? 'drawn-shapes.geojson'}` : null
    },
    get shapesNotice() {
      return shapesNotice
    },
    get terrain() {
      return { on: terrainOn, exaggeration: terrainExaggeration }
    },
    setTerrain(on) {
      terrainOn = on
      if (on) terrainNotice = null
    },
    setTerrainExaggeration(value) {
      terrainExaggeration = clampExaggeration(value)
      void hostAdapter.saveState(TERRAIN_EXAGGERATION_KEY, terrainExaggeration).catch(() => {})
    },
    get terrainNotice() {
      return terrainNotice
    },
    reportTerrainFailure() {
      terrainOn = false
      terrainNotice = TERRAIN_FAILURE_MESSAGE
    },
    dismissTerrainNotice() {
      terrainNotice = null
    },
    async tooltipRecord(id) {
      const qs = querySession
      if (!qs) return null
      // eslint-disable-next-line svelte/prefer-svelte-reactivity
      if (tooltipCache.seq !== recordSeq) tooltipCache = { seq: recordSeq, rows: new Map() }
      const { seq, rows } = tooltipCache
      const cached = rows.get(id)
      if (cached) return cached
      const f = await retryWhenBusy(qs, () => qs.featureById(id)).catch(() => null)
      if (!f || seq !== recordSeq) return null
      if (rows.size > 200) rows.clear()
      rows.set(id, f.attributes)
      return f.attributes
    },
    setMapControls(prefs) {
      mapControlsTouched = true
      mapControls = prefs
      void hostAdapter.saveState(MAP_CONTROLS_KEY, prefs).catch(() => {})
    },
    get basemap() {
      return basemap
    },
    get basemapNotice() {
      return basemapNotice
    },
    setBasemap(choice) {
      if (findGalleryBasemap(choice)) {
        void useGalleryBasemap(choice, 'user')
        return
      }
      basemapSeq++
      keyRequest = null
      applyBasemapChoice(choice, true)
    },
    chooseGalleryBasemap: (id) => useGalleryBasemap(id, 'user'),
    get basemapKeys() {
      return basemapKeys
    },
    async setBasemapKey(provider, key, region) {
      const value = key?.trim() || null
      if (region !== undefined) {
        awsRegion = region?.trim() || null
        await hostAdapter.saveState(AWS_REGION_KEY, awsRegion).catch(() => {})
      }
      await hostAdapter.setSecret?.(basemapKeyName(provider), value)
      basemapKeys = { ...basemapKeys, [provider]: value !== null }
      const waiting = keyRequest
      if (value && waiting?.provider === provider) {
        await useGalleryBasemap(waiting.basemapId, 'user')
        return
      }
      // The current basemap uses this provider: resolve it again with (or without) the key.
      const current = findGalleryBasemap(basemapChoice)
      if (current?.provider === provider) await useGalleryBasemap(current.id, value ? 'user' : 'restore')
    },
    get keyRequest() {
      return keyRequest
    },
    get awsRegion() {
      return awsRegion
    },
    cancelKeyRequest() {
      keyRequest = null
    },
    async galleryPreviewUrls(id) {
      const g = findGalleryBasemap(id)
      if (!g) return null
      const key = g.key === 'required' ? await readKey(g.provider) : null
      const urls = applyKey(g, key, g.region ? awsRegion : null)
      return 'needsKey' in urls ? null : urls
    },
    get keyStorage() {
      return hostAdapter.secretLocation ?? 'browser'
    },
    reportBasemapFailure(message) {
      basemapFailed = true
      basemapNotice = message
      syncBasemapEnabled()
    },
    dismissBasemapNotice() {
      basemapNotice = null
    },
    prewarm() {
      prewarmDuckDb(duckdbAssets)
    },
    load: () => load(),
    get wholeReadPrompt() {
      return wholeReadPrompt
    },
    answerWholeRead,
    get datasetPrompt() {
      return datasetPrompt
    },
    answerDataset,
    get crsPrompt() {
      return crsPrompt
    },
    answerCrs,
    get openNote() {
      return openNote
    },
    get columnDomains() {
      return columnDomains
    },
    get domainDisplay() {
      return domainDisplay
    },
    setDomainDisplay(mode) {
      domainDisplay = mode
      void hostAdapter.saveState(DOMAIN_DISPLAY_KEY, mode).catch(() => {})
    },
    get tiles() {
      return tilesArchive
    },
    get tilesOnlyReason() {
      return tilesOnlyReason
    },
    get layerKind() {
      return layerKind
    },
    get capabilities() {
      return capabilities
    },
    get raster() {
      return rasterState.handle
    },
    get rasterStyle() {
      return rasterState.style
    },
    get rasterVersion() {
      return rasterState.version
    },
    get rasterDemVersion() {
      return rasterState.demVersion
    },
    get rasterDemEncoding() {
      return rasterState.demEncoding
    },
    get pixel() {
      return rasterState.pixel
    },
    get rasterCardOpen() {
      return rasterState.cardOpen
    },
    setRasterStyle(patch: Partial<RasterStyle>): void {
      rasterState.setStyle(patch)
      rasterStyleChanged()
    },
    replaceRasterStyle(next: RasterStyle): void {
      rasterState.replaceStyle(next)
      rasterStyleChanged()
    },
    resetRasterStyle(): void {
      const h = rasterState.handle
      if (!h) return
      rasterState.replaceStyle(defaultRasterStyle(h.facts))
      styleNotice = null
      rasterStyleChanged(false)
    },
    async saveRasterStyle(): Promise<void> {
      const h = rasterState.handle
      const st = rasterState.style
      if (!h || !st || !currentFileName) return
      const name = sidecarStyleFileName(currentFileName)
      const notes = rasterQmlNotes(st)
      try {
        // The ramp is sampled from the tiler itself (low to high); the writer turns it round for a reversed style.
        const text = rasterStyleToQml(st, h.facts, { ramp: colormapColors(st.colormap, 16, false), palette: h.facts.palette })
        const result = hostAdapter.saveSidecar ? await hostAdapter.saveSidecar(name, text) : await hostAdapter.saveFile(name, text, { kind: 'style' })
        if (!result.saved) return
        styleSource = name
        styleDirty = false
        styleNotice = { kind: notes.length > 0 ? 'warning' : 'info', text: [`Saved ${result.location ?? name}. QGIS loads it automatically with the data.`, ...notes].join(' ') }
      } catch (err) {
        styleNotice = { kind: 'error', text: `Could not save ${name}: ${err instanceof Error ? err.message : String(err)}` }
      }
    },
    async importRasterStyle(): Promise<void> {
      const h = rasterState.handle
      if (!h) return
      try {
        const picked = await hostAdapter.pickTextFile({ title: 'Load raster style', extensions: ['.qml'] })
        if (!picked) return
        if (!isRasterQml(picked.text)) throw new Error(`${picked.name} is not a raster style: it has no raster renderer. Load a QGIS .qml saved for a raster.`)
        const result = rasterStyleFromQml(picked.text, h.facts)
        rasterState.replaceStyle(result.style)
        styleSource = picked.name
        rasterStyleChanged()
        styleDirty = false
        styleNotice = result.notes.length > 0 ? { kind: 'warning', text: result.notes.join(' ') } : { kind: 'info', text: `Applied ${picked.name}.` }
      } catch (err) {
        styleNotice = { kind: 'error', text: err instanceof Error ? err.message : String(err) }
      }
    },
    setPixel(reading: PixelReading | null): void {
      rasterState.setPixel(reading)
    },
    setRasterCardOpen(open: boolean): void {
      rasterState.setCardOpen(open)
    },
    get fileLayers() {
      return fileLayers
    },
    get activeLayer() {
      return activeLayer
    },
    switchLayer,
    get workspaceFiles() {
      return workspaceFiles
    },
    get canAddWorkspaceFiles() {
      return !!hostAdapter.addWorkspaceFiles
    },
    async addWorkspaceFiles(files) {
      await hostAdapter.addWorkspaceFiles?.(files)
      await refreshWorkspaceFiles()
    },
    inspectTileFeature(feature) {
      detailFeature = feature
      session.selectedFeatureId = feature?.id ?? null
    },
    selectFeature(id) {
      session.selectedFeatureId = id
      // Spec 010: GeoJSON features carry every column (dates as text); a tile carries only the style's,
      // so in tiles mode the full record is fetched, and drawn as the selection overlay too.
      if (drawMode !== 'tiles' || typeof id !== 'number' || !querySession) return
      const qs = querySession
      const seq = recordSeq
      void retryWhenBusy(qs, () => qs.featureById(id))
        .then((f) => {
          if (session.selectedFeatureId !== id || seq !== recordSeq) return
          detailFeature = f
          outsideFeature = f
        })
        .catch(() => {})
    },
    get detailFeature() {
      return detailFeature
    },
    zoomToFeature(id) {
      session.selectedFeatureId = id
      // FR-008: a feature not in memory (tiles mode) is fetched by its stable id, drawn highlighted, then zoomed to.
      const drawn = mapData?.features.some((f) => f.id === id) || outsideFeature?.id === id
      if (drawn || typeof id !== 'number' || !querySession) {
        zoomRequest = { id, seq: (zoomRequest?.seq ?? 0) + 1 }
        return
      }
      const qs = querySession
      const seq = recordSeq
      void retryWhenBusy(qs, () => qs.featureById(id))
        .then((f) => {
          if (session.selectedFeatureId !== id || seq !== recordSeq) return
          outsideFeature = f
          zoomRequest = { id, seq: (zoomRequest?.seq ?? 0) + 1 }
        })
        .catch(() => {})
    },
    get drawMode() {
      return drawMode
    },
    get labelPoints() {
      return labelPoints && labelPoints.data === mapData ? labelPoints.points : null
    },
    get mapData() {
      return mapData
    },
    get tileUrl() {
      return tileUrl
    },
    get drawLoading() {
      return drawLoading
    },
    get drawProgress() {
      return drawProgress
    },
    get loadedAll() {
      return loadedAll
    },
    loadAll() {
      const qs = querySession
      if (!qs) return
      qs.setLoadAll(true)
      loadedAll = true
      void refreshDraw()
    },
    drawAsTiles() {
      const qs = querySession
      if (!qs) return
      qs.setLoadAll(false)
      loadedAll = false
      void refreshDraw()
    },
    get drawCalls() {
      return drawCalls
    },
    drawnFeature,
    get viewNotice() {
      return viewNotice
    },
    get outsideFeature() {
      return outsideFeature
    },
    notifyPainted() {
      // MapView reports each paint of new data; tests read the paint counter it keeps.
    },
    get lastViewBbox() {
      return lastViewBbox
    },
    get cameraRequest() {
      return cameraRequest
    },
    jumpTo(center, zoom, pitch, bearing) {
      cameraRequest = { center, zoom, ...(pitch !== undefined ? { pitch } : {}), ...(bearing !== undefined ? { bearing } : {}), seq: (cameraRequest?.seq ?? 0) + 1 }
    },
    get openedSize() {
      return openedSize
    },
    dismissViewNotice() {
      if (memoryNotice) memoryNotice = null
      else if (actionNotice) actionNotice = null
      else fallbackDismissed = true
    },
    setCursor(coords) {
      session.cursorCoordinates = coords
      hostAdapter.setStatus({ cursor: coords })
      // Spec 026: a raster answers with the value of each band at the cursor.
      if (rasterState.handle) {
        if (coords) pixelProbe.move(coords.lon, coords.lat)
        else pixelProbe.leave()
      }
    },
    setStyle(patch) {
      if (previewBase) {
        style = previewBase
        previewBase = null
      }
      // A whole style (what the edit functions return) replaces the current one, so keys an
      // edit removed (spec 011: a property back to Fixed, 3D off) stay removed; a partial
      // patch (one field from an input) is merged.
      const whole = (['fillColor', 'fillOpacity', 'strokeColor', 'strokeOpacity', 'strokeWidth', 'pointRadius'] as const).every((k) => k in patch)
      style = sanitizeStyle(whole ? patch : { ...style, ...patch })
      styleDirty = true
    },
    previewStyle(next) {
      if (next === null) {
        if (previewBase) style = previewBase
        previewBase = null
        return
      }
      previewBase ??= style
      style = sanitizeStyle(next)
    },
    resetStyle() {
      previewBase = null
      style = { ...DEFAULT_LAYER_STYLE }
      styleNotice = null
      // Back to the default there is nothing left to save: "Default" says so. A style that came from (or was saved to) a
      // file is still that file's name, marked modified, since the file no longer matches what is shown.
      styleDirty = styleSource !== null
    },
    saveStyle,
    saveStyleAs: (format) => (format === 'qml' ? saveStyle() : exportStyleAs(format)),
    exportStyle: exportStyleAs,
    importStyle: importStyleFromFile,
    dismissStyleNotice() {
      styleNotice = null
    },
  }
}
