// Webview entry point — wires the VS Code HostAdapter (hostAdapter.ts) to
// packages/ui's ViewerLayout, completing the end-to-end VS Code path (T028).
// The hard part (DuckDB-WASM worker bootstrap inside this exact kind of
// webview) was proven by the T005/T006 spikes and now lives, tested, in
// packages/core/src/duckdbService.ts — see research.md §4/§1 for the full
// investigation.
import { mount } from 'svelte'
import { setWorkerUrl } from 'maplibre-gl'
import { ViewerLayout, createViewerStore } from '@spatial-explorer/ui'
import {
  createVsCodeHostAdapter,
  getDuckDbAssets,
  getMaplibreWorkerUrl,
  getPrimaryFileName,
  logToHost,
  reportLoadState,
  reportQueryState,
  reportStyleState,
  reportTableState,
  reportExportState,
  reportOpenState,
  reportMapViewState,
  reportSelectionChanged,
  reportViewState,
  signalReady,
} from './hostAdapter.js'
import { watchViewState } from './viewState.svelte.js'
import { watchQueryState } from './queryState.svelte.js'
import { watchStyleState } from './styleState.svelte.js'
import { watchTableState } from './tableState.svelte.js'
import { watchExportState } from './exportState.svelte.js'
import { watchOpenState } from './openState.svelte.js'
import { watchMapViewState } from './mapViewState.svelte.js'
// The VS Code token file: maps the shared --se-* tokens onto VS Code theme
// variables. Vite bundles it into main.css, which getHtml() links.
import './theme.css'

async function main(): Promise<void> {
  signalReady()

  const hostAdapter = createVsCodeHostAdapter()
  // Spec 008 research §15: the extension host keeps the engine's local copy (offline after first use).
  const duckdbAssets = { ...(await getDuckDbAssets()), host: hostAdapter, gdalTarget: 'node' as const }
  const fileName = await getPrimaryFileName()
  const store = createViewerStore(hostAdapter, duckdbAssets)
  // The asset URLs arrive before the file's bytes do: start DuckDB + spatial
  // now so initialization overlaps the transfer (design-plan.md §8.2).
  store.prewarm()

  // MapLibre's worker must be set before the first Map is constructed. A
  // worker can't be constructed straight from an asWebviewUri() URL in a
  // webview (research.md §4), so fetch the script on this thread and run it
  // from a same-origin blob: URL — the same technique as DuckDB's worker.
  // Without it the map silently draws no data at all.
  const workerSource = await (await fetch(await getMaplibreWorkerUrl())).text()
  setWorkerUrl(URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' })))

  const appRoot = document.getElementById('app')
  if (!appRoot) throw new Error('Missing #app root element')

  mount(ViewerLayout, {
    target: appRoot,
    props: { store, fileName },
  })

  watchViewState(store, reportViewState)
  watchQueryState(store, reportQueryState)
  watchStyleState(store, reportStyleState)
  watchTableState(store, reportTableState)
  watchExportState(store, reportExportState)
  watchOpenState(store, reportOpenState)
  watchMapViewState(store, reportMapViewState)

  // Registered before the open (spec 007): a hook message sent as soon as the
  // viewer reports ready must not arrive before anyone listens.
  // Test-only hook (T015): @vscode/test-electron cannot click inside this
  // webview's rendered DOM, so selection-sync is exercised by invoking the
  // same onSelectFeature path a real map/table click would — verifying the
  // real data flow (ViewerSession.selectedFeatureId propagation), not actual
  // mouse interaction.
  window.addEventListener('message', (event: MessageEvent) => {
    const msg = event.data as { type: string; id?: string | number | null; sql?: string; style?: unknown; request?: Record<string, unknown>; format?: string; column?: string; filter?: unknown; hidden?: unknown; paper?: string; title?: string; furniture?: boolean; scale?: number }
    if (msg.type === 'testRunQuery' && typeof msg.sql === 'string') {
      // Test-only (spec 002 T028): the same store action the Run button uses,
      // with the whole text selected. (Spec 007 removed the large-result prompt.)
      const sql = msg.sql
      store.setQueryText(sql)
      void store.runQuery({ from: 0, to: sql.length })
    } else if (msg.type === 'testSetStyle' && msg.style && typeof msg.style === 'object') {
      // Test-only (spec 003 T013): the same store action the style panel uses.
      store.setStyle(msg.style as Parameters<typeof store.setStyle>[0])
    } else if (msg.type === 'testJumpTo') {
      // Test-only (spec 007 T031): move the camera; the map then loads that view.
      const m = event.data as { lon: number; lat: number; zoom: number }
      store.jumpTo([m.lon, m.lat], m.zoom)
    } else if (msg.type === 'loadAll') {
      // Spec 010: the status bar's Load all.
      store.loadAll()
    } else if (msg.type === 'openExport') {
      store.openExport()
    } else if (msg.type === 'testRunExport') {
      // Test-only (spec 005 T013): the same store actions the dialog uses.
      store.openExport()
      if (msg.request) store.setExportRequest(msg.request as Parameters<typeof store.setExportRequest>[0])
      void store.runExport()
    } else if (msg.type === 'testSetFilter' && typeof msg.column === 'string') {
      store.setFilter(msg.column, (msg.filter ?? null) as Parameters<typeof store.setFilter>[1])
    } else if (msg.type === 'testSwitchLayer' && typeof msg.column === 'string') {
      void store.switchLayer(msg.column)
    } else if (msg.type === 'testSetHiddenColumns' && Array.isArray(msg.hidden)) {
      store.setHiddenColumns(msg.hidden as string[])
    } else if (msg.type === 'testSaveStyle') {
      void store.saveStyle()
    } else if (msg.type === 'testSaveStyleAs' && (msg.format === 'qml' || msg.format === 'sld' || msg.format === 'mapbox')) {
      void store.saveStyleAs(msg.format)
    } else if (msg.type === 'testExportMapImage') {
      const format = msg.format === 'pdf' || msg.format === 'svg' ? msg.format : 'png'
      void import('@spatial-explorer/ui/print/quick').then(({ quickPrint }) =>
        quickPrint(store, { format, paper: msg.paper === 'a4' ? 'a4' : 'map', scale: msg.scale === 2 ? 2 : 1, title: typeof msg.title === 'string' ? msg.title : '', furniture: msg.furniture === true })
      )
    } else if (msg.type === 'testCancelOpen') {
      void store.cancelOpen()
    } else if (msg.type === 'testCancelQuery') {
      void store.cancelQuery()
    } else if (msg.type === 'testSelectFeature') {
      store.selectFeature(msg.id ?? null)
      reportSelectionChanged(store.session.selectedFeatureId)
    }
  })

  const started = performance.now()
  await store.load()
  const elapsed = Math.round(performance.now() - started)
  const loaded = store.session.layer
  if (loaded?.raster) {
    const r = loaded.raster
    logToHost(`Opened ${fileName}: raster ${r.width.toLocaleString()} x ${r.height.toLocaleString()} px, ${r.bands.length} ${r.bands.length === 1 ? 'band' : 'bands'}, ${r.dataType}, ${loaded.sourceCrs.label}${r.origin === 'converted' ? ', prepared as a COG in memory' : ''} in ${elapsed} ms`)
  } else if (loaded) {
    logToHost(
      `Opened ${fileName}: ${loaded.source.features.toLocaleString()} features` +
        (loaded.truncated ? ` (showing ${loaded.rowCount.toLocaleString()})` : '') +
        (loaded.source.invalid ? `, ${loaded.source.invalid} with invalid geometry` : '') +
        `, ${loaded.geometryType}, ${loaded.sourceCrs.label}${loaded.crsAssumed ? ' (assumed)' : ''}` +
        (store.styleSource ? `, style ${store.styleSource}` : '') +
        ` in ${elapsed} ms` +
        (loaded.loadTimings ? ` (${Object.entries(loaded.loadTimings).map(([k, v]) => `${k} ${v}`).join(', ')} ms)` : '')
    )
  } else {
    logToHost(`Could not open ${fileName}: ${store.session.loadError?.message ?? 'unknown error'} (${elapsed} ms)`)
  }

  // Regression guard (a real bug reached a real user: the webview's CSS —
  // including maplibre-gl's own required canvas-positioning rules — wasn't
  // being linked into the HTML at all, so the map canvas rendered at its
  // default zero/intrinsic size and was effectively invisible, while the
  // table, unaffected by that missing CSS, rendered fine). Reports the
  // MapLibre canvas's real bounding-box size so a test can assert it's
  // actually nonzero, not just that the element exists in the DOM.
  let mapCanvasRect: { width: number; height: number } | null = null
  let renderedFeatureCount: number | null = null
  // Spec 026: a raster has no features; it is drawn when the map marks its tiles in view as drawn.
  let rasterReady = false
  if (store.session.loadState === 'ready' && store.layerKind === 'raster') {
    for (let i = 0; i < 40; i++) {
      const canvas = document.querySelector('.maplibregl-canvas')
      const host = document.querySelector('.canvas-host') as HTMLElement | null
      if (canvas && host?.dataset.rasterReady !== undefined) {
        const rect = canvas.getBoundingClientRect()
        mapCanvasRect = { width: rect.width, height: rect.height }
        rasterReady = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  } else if (store.session.loadState === 'ready') {
    for (let i = 0; i < 40; i++) {
      const canvas = document.querySelector('.maplibregl-canvas')
      const rendered = (document.querySelector('.canvas-host') as HTMLElement | null)?.dataset.renderedFeatures
      // The rendered count is published with test hooks only (MapView); without them the canvas is enough.
      if (canvas && (rendered !== undefined || document.documentElement.dataset.seTestHooks === undefined)) {
        const rect = canvas.getBoundingClientRect()
        mapCanvasRect = { width: rect.width, height: rect.height }
        renderedFeatureCount = rendered === undefined ? null : Number(rendered)
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

  reportLoadState(store.session.loadState, {
    // File-level totals (spec 001's meaning); rowCount is the displayed result.
    featureCount: store.session.layer?.source.features,
    invalidGeometryCount: store.session.layer?.source.invalid,
    rowCount: store.session.layer?.rowCount,
    errorMessage: store.session.loadError?.message,
    sourceCrsLabel: store.session.layer?.sourceCrs.label,
    crsAssumed: store.session.layer?.crsAssumed,
    extent: store.session.layer?.extent,
    mapCanvasRect,
    renderedFeatureCount,
    raster: store.raster ? { width: store.raster.facts.width, height: store.raster.facts.height, bands: store.raster.facts.bands.length, dataType: store.raster.facts.dataType, epsg: store.raster.facts.crs.code ?? null, origin: store.raster.facts.origin, ready: rasterReady } : null,
    styleSource: store.styleSource,
    loadMs: elapsed,
    loadTimings: store.session.layer?.loadTimings,
  })

}

main().catch((err: unknown) => {
  // Nothing was drawn: say why instead of leaving the panel blank.
  const why = err instanceof Error ? err.message : String(err)
  console.error('[start]', err)
  const message = document.createElement('p')
  message.setAttribute('role', 'alert')
  message.style.cssText = 'margin: 24px; font-family: var(--vscode-font-family); color: var(--vscode-foreground);'
  message.textContent = `Spatial Explorer could not start: ${why}. Close this tab and open the file again; if it keeps happening, reload the window.`
  document.getElementById('app')?.replaceChildren(message)
})
